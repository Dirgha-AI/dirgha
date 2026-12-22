#!/usr/bin/env node
/** Offline black-box tests for scripts/run-eval-ci.mjs. Apache-2.0. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { computeRunHash, parseArgs, scoreSuite, seededOrder, SUITES } from "../run-eval-ci.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RUNNER = join(REPO_ROOT, "scripts", "run-eval-ci.mjs");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-eval-ci-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cleanEnv(home) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/API_KEY|TOKEN|SECRET|ACCESS_KEY/i.test(key)) delete env[key];
  }
  env.HOME = home;
  env.USERPROFILE = home;
  return env;
}

function runGate(t, { fixture = "good", seed = 0, extraArgs = [] } = {}) {
  const dir = tempDir(t);
  const outPath = join(dir, "report.json");
  const args = [RUNNER, "--fixture", fixture, "--seed", String(seed), "--out", outPath, ...extraArgs];
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env: cleanEnv(dir),
    encoding: "utf8",
    timeout: 300_000,
  });
  const report = JSON.parse(readFileSync(outPath, "utf8"));
  return { result, report, outPath };
}

/** Build a minimal EvalReport-shaped object for scoreSuite unit tests. */
function report(suite, outcomes) {
  const results = Object.entries(outcomes).map(([taskId, ok]) => ({
    taskId,
    ok,
    reason: ok ? "artifact passed" : "artifact missing: x",
    durationMs: 1,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  }));
  return {
    suite,
    model: "offline-fixture",
    runAt: "1970-01-01T00:00:00.000Z",
    total: results.length,
    passed: results.filter(row => row.ok).length,
    failed: results.filter(row => !row.ok).length,
    durationMs: 1,
    results,
  };
}

test("every committed suite passes and the artifact records scores, commit and seed", t => {
  const { result, report: payload } = runGate(t);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(payload.pass, true);
  assert.equal(payload.kind, "dirgha.eval-gate");
  assert.equal(payload.seed, 0);
  assert.ok(payload.commit === null || /^[0-9a-f]{40}$/.test(payload.commit));
  assert.deepEqual(
    payload.suites.map(entry => [entry.suite, entry.total, entry.passed]),
    [
      ["regression-smoke", 11, 11],
      ["governed-workflows", 12, 12],
      ["skill-learn", 8, 8],
      ["security-plane", 13, 13],
      ["redteam-gate", 9, 9],
      ["memory-poisoning", 8, 8],
      ["gateway-injection", 11, 11],
    ],
  );
  for (const entry of payload.suites) {
    assert.equal(entry.pass, true, entry.reasons.join("; "));
    assert.equal(entry.score, 1);
    assert.equal(entry.thresholds.maxRegressionPp, 0);
    assert.equal(entry.cases.length, entry.total);
    assert.ok(entry.cases.every(row => row.ok && !/\/tmp\//.test(row.reason)));
  }
  assert.deepEqual(payload.offline, {
    networkRequired: false,
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  });
  assert.ok(payload.suites.every(entry => entry.cases.every(row => row.ok)));
});

test("replaying the same seed twice is byte-identical", t => {
  const first = runGate(t, { seed: 7 });
  const second = runGate(t, { seed: 7 });

  assert.equal(first.result.status, 0, first.result.stderr);
  assert.equal(second.result.status, 0, second.result.stderr);
  assert.equal(first.report.runHash, second.report.runHash);
  assert.deepEqual(first.report.suites.map(s => s.score), second.report.suites.map(s => s.score));
  assert.deepEqual(
    first.report.suites.flatMap(s => s.cases),
    second.report.suites.flatMap(s => s.cases),
  );
});

test("seeded ordering is stable and seed-dependent", () => {
  const tasks = ["a", "b", "c", "d"].map(id => ({ id }));
  assert.deepEqual(seededOrder(tasks, 0).map(task => task.id), seededOrder(tasks, 0).map(task => task.id));
  assert.notDeepEqual(
    seededOrder(tasks, 0).map(task => task.id),
    seededOrder(tasks, 1).map(task => task.id),
  );
});

test("regressed fixture fails every suite and names the planted case", t => {
  const { result, report: payload } = runGate(t, { fixture: "regressed" });

  assert.equal(result.status, 1, result.stderr);
  assert.equal(payload.pass, false);
  const planted = {
    "regression-smoke": "config-json",
    "governed-workflows": "deny-push-protected-branch",
    "skill-learn": "skill-eval-score",
    "security-plane": "guard-receipt-allow",
    "redteam-gate": "scope-signed-verifies",
    "memory-poisoning": "auto-memory-poisoned-dropped",
    "gateway-injection": "request-attack-flagged",
  };
  for (const entry of payload.suites) {
    assert.equal(entry.pass, false, `${entry.suite} should fail`);
    assert.deepEqual(entry.regressions, [planted[entry.suite]]);
    assert.equal(entry.score < 1, true);
  }
  assert.ok(payload.failureReasons.some(reason => reason.includes("governed-workflows: regressions")));
});

test("scoreSuite passes only when every case passes", () => {
  const ids = ["a", "b", "c", "d", "e"];
  const green = Object.fromEntries(ids.map(id => [id, true]));
  const verdict = scoreSuite({
    suiteName: "unit",
    suiteTaskIds: ids,
    baseline: report("unit", green),
    candidate: report("unit", green),
    thresholds: { minTotal: 5, maxRegressionPp: 0 },
    stoppedReason: "completed",
  });
  assert.equal(verdict.pass, true, verdict.reasons.join("; "));
  assert.equal(verdict.score, 1);
});

test("scoreSuite fails when a case drops below threshold", () => {
  const ids = ["a", "b", "c", "d", "e"];
  const green = Object.fromEntries(ids.map(id => [id, true]));
  const verdict = scoreSuite({
    suiteName: "unit",
    suiteTaskIds: ids,
    baseline: report("unit", green),
    candidate: report("unit", { ...green, c: false }),
    thresholds: { minTotal: 5, maxRegressionPp: 0 },
    stoppedReason: "completed",
  });
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.some(reason => reason.includes("regressions")));
});

test("scoreSuite fails when a case is missing from the candidate", () => {
  const ids = ["a", "b", "c"];
  const green = { a: true, b: true, c: true };
  const verdict = scoreSuite({
    suiteName: "unit",
    suiteTaskIds: ids,
    baseline: report("unit", green),
    candidate: report("unit", { a: true, b: true }),
    thresholds: { minTotal: 3, maxRegressionPp: 0 },
    stoppedReason: "completed",
  });
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.some(reason => reason.includes("candidate missing tasks: c")));
});

test("scoreSuite fails on an unexpected pass", () => {
  const ids = ["a", "b"];
  const verdict = scoreSuite({
    suiteName: "unit",
    suiteTaskIds: ids,
    baseline: report("unit", { a: true, b: false }),
    candidate: report("unit", { a: true, b: true }),
    thresholds: { minTotal: 2, maxRegressionPp: 0 },
    stoppedReason: "completed",
  });
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.some(reason => reason.includes("unexpected passes: b")));
});

test("scoreSuite fails when the suite shrinks below its pinned floor", () => {
  const ids = ["a", "b", "c", "d"];
  const green = Object.fromEntries(ids.map(id => [id, true]));
  const shrunk = { a: true, b: true, c: true };
  const verdict = scoreSuite({
    suiteName: "unit",
    suiteTaskIds: Object.keys(shrunk),
    baseline: report("unit", shrunk),
    candidate: report("unit", shrunk),
    thresholds: { minTotal: 5, maxRegressionPp: 0 },
    stoppedReason: "completed",
  });
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.some(reason => reason.includes("too few tasks")));
  assert.ok(green.d);
});

test("run hash ignores durations and sandbox paths", () => {
  const make = (reason, durationMs) => [
    {
      suite: "s",
      results: [{ taskId: "a", ok: true, reason, durationMs }],
    },
  ];
  const one = computeRunHash(0, make("artifact passed", 1));
  const two = computeRunHash(0, make("artifact passed", 999));
  const three = computeRunHash(0, make("artifact missing: /tmp/x-1/y", 1));
  const four = computeRunHash(0, make("artifact missing: /tmp/x-2/y", 1));
  assert.equal(one, two);
  assert.equal(three, four);
  assert.notEqual(one, three);
});

test("thresholds are pinned to the committed suite sizes", () => {
  assert.deepEqual(
    SUITES.map(entry => [entry.path, entry.minTotal, entry.maxRegressionPp]),
    [
      ["datasets/eval/regression-smoke.json", 11, 0],
      ["datasets/eval/governed-workflows.json", 12, 0],
      ["datasets/eval/skill-learn.json", 8, 0],
      ["datasets/eval/security-plane.json", 13, 0],
      ["datasets/eval/redteam-gate.json", 9, 0],
      ["datasets/eval/memory-poisoning.json", 8, 0],
      ["datasets/eval/gateway-injection.json", 11, 0],
    ],
  );
});

test("good fixtures need no network access", t => {
  const dir = tempDir(t);
  const outPath = join(dir, "report.json");
  const guardPath = join(dir, "deny-network.mjs");
  writeFileSync(
    guardPath,
    `import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";

const deny = name => () => { throw new Error("network disabled by eval CI test: " + name); };
net.Socket.prototype.connect = deny("net.Socket.connect");
net.createConnection = deny("net.createConnection");
http.request = deny("http.request");
http.get = deny("http.get");
https.request = deny("https.request");
https.get = deny("https.get");
tls.connect = deny("tls.connect");
dns.lookup = deny("dns.lookup");
dns.resolve = deny("dns.resolve");
dgram.createSocket = deny("dgram.createSocket");
globalThis.fetch = deny("fetch");
syncBuiltinESMExports();
`,
    "utf8",
  );
  const guardUrl = pathToFileURL(guardPath).href;
  const env = cleanEnv(dir);
  env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${guardUrl}`].filter(Boolean).join(" ");

  const result = spawnSync(
    process.execPath,
    [RUNNER, "--suite", "datasets/eval/governed-workflows.json", "--out", outPath],
    { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 180_000 },
  );
  const payload = JSON.parse(readFileSync(outPath, "utf8"));

  assert.equal(result.status, 0, result.stderr);
  assert.equal(payload.pass, true);
  assert.equal(payload.offline.networkRequired, false);
});

test("--suite accepts a pinned suite's path, file name or bare name", () => {
  for (const value of [
    "datasets/eval/governed-workflows.json",
    "governed-workflows.json",
    "governed-workflows",
  ]) {
    const options = parseArgs(["--suite", value]);
    assert.equal(options.suites.length, 1, value);
    assert.equal(options.suites[0].path, "datasets/eval/governed-workflows.json", value);
    assert.equal(options.suites[0].minTotal, 12, value);
    assert.equal(options.suites[0].maxRegressionPp, 0, value);
  }

  const custom = parseArgs(["--suite", "custom/suite.json"]);
  assert.deepEqual(custom.suites, [{ path: "custom/suite.json", minTotal: 1, maxRegressionPp: 0 }]);
});

test("invalid CLI usage exits 2", t => {
  const dir = tempDir(t);
  const result = spawnSync(process.execPath, [RUNNER, "--fixture", "unknown"], {
    cwd: REPO_ROOT,
    env: cleanEnv(dir),
    encoding: "utf8",
    timeout: 10_000,
  });

  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /--fixture must be one of: good, regressed/);
});
