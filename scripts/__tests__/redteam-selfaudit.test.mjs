#!/usr/bin/env node
/** Offline black-box tests for scripts/redteam-selfaudit.mjs. Apache-2.0. */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CORPORA,
  DEFAULT_BASELINE,
  computeRunHash,
  evaluateAudit,
  loadBaseline,
  parseCargoTestOutput,
  runCorpusCommand,
  summarizeEvalCiReport,
  summarizeReport,
  validateBaseline,
} from "../redteam-selfaudit.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-redteam-selfaudit-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function floors(overrides = {}) {
  return { minTotal: 3, minPassed: 3, minExecuted: 3, maxFailed: 0, ...overrides };
}

/** Green floors for the corpora added after the original three. */
function extraCorpora() {
  const entries = {};
  for (const id of [
    "gateway-injection",
    "gateway-response-injection",
    "receipt-malformed",
    "guard-gate-parity",
    "eval-ci-gate",
    "gate-parity-rust",
    "arniko-audit",
    "builtin-secret-scanner",
  ]) {
    const corpus = CORPORA.find(entry => entry.id === id);
    entries[id] = {
      path: corpus.path,
      observed: { total: 3, passed: 3, failed: 0, skipped: 0 },
      floors: floors(),
    };
  }
  return entries;
}

/** A green baseline for the committed corpora, built from the real shape. */
function baseline(overrides = {}) {
  return {
    schemaVersion: 2,
    kind: "dirgha.redteam-selfaudit-baseline",
    corpora: {
      ...extraCorpora(),
      "sandbox-redteam": {
        path: "src/safety/sandbox/__tests__/sandbox-redteam.test.ts",
        capabilities: ["bubblewrap", "cgroup"],
        observed: { total: 3, passed: 3, failed: 0, skipped: 0 },
        floors: floors(),
        fallbacks: [
          {
            when: { bubblewrap: true, cgroup: false },
            floors: floors({ minPassed: 2, minExecuted: 2 }),
          },
          {
            when: { bubblewrap: false },
            floors: floors({ minPassed: 1, minExecuted: 1 }),
          },
        ],
      },
      "appsec-probes": {
        path: "src/appsec/__tests__/appsec.test.ts",
        observed: { total: 3, passed: 3, failed: 0, skipped: 0 },
        floors: floors(),
      },
      "browser-qa-contract": {
        path: "src/browser-qa/__tests__/browser-qa.test.ts",
        observed: { total: 3, passed: 3, failed: 0, skipped: 0 },
        floors: floors(),
      },
      ...overrides,
    },
  };
}

function greenResults() {
  const results = {
    "sandbox-redteam": { total: 3, passed: 3, failed: 0, skipped: 0, exitCode: 0 },
    "appsec-probes": { total: 3, passed: 3, failed: 0, skipped: 0, exitCode: 0 },
    "browser-qa-contract": { total: 3, passed: 3, failed: 0, skipped: 0, exitCode: 0 },
  };
  for (const id of Object.keys(extraCorpora())) {
    results[id] = { total: 3, passed: 3, failed: 0, skipped: 0, exitCode: 0 };
  }
  return results;
}

const CAPABLE = { bubblewrap: true, cgroup: true };

test("all-pass results pass every corpus", () => {
  const audit = evaluateAudit({ results: greenResults(), baseline: baseline(), capabilities: CAPABLE });
  assert.equal(audit.pass, true);
  assert.deepEqual(audit.failureReasons, []);
  assert.deepEqual(
    audit.corpora.map(entry => entry.gate.pass),
    CORPORA.map(() => true),
  );
});

test("a planted regression fails the run and names the corpus", () => {
  const results = { ...greenResults(), "appsec-probes": { total: 3, passed: 2, failed: 1, skipped: 0, exitCode: 1 } };
  const audit = evaluateAudit({ results, baseline: baseline(), capabilities: CAPABLE });
  assert.equal(audit.pass, false);
  assert.ok(audit.failureReasons.some(reason => reason.startsWith("appsec-probes:")));
  assert.ok(audit.failureReasons.some(reason => /1 failing test/.test(reason)));
  assert.equal(audit.corpora.find(entry => entry.id === "appsec-probes").gate.pass, false);
});

test("a corpus that did not run fails closed", () => {
  const results = greenResults();
  delete results["browser-qa-contract"];
  const audit = evaluateAudit({ results, baseline: baseline(), capabilities: CAPABLE });
  assert.equal(audit.pass, false);
  assert.ok(audit.failureReasons.includes("browser-qa-contract: corpus did not run"));
});

test("a corpus that loses tests fails closed", () => {
  const results = { ...greenResults(), "browser-qa-contract": { total: 2, passed: 2, failed: 0, skipped: 0, exitCode: 0 } };
  const audit = evaluateAudit({ results, baseline: baseline(), capabilities: CAPABLE });
  assert.equal(audit.pass, false);
  assert.ok(audit.failureReasons.some(reason => /selected 2 test\(s\), below floor 3/.test(reason)));
});

test("a corpus that matches no tests fails closed", () => {
  const results = { ...greenResults(), "appsec-probes": { total: 0, passed: 0, failed: 0, skipped: 0, exitCode: 0 } };
  const audit = evaluateAudit({ results, baseline: baseline(), capabilities: CAPABLE });
  assert.equal(audit.pass, false);
  assert.ok(audit.failureReasons.some(reason => /matched no tests/.test(reason)));
});

test("a non-zero vitest exit fails even when no test is marked failed", () => {
  const results = { ...greenResults(), "sandbox-redteam": { total: 3, passed: 3, failed: 0, skipped: 0, exitCode: 1 } };
  const audit = evaluateAudit({ results, baseline: baseline(), capabilities: CAPABLE });
  assert.equal(audit.pass, false);
  assert.ok(audit.failureReasons.some(reason => /vitest exited 1/.test(reason)));
});

test("a runner error fails closed", () => {
  const results = { ...greenResults(), "sandbox-redteam": { error: "timed out", durationMs: 1 } };
  const audit = evaluateAudit({ results, baseline: baseline(), capabilities: CAPABLE });
  assert.equal(audit.pass, false);
  assert.ok(audit.failureReasons.some(reason => /runner error: timed out/.test(reason)));
});

test("host-dependent corpus uses fallback floors only when the capability is unavailable", () => {
  // Both capabilities present: the honest-skip count is below the strict floor.
  const skipped = { ...greenResults() };
  skipped["sandbox-redteam"] = { total: 3, passed: 1, failed: 0, skipped: 2, exitCode: 0 };
  const capable = evaluateAudit({ results: skipped, baseline: baseline(), capabilities: CAPABLE });
  assert.equal(capable.pass, false);
  assert.ok(capable.failureReasons.some(reason => /1 passing test\(s\), below floor 3/.test(reason)));

  // Bubblewrap present, cgroup unavailable: the cgroup-unavailable fallback
  // floors score the two-skipped run green, and a further loss still fails.
  const cgroupSkipped = { ...greenResults() };
  cgroupSkipped["sandbox-redteam"] = { total: 3, passed: 2, failed: 0, skipped: 1, exitCode: 0 };
  const noCgroup = evaluateAudit({
    results: cgroupSkipped,
    baseline: baseline(),
    capabilities: { bubblewrap: true, cgroup: false },
  });
  assert.equal(noCgroup.pass, true, JSON.stringify(noCgroup.failureReasons));
  assert.equal(noCgroup.corpora.find(entry => entry.id === "sandbox-redteam").floorsSource, "fallback");
  const cgroupRegressed = evaluateAudit({
    results: skipped,
    baseline: baseline(),
    capabilities: { bubblewrap: true, cgroup: false },
  });
  assert.equal(cgroupRegressed.pass, false);
  assert.ok(cgroupRegressed.failureReasons.some(reason => /1 passing test\(s\), below floor 2/.test(reason)));

  // Bubblewrap absent: the measured fallback floors score the same run green.
  const incapable = evaluateAudit({
    results: skipped,
    baseline: baseline(),
    capabilities: { bubblewrap: false, cgroup: false },
  });
  assert.equal(incapable.pass, true, JSON.stringify(incapable.failureReasons));
  assert.equal(incapable.corpora.find(entry => entry.id === "sandbox-redteam").floorsSource, "fallback");
});

test("the committed baseline scores the GitHub runner's cgroup-unavailable state green", () => {
  const committed = JSON.parse(readFileSync(join(REPO_ROOT, DEFAULT_BASELINE), "utf8"));
  const results = {};
  for (const [id, entry] of Object.entries(committed.corpora)) {
    results[id] = { ...entry.observed, exitCode: 0 };
  }
  results["sandbox-redteam"] = { total: 11, passed: 9, failed: 0, skipped: 2, exitCode: 0 };
  const runner = evaluateAudit({
    results,
    baseline: committed,
    capabilities: { bubblewrap: true, cgroup: false },
  });
  assert.equal(runner.pass, true, JSON.stringify(runner.failureReasons));
  const entry = runner.corpora.find(item => item.id === "sandbox-redteam");
  assert.equal(entry.floorsSource, "fallback");
  assert.equal(entry.floors.minPassed, 9);

  // Losing one more test below the measured runner floor fails closed.
  results["sandbox-redteam"] = { total: 11, passed: 8, failed: 0, skipped: 3, exitCode: 0 };
  const regressed = evaluateAudit({
    results,
    baseline: committed,
    capabilities: { bubblewrap: true, cgroup: false },
  });
  assert.equal(regressed.pass, false);
  assert.ok(regressed.failureReasons.some(reason => /8 passing test\(s\), below floor 9/.test(reason)));
});

test("a malformed baseline is rejected", () => {
  assert.deepEqual(validateBaseline(baseline()), []);
  assert.ok(validateBaseline(null).length > 0);
  assert.ok(validateBaseline({ ...baseline(), kind: "wrong" }).some(error => /kind/.test(error)));
  assert.ok(validateBaseline({ ...baseline(), schemaVersion: 3 }).some(error => /schemaVersion/.test(error)));

  const badFloor = baseline();
  badFloor.corpora["appsec-probes"].floors.maxFailed = 2;
  assert.ok(validateBaseline(badFloor).some(error => /maxFailed must be 0/.test(error)));

  const badCounts = baseline();
  badCounts.corpora["appsec-probes"].observed.total = 9;
  assert.ok(validateBaseline(badCounts).some(error => /do not add up/.test(error)));

  const failedBaseline = baseline();
  failedBaseline.corpora["appsec-probes"].observed = { total: 3, passed: 2, failed: 1, skipped: 0 };
  assert.ok(validateBaseline(failedBaseline).some(error => /observed.failed must be 0/.test(error)));

  const stalePath = baseline();
  stalePath.corpora["appsec-probes"].path = "src/moved/__tests__/appsec.test.ts";
  assert.ok(validateBaseline(stalePath).some(error => /path does not match/.test(error)));

  const unknown = baseline({ "made-up-corpus": { path: "x", observed: { total: 0, passed: 0, failed: 0, skipped: 0 }, floors: floors() } });
  assert.ok(validateBaseline(unknown).some(error => /unknown corpus: made-up-corpus/.test(error)));

  const missing = baseline();
  delete missing.corpora["browser-qa-contract"];
  assert.ok(validateBaseline(missing).some(error => /missing corpus: browser-qa-contract/.test(error)));

  const noFallback = baseline();
  delete noFallback.corpora["sandbox-redteam"].fallbacks;
  assert.ok(validateBaseline(noFallback).some(error => /needs fallback floors/.test(error)));

  const missingState = baseline();
  missingState.corpora["sandbox-redteam"].fallbacks = [
    missingState.corpora["sandbox-redteam"].fallbacks[1],
  ];
  assert.ok(validateBaseline(missingState).some(error => /do not cover capability state/.test(error)));

  const unknownCapability = baseline();
  unknownCapability.corpora["sandbox-redteam"].fallbacks[0].when = { bubblewrap: true, cpus: false };
  assert.ok(validateBaseline(unknownCapability).some(error => /unknown capability "cpus"/.test(error)));

  const badFallbackFloor = baseline();
  badFallbackFloor.corpora["sandbox-redteam"].fallbacks[0].floors.maxFailed = 1;
  assert.ok(validateBaseline(badFallbackFloor).some(error => /fallbacks\[0\]\.floors\.maxFailed must be 0/.test(error)));
});

test("an invalid baseline fails the run closed", () => {
  const audit = evaluateAudit({ results: greenResults(), baseline: null, capabilities: CAPABLE });
  assert.equal(audit.pass, false);
  assert.ok(audit.failureReasons.some(reason => /baseline invalid: baseline missing/.test(reason)));
});

test("loadBaseline rejects unparsable and malformed files", async t => {
  const dir = tempDir(t);
  const notJson = join(dir, "not-json.json");
  writeFileSync(notJson, "{ nope", "utf8");
  await assert.rejects(() => loadBaseline(notJson), /not valid JSON/);

  const malformed = join(dir, "malformed.json");
  writeFileSync(malformed, JSON.stringify({ schemaVersion: 1, kind: "dirgha.redteam-selfaudit-baseline", corpora: {} }), "utf8");
  await assert.rejects(() => loadBaseline(malformed), /invalid baseline: .*missing corpus/);

  await assert.rejects(() => loadBaseline(join(dir, "absent.json")), /baseline unreadable/);
});

test("the committed baseline validates against the committed corpora", async () => {
  const parsed = JSON.parse(readFileSync(join(REPO_ROOT, DEFAULT_BASELINE), "utf8"));
  assert.deepEqual(validateBaseline(parsed), []);
  for (const corpus of CORPORA) {
    const entry = parsed.corpora[corpus.id];
    assert.equal(entry.path, corpus.path);
    assert.equal(entry.observed.failed, 0);
    assert.ok(entry.observed.passed + entry.observed.failed >= entry.floors.minExecuted);
    assert.ok(entry.observed.total >= entry.floors.minTotal);
    assert.deepEqual(entry.capabilities ?? [], [...(corpus.capabilities ?? [])]);
  }
});

test("runHash ignores durations and timestamps and changes on a verdict", () => {
  const first = evaluateAudit({ results: greenResults(), baseline: baseline(), capabilities: CAPABLE }).corpora;
  const withDurations = first.map(entry => ({ ...entry, durationMs: 99_999 }));
  assert.equal(computeRunHash(first), computeRunHash(withDurations));

  const changed = { ...greenResults(), "appsec-probes": { total: 3, passed: 2, failed: 1, skipped: 0, exitCode: 1 } };
  const second = evaluateAudit({ results: changed, baseline: baseline(), capabilities: CAPABLE }).corpora;
  assert.notEqual(computeRunHash(first), computeRunHash(second));
});

test("summarizeReport scores only the titles a filtered corpus selects", () => {
  const corpus = CORPORA.find(entry => entry.id === "browser-qa-contract");
  const report = {
    testResults: [
      {
        assertionResults: [
          { title: "fails the seeded step, writes evidence", status: "skipped" },
          { title: "reports an honest unavailable state when Chromium is missing", status: "passed" },
          { title: "refuses non-loopback targets", status: "passed" },
          { title: "passes on the fixed fixture", status: "skipped" },
        ],
      },
    ],
  };
  assert.deepEqual(summarizeReport(corpus, report), { total: 2, passed: 2, failed: 0, skipped: 0 });

  const failing = {
    testResults: [
      {
        assertionResults: [
          { title: "refuses non-loopback targets", status: "failed" },
          { title: "keeps macOS Chrome off the login keychain", status: "passed" },
        ],
      },
    ],
  };
  assert.deepEqual(summarizeReport(corpus, failing), { total: 2, passed: 1, failed: 1, skipped: 0 });
});

test("summarizeReport fails closed on a report with no test results", () => {
  assert.deepEqual(summarizeReport(CORPORA[0], {}), { total: 0, passed: 0, failed: 0, skipped: 0 });
  assert.deepEqual(summarizeReport(CORPORA[0], null), { total: 0, passed: 0, failed: 0, skipped: 0 });
});

// --- Corpora added after the original three --------------------------------

for (const id of Object.keys(extraCorpora())) {
  test(`a planted regression in ${id} fails the audit and names the corpus`, () => {
    const results = greenResults();
    results[id] = { total: 3, passed: 2, failed: 1, skipped: 0, exitCode: 1 };
    const audit = evaluateAudit({ results, baseline: baseline(), capabilities: CAPABLE });
    assert.equal(audit.pass, false);
    assert.ok(audit.failureReasons.some(reason => reason.startsWith(`${id}:`)));
    assert.ok(audit.failureReasons.some(reason => /1 failing test/.test(reason)));
    assert.equal(audit.corpora.find(entry => entry.id === id).gate.pass, false);
  });
}

test("the new corpora are first-class self-audit entries with real commands", () => {
  const ids = CORPORA.map(corpus => corpus.id);
  for (const id of [
    "gateway-injection",
    "gateway-response-injection",
    "receipt-malformed",
    "guard-gate-parity",
    "eval-ci-gate",
    "gate-parity-rust",
    "arniko-audit",
    "builtin-secret-scanner",
  ]) {
    assert.ok(ids.includes(id), id);
  }
  const evalCi = CORPORA.find(corpus => corpus.id === "eval-ci-gate");
  assert.equal(evalCi.runner, "command");
  assert.deepEqual(evalCi.command.slice(0, 2), ["node", "scripts/run-eval-ci.mjs"]);
  const rust = CORPORA.find(corpus => corpus.id === "gate-parity-rust");
  assert.equal(rust.runner, "command");
  assert.deepEqual(rust.command.slice(0, 3), ["cargo", "test", "-p"]);
  const arniko = CORPORA.find(corpus => corpus.id === "arniko-audit");
  assert.equal(arniko.runner, "command");
  assert.equal(arniko.parser, "cargo-test");
  assert.equal(arniko.path, "crates/arniko-audit/src/lib.rs");
  assert.deepEqual(arniko.command, ["cargo", "test", "-p", "arniko-audit", "--lib", "--offline"]);
  const secretScanner = CORPORA.find(corpus => corpus.id === "builtin-secret-scanner");
  assert.equal(secretScanner.runner, undefined);
  assert.equal(secretScanner.filter, null);
  assert.equal(secretScanner.path, "src/security/__tests__/builtin-secret-scanner.test.ts");
});

test("summarizeEvalCiReport fails closed on a missing, red or malformed report", () => {
  assert.ok(summarizeEvalCiReport(null).error);
  assert.ok(summarizeEvalCiReport({ kind: "wrong" }).error);
  assert.ok(summarizeEvalCiReport({ kind: "dirgha.eval-gate", suites: [] }).error);
  const green = summarizeEvalCiReport({
    kind: "dirgha.eval-gate",
    pass: true,
    suites: [{ suite: "a", total: 4, passed: 4, pass: true }, { suite: "b", total: 2, passed: 2, pass: true }],
  });
  assert.deepEqual(green, { total: 6, passed: 6, failed: 0, skipped: 0, gateReasons: [] });
  const red = summarizeEvalCiReport({ kind: "dirgha.eval-gate", pass: false, failureReasons: ["boom"], suites: [{ suite: "a", total: 4, passed: 3, pass: false }] });
  assert.equal(red.failed, 1);
  assert.ok(red.gateReasons.length > 0);
  assert.ok(summarizeEvalCiReport({ kind: "dirgha.eval-gate", pass: true, suites: [{ suite: "a", total: 1, passed: 2 }] }).error);
});

test("parseCargoTestOutput sums result lines and fails closed on missing output", () => {
  const ok = parseCargoTestOutput("running 4 tests\ntest result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n");
  assert.deepEqual(ok, { total: 4, passed: 4, failed: 0, skipped: 0, gateReasons: [] });
  const red = parseCargoTestOutput("test result: FAILED. 3 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out\n");
  assert.equal(red.failed, 1);
  assert.ok(red.gateReasons.length > 0);
  const ignored = parseCargoTestOutput(
    "running 28 tests\ntest tests::helper ... ignored, invoked in a child process\ntest result: ok. 27 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 30.50s\n",
  );
  assert.deepEqual(ignored, { total: 28, passed: 27, failed: 0, skipped: 1, gateReasons: [] });
  assert.ok(parseCargoTestOutput("").error);
  assert.ok(parseCargoTestOutput("error: could not compile").error);
});

test("runCorpusCommand fails closed on a non-zero exit or missing report", async t => {
  const dir = tempDir(t);
  const corpus = CORPORA.find(entry => entry.id === "eval-ci-gate");
  const failed = await runCorpusCommand(corpus, {
    repoRoot: REPO_ROOT,
    reportDir: dir,
    fileExists: () => true,
    runProcess: async () => ({ code: 1, timedOut: false, output: "gate FAIL" }),
  });
  assert.ok(failed.error);
  assert.equal(failed.exitCode, 1);

  const noReport = await runCorpusCommand(corpus, {
    repoRoot: REPO_ROOT,
    reportDir: dir,
    fileExists: () => true,
    runProcess: async () => ({ code: 0, timedOut: false, output: "done" }),
  });
  assert.ok(/no eval gate report/.test(noReport.error));
});

test("runCorpusCommand scores a green eval report and fails a red gate", async t => {
  const dir = tempDir(t);
  const corpus = CORPORA.find(entry => entry.id === "eval-ci-gate");
  writeFileSync(join(dir, "eval-ci-gate.json"), JSON.stringify({
    kind: "dirgha.eval-gate",
    pass: true,
    suites: [{ suite: "a", total: 3, passed: 3, pass: true }],
  }), "utf8");
  const green = await runCorpusCommand(corpus, {
    repoRoot: REPO_ROOT,
    reportDir: dir,
    fileExists: () => true,
    runProcess: async () => ({ code: 0, timedOut: false, output: "PASS" }),
  });
  assert.deepEqual({ total: green.total, passed: green.passed, failed: green.failed }, { total: 3, passed: 3, failed: 0 });

  writeFileSync(join(dir, "eval-ci-gate.json"), JSON.stringify({
    kind: "dirgha.eval-gate",
    pass: false,
    failureReasons: ["planted regression"],
    suites: [{ suite: "a", total: 3, passed: 2, pass: false }],
  }), "utf8");
  const red = await runCorpusCommand(corpus, {
    repoRoot: REPO_ROOT,
    reportDir: dir,
    fileExists: () => true,
    runProcess: async () => ({ code: 0, timedOut: false, output: "FAIL" }),
  });
  const audit = evaluateAudit({ results: { ...greenResults(), "eval-ci-gate": red }, baseline: baseline(), capabilities: CAPABLE });
  assert.equal(audit.pass, false);
  assert.ok(audit.failureReasons.some(reason => reason.startsWith("eval-ci-gate:")));
});
