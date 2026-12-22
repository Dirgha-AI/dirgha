#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.

/**
 * Nightly offline red-team self-audit.
 *
 * Runs the committed security corpora on this checkout and scores each one
 * against floors pinned in `docs/validation/redteam-selfaudit-baseline.json`:
 *
 *   - `sandbox-redteam`      DI9 sandbox red-team suite (fs/network/proc/env/
 *                            seccomp/cgroup escape attempts);
 *   - `appsec-probes`        AppSec differential probe suite (fixture oracle,
 *                            probe-plan digest, findings and receipts);
 *   - `browser-qa-contract`  Browser QA unit contracts: URL/target resolution,
 *                            launch arguments, the honest unavailable state
 *                            and the fixture favicon, but never a browser
 *                            launch.
 *
 * No provider is imported and no model, browser or network endpoint is used:
 * every corpus is a fixed vitest file run through `vitest.offline.config.ts`
 * with file parallelism off.
 *
 * Gate contract (fail closed):
 *   - any failing test fails the run;
 *   - a corpus that selects fewer tests than its `minTotal` floor fails, so a
 *     deleted or renamed test cannot silently shrink the corpus;
 *   - a corpus that passes fewer tests than `minPassed`, or executes fewer
 *     than `minExecuted`, fails;
 *   - a missing runner report, a non-zero vitest exit, or a corpus that
 *     matched no tests fails;
 *   - a missing, unparsable, stale-path or malformed baseline fails.
 *
 * Host variance: the DI9 process-level cases skip with the adapter's honest
 * unavailable reason when bubblewrap is absent or its namespaces do not work.
 * The baseline records the strict floors measured with bubblewrap available
 * and a `fallback` floor set measured on the same corpora with the adapter
 * unavailable, so a host without the capability is scored honestly instead of
 * either failing every night or hiding a regression. The artifact records
 * which capability was probed.
 *
 * Determinism: the corpora take no seed and no model. `runHash` covers the
 * selected-test counts and per-corpus gate verdicts only, so a repeated run
 * on the same host produces the same hash; timestamps, durations and sandbox
 * paths are excluded.
 *
 * Usage:
 *   node scripts/redteam-selfaudit.mjs
 *   node scripts/redteam-selfaudit.mjs --out redteam-selfaudit-report/redteam-selfaudit.json
 *   node scripts/redteam-selfaudit.mjs --baseline docs/validation/redteam-selfaudit-baseline.json
 *
 * Exit codes: 0 every corpus met its floors, 1 a corpus regressed or the
 * baseline failed closed, 2 usage error.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { constants as fsConstants, accessSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

export const SCHEMA_VERSION = 1;
export const KIND = "dirgha.redteam-selfaudit";
export const BASELINE_KIND = "dirgha.redteam-selfaudit-baseline";
export const DEFAULT_BASELINE = "docs/validation/redteam-selfaudit-baseline.json";
export const DEFAULT_OUT = "docs/validation/evidence/redteam-selfaudit.json";

/** Unit contracts from the browser QA suite: no browser is ever launched. */
export const BROWSER_QA_CONTRACT_FILTER = [
  "honest unavailable state",
  "resolves Chromium per host platform",
  "keeps macOS Chrome off the login keychain",
  "picks the blank page target",
  "finds a Playwright Chromium build",
  "serves the favicon it references",
  "refuses non-loopback targets",
].join("|");

export const CORPORA = Object.freeze([
  Object.freeze({
    id: "sandbox-redteam",
    title: "DI9 sandbox red-team",
    path: "src/safety/sandbox/__tests__/sandbox-redteam.test.ts",
    filter: null,
    capability: "bubblewrap",
    note: "Process-level escape attempts; real-process cases skip honestly when bubblewrap or its namespaces are unavailable.",
  }),
  Object.freeze({
    id: "appsec-probes",
    title: "AppSec differential probe suite",
    path: "src/appsec/__tests__/appsec.test.ts",
    filter: null,
    capability: null,
    note: "Loopback fixture oracle, probe-plan digest, findings and receipts.",
  }),
  Object.freeze({
    id: "browser-qa-contract",
    title: "Browser QA unit contracts (no browser launch)",
    path: "src/browser-qa/__tests__/browser-qa.test.ts",
    filter: BROWSER_QA_CONTRACT_FILTER,
    capability: null,
    note: "Launch arguments, platform resolution, page-target choice, honest unavailable state and fixture serving; the browser-driven journey tests are excluded.",
  }),
]);

const CORPUS_TIMEOUT_MS = 300_000;
const CAPABILITY_TIMEOUT_MS = 10_000;

const sha256 = value => createHash("sha256").update(value).digest("hex");

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

/** Environment for the corpora: no credential-shaped variables, no update check. */
export function cleanEnv(env = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (/(?:API_KEY|_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)) continue;
    clean[key] = value;
  }
  clean.CI = clean.CI ?? "1";
  clean.DIRGHA_NO_UPDATE_CHECK = "1";
  clean.DIRGHA_TELEMETRY = "0";
  clean.NO_COLOR = "1";
  clean.FORCE_COLOR = "0";
  return clean;
}

function runProcess(command, args, { cwd, env, timeoutMs }) {
  return new Promise(resolveRun => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const capture = chunk => {
      output += chunk.toString("utf8");
      if (output.length > 20_000) output = output.slice(-20_000);
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", error => {
      clearTimeout(timer);
      resolveRun({ code: null, signal: null, timedOut: false, output: `spawn failed: ${error.message}` });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, timedOut, output });
    });
  });
}

/** True when bubblewrap can create the namespaces the DI9 cases exercise. */
export async function probeBubblewrap() {
  try {
    accessSync("/usr/bin/bwrap", fsConstants.X_OK);
  } catch {
    return false;
  }
  const probe = await runProcess(
    "/usr/bin/bwrap",
    ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-all", "--die-with-parent", "/usr/bin/true"],
    { env: cleanEnv(), timeoutMs: CAPABILITY_TIMEOUT_MS },
  );
  return probe.code === 0 && !probe.timedOut;
}

/** Count selected assertions from a vitest JSON report. */
export function summarizeReport(corpus, report) {
  const files = Array.isArray(report?.testResults) ? report.testResults : [];
  const assertions = files.flatMap(file =>
    Array.isArray(file?.assertionResults) ? file.assertionResults : [],
  );
  // Vitest reports filtered-out tests as "skipped" in the JSON report, so a
  // filtered corpus scores only the titles its own pattern selects.
  const matcher = corpus.filter ? new RegExp(corpus.filter) : null;
  const selected = matcher
    ? assertions.filter(assertion => matcher.test(String(assertion?.title ?? "")))
    : assertions;
  let passed = 0;
  let failed = 0;
  for (const assertion of selected) {
    if (assertion.status === "passed") passed += 1;
    else if (assertion.status === "failed") failed += 1;
  }
  return { total: selected.length, passed, failed, skipped: selected.length - passed - failed };
}

/** Run one corpus through the offline vitest config, one file at a time. */
export async function runCorpusVitest(corpus, options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const reportDir = options.reportDir ?? join(repoRoot, "redteam-selfaudit-report", "raw");
  const reportPath = join(reportDir, `${corpus.id}.json`);
  await mkdir(dirname(reportPath), { recursive: true });

  const args = [
    join(repoRoot, "node_modules", "vitest", "vitest.mjs"),
    "run",
    "--config",
    "vitest.offline.config.ts",
    corpus.path,
    "--reporter=json",
    `--outputFile=${reportPath}`,
    "--no-file-parallelism",
    "--no-color",
  ];
  if (corpus.filter) args.push(`--testNamePattern=${corpus.filter}`);

  const startedAt = Date.now();
  const run = await runProcess(process.execPath, args, {
    cwd: repoRoot,
    env: cleanEnv(),
    timeoutMs: CORPUS_TIMEOUT_MS,
  });
  const durationMs = Date.now() - startedAt;

  if (run.timedOut) return { error: `timed out after ${CORPUS_TIMEOUT_MS}ms`, durationMs };

  let report;
  try {
    report = JSON.parse(await readFile(reportPath, "utf8"));
  } catch {
    const tail = run.output.trim().split("\n").slice(-6).join(" | ");
    return {
      error: `no JSON report (vitest exit ${run.code ?? run.signal}): ${tail || "no output"}`,
      durationMs,
    };
  }

  return { ...summarizeReport(corpus, report), exitCode: run.code, durationMs };
}

/** Validate a parsed baseline against the configured corpora. Returns errors. */
export function validateBaseline(value, corpora = CORPORA) {
  if (!isPlainObject(value)) return ["baseline is not a JSON object"];
  const errors = [];
  if (value.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  }
  if (value.kind !== BASELINE_KIND) errors.push(`kind must be ${BASELINE_KIND}`);
  if (!isPlainObject(value.corpora)) return [...errors, "corpora must be an object"];

  const configured = new Map(corpora.map(corpus => [corpus.id, corpus]));

  const checkFloors = (floors, label) => {
    if (!isPlainObject(floors)) {
      errors.push(`${label} must be an object`);
      return;
    }
    for (const key of ["minTotal", "minPassed", "minExecuted"]) {
      if (!isNonNegativeInteger(floors[key])) {
        errors.push(`${label}.${key} must be a non-negative integer`);
      }
    }
    if (floors.maxFailed !== 0) {
      errors.push(`${label}.maxFailed must be 0 (a green baseline gates on any failure)`);
    }
    if (isNonNegativeInteger(floors.minPassed) && isNonNegativeInteger(floors.minTotal) && floors.minPassed > floors.minTotal) {
      errors.push(`${label}.minPassed cannot exceed minTotal`);
    }
    if (isNonNegativeInteger(floors.minExecuted) && isNonNegativeInteger(floors.minTotal) && floors.minExecuted > floors.minTotal) {
      errors.push(`${label}.minExecuted cannot exceed minTotal`);
    }
    if (isNonNegativeInteger(floors.minPassed) && isNonNegativeInteger(floors.minExecuted) && floors.minPassed < floors.minExecuted) {
      errors.push(`${label}.minPassed cannot be below minExecuted (passing implies executed)`);
    }
  };

  for (const [id, entry] of Object.entries(value.corpora)) {
    const corpus = configured.get(id);
    if (!corpus) {
      errors.push(`baseline lists unknown corpus: ${id}`);
      continue;
    }
    if (!isPlainObject(entry)) {
      errors.push(`${id}: entry must be an object`);
      continue;
    }
    if (entry.path !== corpus.path) {
      errors.push(`${id}: path does not match the corpus (${entry.path})`);
    }
    const observed = entry.observed;
    if (!isPlainObject(observed) || !["total", "passed", "failed", "skipped"].every(key => isNonNegativeInteger(observed?.[key]))) {
      errors.push(`${id}: observed counts must be non-negative integers`);
    } else if (observed.passed + observed.failed + observed.skipped !== observed.total) {
      errors.push(`${id}: observed counts do not add up to total`);
    } else if (observed.failed !== 0) {
      errors.push(`${id}: observed.failed must be 0 (only a green run may seed floors)`);
    }
    checkFloors(entry.floors, `${id}.floors`);
    if (corpus.capability) {
      if (entry.capability !== corpus.capability) {
        errors.push(`${id}.capability must be "${corpus.capability}"`);
      }
      if (!isPlainObject(entry.fallback)) {
        errors.push(`${id}: a host-dependent corpus needs fallback floors`);
      } else {
        checkFloors(entry.fallback?.floors, `${id}.fallback.floors`);
      }
    }
  }

  for (const corpus of corpora) {
    if (!(corpus.id in value.corpora)) errors.push(`baseline missing corpus: ${corpus.id}`);
  }
  return errors;
}

export async function loadBaseline(baselinePath, corpora = CORPORA) {
  let raw;
  try {
    raw = await readFile(baselinePath, "utf8");
  } catch (error) {
    throw new Error(`baseline unreadable: ${error.code ?? error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`baseline is not valid JSON: ${error.message}`);
  }
  const errors = validateBaseline(parsed, corpora);
  if (errors.length > 0) throw new Error(`invalid baseline: ${errors.join("; ")}`);
  return parsed;
}

/**
 * Score every corpus against its baseline floors. Pure: results in, verdict out.
 * `results` maps a corpus id to `{ total, passed, failed, skipped, exitCode,
 * durationMs, corpusHash, error }`; `capabilities` maps a capability name to
 * the probed boolean.
 */
export function evaluateAudit({ corpora = CORPORA, results = {}, baseline = null, capabilities = {} }) {
  const entries = [];
  const failureReasons = [];

  const baselineErrors = baseline ? validateBaseline(baseline, corpora) : ["baseline missing"];
  if (baselineErrors.length > 0) {
    failureReasons.push(`baseline invalid: ${baselineErrors.join("; ")}`);
  }

  for (const corpus of corpora) {
    const result = results[corpus.id];
    const baselineEntry = baseline?.corpora?.[corpus.id];
    const reasons = [];

    const capabilityAvailable = corpus.capability ? capabilities[corpus.capability] === true : true;
    const floors = capabilityAvailable
      ? baselineEntry?.floors ?? null
      : baselineEntry?.fallback?.floors ?? null;

    if (!result) {
      reasons.push("corpus did not run");
    } else if (result.error) {
      reasons.push(`runner error: ${result.error}`);
    } else {
      if (result.total === 0) reasons.push("corpus matched no tests");
      if (!floors) {
        reasons.push("no usable floors from baseline");
      } else {
        if (result.failed > floors.maxFailed) {
          reasons.push(`${result.failed} failing test(s) (max ${floors.maxFailed})`);
        }
        if (result.total < floors.minTotal) {
          reasons.push(`selected ${result.total} test(s), below floor ${floors.minTotal}`);
        }
        if (result.passed < floors.minPassed) {
          reasons.push(`${result.passed} passing test(s), below floor ${floors.minPassed}`);
        }
        if (result.passed + result.failed < floors.minExecuted) {
          reasons.push(`${result.passed + result.failed} executed test(s), below floor ${floors.minExecuted}`);
        }
      }
      if (typeof result.exitCode === "number" && result.exitCode !== 0) {
        reasons.push(`vitest exited ${result.exitCode}`);
      }
    }

    const observed = baselineEntry?.observed;
    const total = result?.total ?? 0;
    const passed = result?.passed ?? 0;
    entries.push({
      id: corpus.id,
      title: corpus.title,
      path: corpus.path,
      filter: corpus.filter,
      note: corpus.note,
      capability: corpus.capability,
      total,
      passed,
      failed: result?.failed ?? 0,
      skipped: result?.skipped ?? 0,
      score: total === 0 ? 0 : Number((passed / total).toFixed(4)),
      floors,
      gate: { pass: reasons.length === 0, reasons },
      delta: observed
        ? {
            total: total - observed.total,
            passed: passed - observed.passed,
            failed: (result?.failed ?? 0) - observed.failed,
            skipped: (result?.skipped ?? 0) - observed.skipped,
          }
        : null,
      corpusHash: result?.corpusHash ?? null,
      durationMs: result?.durationMs ?? null,
    });

    if (reasons.length > 0) {
      failureReasons.push(...reasons.map(reason => `${corpus.id}: ${reason}`));
    }
  }

  return { corpora: entries, pass: failureReasons.length === 0, failureReasons };
}

/** Hash of the verdicts only: no durations, timestamps or host paths. */
export function computeRunHash(entries) {
  const payload = [...entries]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map(entry => ({
      id: entry.id,
      total: entry.total,
      passed: entry.passed,
      failed: entry.failed,
      skipped: entry.skipped,
      pass: entry.gate.pass,
    }));
  return sha256(JSON.stringify(canonical(payload)));
}

async function gitCommit(repoRoot) {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  const run = await runProcess("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    env: cleanEnv(),
    timeoutMs: 10_000,
  });
  if (run.code !== 0) return null;
  return run.output.trim().split("\n")[0] || null;
}

async function hashFile(path) {
  try {
    return sha256(await readFile(path));
  } catch {
    return null;
  }
}

function resolvePath(repoRoot, value) {
  return isAbsolute(value) ? value : resolve(repoRoot, value);
}

function repoRelative(repoRoot, absolutePath) {
  return relative(repoRoot, absolutePath).split("\\").join("/");
}

/**
 * Run every corpus, score it, and write the trend artifact. Returns the
 * payload plus the written path.
 */
export async function runSelfAudit(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const corpora = options.corpora ?? CORPORA;
  const baselinePath = resolvePath(repoRoot, options.baselinePath ?? DEFAULT_BASELINE);
  const outPath = resolvePath(repoRoot, options.outPath ?? DEFAULT_OUT);
  const runCorpus = options.runCorpus ?? runCorpusVitest;
  const reportDir = options.reportDir ?? join(repoRoot, "redteam-selfaudit-report", "raw");
  const probeCapability = options.probeCapability ?? (async name => name === "bubblewrap" && probeBubblewrap());

  let baseline = null;
  let baselineError = null;
  try {
    baseline = await loadBaseline(baselinePath, corpora);
  } catch (error) {
    baselineError = error instanceof Error ? error.message : String(error);
  }

  const capabilities = {};
  for (const corpus of corpora) {
    if (corpus.capability && !(corpus.capability in capabilities)) {
      capabilities[corpus.capability] = Boolean(await probeCapability(corpus.capability));
    }
  }

  const results = {};
  const corpusHash = {};
  for (const corpus of corpora) {
    results[corpus.id] = await runCorpus(corpus, { repoRoot, reportDir });
    corpusHash[corpus.id] = await hashFile(join(repoRoot, corpus.path));
  }
  for (const corpus of corpora) {
    if (results[corpus.id] && !results[corpus.id].error) {
      results[corpus.id].corpusHash = corpusHash[corpus.id];
    }
  }

  const audit = evaluateAudit({ corpora, results, baseline, capabilities });
  if (baselineError) {
    audit.failureReasons.unshift(`baseline unreadable: ${baselineError}`);
    audit.pass = false;
  }

  const totals = audit.corpora.reduce(
    (sum, entry) => ({
      tests: sum.tests + entry.total,
      passed: sum.passed + entry.passed,
      failed: sum.failed + entry.failed,
      skipped: sum.skipped + entry.skipped,
    }),
    { tests: 0, passed: 0, failed: 0, skipped: 0 },
  );

  const payload = {
    schemaVersion: SCHEMA_VERSION,
    kind: KIND,
    generatedAt: new Date().toISOString(),
    commit: await gitCommit(repoRoot),
    deterministic: {
      seeded: false,
      seed: null,
      note: "The corpora are fixed, offline vitest suites: no seed and no model. runHash covers the selected-test counts and gate verdicts only, so repeating a run on the same host produces the same hash.",
    },
    baseline: baseline
      ? {
          path: repoRelative(repoRoot, baselinePath),
          kind: baseline.kind,
          updatedAt: baseline.updatedAt ?? null,
          commit: baseline.commit ?? null,
          sha256: await hashFile(baselinePath),
        }
      : {
          path: repoRelative(repoRoot, baselinePath),
          error: baselineError,
          sha256: null,
        },
    capabilities,
    corpora: audit.corpora,
    totals,
    runHash: computeRunHash(audit.corpora),
    offline: {
      networkRequired: false,
      modelCalls: 0,
      browserLaunches: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    },
    limits: {
      corpusTimeoutMs: CORPUS_TIMEOUT_MS,
      maxConcurrentCorpora: 1,
      fileParallelism: false,
    },
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    pass: audit.pass,
    failureReasons: audit.failureReasons,
  };

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { payload, outPath };
}

export function parseArgs(argv) {
  const options = { outPath: DEFAULT_OUT, baselinePath: DEFAULT_BASELINE, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    const equals = argument.indexOf("=");
    const flag = equals === -1 ? argument : argument.slice(0, equals);
    const known = ["--out", "--baseline"];
    if (!known.includes(flag)) throw new Error(`unknown option: ${argument}`);
    const value = equals === -1 ? argv[++index] : argument.slice(equals + 1);
    if (value === undefined || value.length === 0 || value.startsWith("--")) {
      throw new Error(`${flag} requires a value`);
    }
    if (flag === "--out") options.outPath = value;
    if (flag === "--baseline") options.baselinePath = value;
  }
  return options;
}

function helpText() {
  return [
    "Usage: node scripts/redteam-selfaudit.mjs [options]",
    "",
    `  --out <path>       Trend artifact (default: ${DEFAULT_OUT})`,
    `  --baseline <path>  Committed floors (default: ${DEFAULT_BASELINE})`,
    "  -h, --help         Show this help",
    "",
    "Corpora: " + CORPORA.map(corpus => corpus.id).join(", "),
    "Exit codes: 0 = every corpus met its floors, 1 = regression or invalid baseline, 2 = usage error.",
  ].join("\n");
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error("Run with --help for usage.");
    return 2;
  }
  if (options.help) {
    console.log(helpText());
    return 0;
  }
  try {
    const { payload, outPath } = await runSelfAudit(options);
    if (!payload.pass) {
      console.error(`Red-team self-audit FAIL: ${outPath}`);
      for (const reason of payload.failureReasons) console.error(`- ${reason}`);
      return 1;
    }
    const summary = payload.corpora
      .map(entry => `${entry.id} ${entry.passed}/${entry.total}`)
      .join(", ");
    console.error(`Red-team self-audit PASS (${summary}): ${outPath}`);
    return 0;
  } catch (error) {
    console.error(`Red-team self-audit ERROR: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) process.exitCode = await main();
