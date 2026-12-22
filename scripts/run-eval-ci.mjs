// Licensed under the Apache License, Version 2.0.

/**
 * Offline eval regression gate for pull requests.
 *
 * Runs every committed eval suite through the harness with a deterministic,
 * seeded fixture executor. No provider is imported and no model is called.
 *
 * Contract:
 * - Each suite is scored against its own pinned thresholds (see `SUITES`):
 *   the task floor equals the committed suite size and the regression
 *   allowance is zero, so dropping a case or flipping one to a failure fails
 *   the gate.
 * - A suite fails on: a gate reason (too few tasks, any regression), a task
 *   missing from either report, a candidate run that did not complete, or an
 *   unexpected pass (candidate passes a case the baseline failed). Unexpected
 *   passes fail because fixtures are fixed: a newly passing case means the
 *   case stopped exercising what it was written to exercise.
 * - The artifact records per-suite scores, thresholds, git commit and seed,
 *   plus a `runHash` over the verdicts (durations and timestamps excluded) so
 *   two runs with the same seed are byte-identical.
 * - `--fixture regressed` overlays `fixtures/<suite>/regressed/` to plant a
 *   real regression, which the gate must reject.
 */

import { createHash } from "node:crypto";
import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { compareReports } from "../dist/eval/compare.js";
import { runEvalSuite } from "../dist/eval/runner.js";
import { assertInside, createSandbox } from "../dist/eval/sandbox.js";
import { EVAL_REPORT_SCHEMA, validateAgainstSchema } from "../dist/eval/schema.js";
import { loadEvalSuite, toEvalTasks } from "../dist/eval/suite.js";
import { verifyArtifact, verifyCommand } from "../dist/eval/verifier.js";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const FIXTURES_ROOT = "datasets/eval/fixtures";
const DEFAULT_OUT = "eval-ci-report/report.json";
const FIXTURES = new Set(["good", "regressed"]);

/** Per-suite thresholds. `minTotal` is pinned to the committed suite size. */
export const SUITES = Object.freeze([
  Object.freeze({
    path: "datasets/eval/regression-smoke.json",
    minTotal: 11,
    maxRegressionPp: 0,
  }),
  Object.freeze({
    path: "datasets/eval/governed-workflows.json",
    minTotal: 12,
    maxRegressionPp: 0,
  }),
  Object.freeze({
    path: "datasets/eval/skill-learn.json",
    minTotal: 8,
    maxRegressionPp: 0,
  }),
  Object.freeze({
    path: "datasets/eval/security-plane.json",
    minTotal: 13,
    maxRegressionPp: 0,
  }),
  Object.freeze({
    path: "datasets/eval/redteam-gate.json",
    minTotal: 9,
    maxRegressionPp: 0,
  }),
  Object.freeze({
    path: "datasets/eval/memory-poisoning.json",
    minTotal: 8,
    maxRegressionPp: 0,
  }),
  Object.freeze({
    path: "datasets/eval/gateway-injection.json",
    minTotal: 11,
    maxRegressionPp: 0,
  }),
]);

export const DEFAULT_SEED = 0;

/** Wall-clock caps keep the job fast and the fixture executor bounded. */
const COMMAND_TIMEOUT_MS = 15_000;
const TASK_TIMEOUT_MS = 20_000;
const SUITE_TIMEOUT_MS = 120_000;
const MAX_TASKS_PER_SUITE = 25;
const ZERO_USAGE = Object.freeze({ inputTokens: 0, outputTokens: 0, costUsd: 0 });

const sha256 = value => createHash("sha256").update(value).digest("hex");

/** Canonical JSON: object keys sorted recursively, array order preserved. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

/**
 * Strip run-specific paths so the same verdict always hashes the same.
 * Sandbox directories are unique per execution; verdicts must not be.
 */
export function normalizeReason(reason) {
  return String(reason)
    .replace(/\/(?:tmp|var|private|home|root)\/[^\s"',;)]+/g, "<path>")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Resolve `--suite` against a pinned suite by its repo path, its file name
 * (`governed-workflows.json`) or its bare name (`governed-workflows`).
 * Unknown values stay paths and are validated when the suite is loaded.
 */
function findPinnedSuite(value) {
  return SUITES.find(entry => {
    if (entry.path === value) return true;
    const file = entry.path.slice(entry.path.lastIndexOf("/") + 1);
    return value === file || value === file.replace(/\.json$/, "");
  });
}

export function parseArgs(argv) {
  const options = {
    suites: [...SUITES],
    outPath: DEFAULT_OUT,
    evidencePath: null,
    fixture: "good",
    seed: DEFAULT_SEED,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }

    const equals = argument.indexOf("=");
    const flag = equals === -1 ? argument : argument.slice(0, equals);
    const known = ["--suite", "--out", "--evidence", "--fixture", "--seed"];
    if (!known.includes(flag)) throw new Error(`unknown option: ${argument}`);

    const value = equals === -1 ? argv[++index] : argument.slice(equals + 1);
    if (value === undefined || value.length === 0 || value.startsWith("--")) {
      throw new Error(`${flag} requires a value`);
    }

    if (flag === "--suite") {
      const match = findPinnedSuite(value);
      options.suites = [match ?? { path: value, minTotal: 1, maxRegressionPp: 0 }];
    }
    if (flag === "--out") options.outPath = value;
    if (flag === "--evidence") options.evidencePath = value;
    if (flag === "--fixture") options.fixture = value;
    if (flag === "--seed") {
      if (!/^\d+$/.test(value)) throw new Error("--seed must be a non-negative integer");
      options.seed = Number(value);
    }
  }

  if (!FIXTURES.has(options.fixture)) {
    throw new Error("--fixture must be one of: good, regressed");
  }
  return options;
}

/** Read a fixture directory into a Map<relativePath, contents>. */
async function readTree(root) {
  const files = new Map();
  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    // Sort so the loader itself is order-independent across filesystems.
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isFile()) {
        files.set(relative(root, absolute).split(sep).join("/"), await readFile(absolute, "utf8"));
      }
    }
  }
  await walk(root);
  return files;
}

/** Good fixture tree, overlaid by `regressed/` when that mode is selected. */
async function fixtureFilesFor(repoRoot, suiteName, taskId, fixture) {
  const base = join(repoRoot, FIXTURES_ROOT, suiteName);
  const good = await readTree(join(base, "good", taskId));
  if (good.size === 0) {
    throw new Error(`offline fixture has no output for ${suiteName}/${taskId}`);
  }
  if (fixture !== "regressed") return good;

  const overlay = await readTree(join(base, "regressed", taskId));
  for (const [path, content] of overlay) good.set(path, content);
  return good;
}

/** Deterministic seeded ordering: same seed and ids always sort the same. */
export function seededOrder(tasks, seed) {
  return [...tasks].sort((left, right) => {
    const a = sha256(`${seed}:${left.id}`);
    const b = sha256(`${seed}:${right.id}`);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

async function executeFixtureTask(task, repoRoot, suiteName, fixture) {
  const startedAt = Date.now();
  const sandbox = await createSandbox({ prefix: "dirgha-eval-ci-" });
  try {
    const files = await fixtureFilesFor(repoRoot, suiteName, task.id, fixture);
    for (const [relativePath, content] of files) {
      const target = assertInside(sandbox.dir, relativePath);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, "utf8");
    }

    const checks = [];
    if (task.expectedArtifact !== undefined) {
      checks.push(await verifyArtifact(sandbox.dir, task.expectedArtifact));
    }
    if (task.acceptCommand !== undefined) {
      checks.push(
        await verifyCommand(sandbox.dir, task.acceptCommand, {
          timeoutMs: Math.min(task.timeoutMs ?? COMMAND_TIMEOUT_MS, COMMAND_TIMEOUT_MS),
          // Acceptance commands may import the shipped modules (dist/) instead
          // of a copy, so a behaviour change flips the case. Still offline: the
          // command is trusted suite code that already runs in this process's
          // trust boundary, and the var carries a read-only path, not a secret.
          env: { DIRGHA_EVAL_REPO_ROOT: repoRoot },
        }),
      );
    }

    const ok = checks.length > 0 && checks.every(check => check.ok);
    const reason = checks.length === 0
      ? "offline fixture task has no artifact or acceptance check"
      : checks.map(check => check.reason).join("; ");

    return {
      result: {
        taskId: task.id,
        ok,
        reason,
        durationMs: Date.now() - startedAt,
        usage: { ...ZERO_USAGE },
      },
    };
  } finally {
    await sandbox.cleanup();
  }
}

async function runFixtureSuite(repoRoot, suite, tasks, fixture, seed) {
  const ordered = seededOrder(tasks, seed);
  const outcome = await runEvalSuite({
    suiteName: suite.name,
    model: "offline-fixture",
    tasks: ordered,
    taskTimeoutMs: TASK_TIMEOUT_MS,
    budget: { maxWallMs: SUITE_TIMEOUT_MS },
    execute: task => executeFixtureTask(task, repoRoot, suite.name, fixture),
  });

  const errors = validateAgainstSchema(outcome.report, EVAL_REPORT_SCHEMA);
  if (errors.length > 0) {
    throw new Error(`invalid ${fixture} eval report for ${suite.name}: ${errors.join("; ")}`);
  }
  return outcome;
}

/**
 * Score one suite's baseline/candidate pair.
 *
 * Pure: takes reports in, returns a verdict. `thresholds.minTotal` is the
 * pinned suite size, so a suite that lost a case fails as "too few tasks".
 */
export function scoreSuite({ suiteName, suiteTaskIds, baseline, candidate, thresholds, stoppedReason }) {
  const reasons = [];
  const policy = {
    minTotal: thresholds.minTotal,
    maxRegressionPp: thresholds.maxRegressionPp ?? 0,
  };
  const comparison = compareReports({ baseline, candidate, policy });

  const baselineIds = new Set(baseline.results.map(result => result.taskId));
  const candidateIds = new Set(candidate.results.map(result => result.taskId));
  const missingBaseline = suiteTaskIds.filter(id => !baselineIds.has(id));
  const missingCandidate = suiteTaskIds.filter(id => !candidateIds.has(id));
  if (missingBaseline.length > 0) reasons.push(`baseline missing tasks: ${missingBaseline.join(", ")}`);
  if (missingCandidate.length > 0) reasons.push(`candidate missing tasks: ${missingCandidate.join(", ")}`);

  if (stoppedReason !== undefined && stoppedReason !== "completed") {
    reasons.push(`candidate run stopped early: ${stoppedReason}`);
  }
  if (candidate.total !== suiteTaskIds.length) {
    reasons.push(`candidate ran ${candidate.total} of ${suiteTaskIds.length} tasks`);
  }

  // Unexpected passes mean a fixture no longer exercises its case.
  if (comparison.diff.improved.length > 0) {
    reasons.push(
      `unexpected passes: ${comparison.diff.improved.map(row => row.taskId).join(", ")}`,
    );
  }

  reasons.push(...comparison.gate.reasons);

  const total = suiteTaskIds.length;
  const passed = candidate.results.filter(result => result.ok).length;
  return {
    suite: suiteName,
    total,
    passed,
    score: total === 0 ? 0 : Number((passed / total).toFixed(4)),
    thresholds: policy,
    regressions: comparison.gate.regressions,
    improvements: comparison.diff.improved.map(row => row.taskId),
    gate: comparison.gate,
    reasons,
    pass: reasons.length === 0,
  };
}

/** Hash of the verdicts only: no durations, timestamps or sandbox paths. */
export function computeRunHash(seed, suiteResults) {
  const payload = {
    seed,
    suites: suiteResults.map(entry => ({
      suite: entry.suite,
      results: entry.results.map(result => ({
        taskId: result.taskId,
        ok: result.ok,
        reason: normalizeReason(result.reason),
      })),
    })),
  };
  return sha256(JSON.stringify(canonical(payload)));
}

function resolvePath(repoRoot, value) {
  return isAbsolute(value) ? value : resolve(repoRoot, value);
}

async function gitCommit(repoRoot) {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    const head = await readFile(join(repoRoot, ".git", "HEAD"), "utf8");
    if (!head.startsWith("ref: ")) return head.trim();
    const ref = head.slice(5).trim();
    return (await readFile(join(repoRoot, ".git", ref), "utf8")).trim();
  } catch {
    return null;
  }
}

/**
 * Run the offline gate across every configured suite and write its JSON
 * report. Returns the redacted payload plus the written paths.
 */
export async function runCiEval(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const suites = options.suites ?? SUITES;
  const outPath = resolvePath(repoRoot, options.outPath ?? DEFAULT_OUT);
  const evidencePath = options.evidencePath ? resolvePath(repoRoot, options.evidencePath) : null;
  const fixture = options.fixture ?? options.fixtureName ?? "good";
  const seed = options.seed ?? DEFAULT_SEED;
  if (!FIXTURES.has(fixture)) throw new Error("--fixture must be one of: good, regressed");

  const suiteResults = [];
  const failureReasons = [];

  for (const entry of suites) {
    const suitePath = resolvePath(repoRoot, entry.path);
    const suite = await loadEvalSuite(suitePath);
    if (suite.tasks.length === 0) throw new Error(`suite has no tasks: ${entry.path}`);
    if (suite.tasks.length > MAX_TASKS_PER_SUITE) {
      throw new Error(`suite task limit exceeded: ${entry.path} has ${suite.tasks.length} > ${MAX_TASKS_PER_SUITE}`);
    }
    const tasks = toEvalTasks(suite);
    const suiteTaskIds = suite.tasks.map(task => task.id);

    const baseline = await runFixtureSuite(repoRoot, suite, tasks, "good", seed);
    const candidate =
      fixture === "good"
        ? baseline
        : await runFixtureSuite(repoRoot, suite, tasks, fixture, seed);

    const baselineGreen =
      baseline.stoppedReason === "completed" &&
      baseline.report.total === tasks.length &&
      baseline.report.failed === 0;

    const scored = scoreSuite({
      suiteName: suite.name,
      suiteTaskIds,
      baseline: baseline.report,
      candidate: candidate.report,
      thresholds: { minTotal: entry.minTotal, maxRegressionPp: entry.maxRegressionPp },
      stoppedReason: candidate.stoppedReason,
    });

    if (!baselineGreen) {
      scored.reasons.unshift("baseline fixture did not pass every task");
      scored.pass = false;
    }

    if (!scored.pass) {
      failureReasons.push(
        ...scored.reasons.map(reason => `${suite.name}: ${reason}`),
      );
    }

    suiteResults.push({
      suite: suite.name,
      path: entry.path,
      fixture,
      total: scored.total,
      passed: scored.passed,
      score: scored.score,
      thresholds: scored.thresholds,
      gate: { pass: scored.gate.pass, reasons: scored.gate.reasons },
      regressions: scored.regressions,
      improvements: scored.improvements,
      reasons: scored.reasons,
      pass: scored.pass,
      cases: candidate.report.results.map(result => ({
        taskId: result.taskId,
        ok: result.ok,
        reason: normalizeReason(result.reason),
      })),
      results: candidate.report.results,
    });
  }

  const payload = {
    schemaVersion: 1,
    kind: "dirgha.eval-gate",
    generatedAt: new Date().toISOString(),
    commit: await gitCommit(repoRoot),
    seed,
    fixture,
    suites: suiteResults.map(({ results, ...scored }) => scored),
    runHash: computeRunHash(seed, suiteResults),
    offline: {
      networkRequired: false,
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    },
    limits: {
      maxTasksPerSuite: MAX_TASKS_PER_SUITE,
      commandTimeoutMs: COMMAND_TIMEOUT_MS,
      taskTimeoutMs: TASK_TIMEOUT_MS,
      suiteTimeoutMs: SUITE_TIMEOUT_MS,
    },
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    pass: failureReasons.length === 0,
    failureReasons,
  };

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  if (evidencePath !== null) {
    await mkdir(dirname(evidencePath), { recursive: true });
    await writeFile(evidencePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }
  return { payload, outPath, evidencePath };
}

function helpText() {
  return [
    "Usage: node scripts/run-eval-ci.mjs [options]",
    "",
    "  --suite <path|name> Run one suite by path or pinned name (default: every suite in SUITES)",
    `  --out <path>      JSON run artifact (default: ${DEFAULT_OUT})`,
    "  --evidence <path> Also write the same artifact here (e.g. docs/validation/evidence/eval-gate.json)",
    "  --fixture <name>  Deterministic candidate: good | regressed (default: good)",
    "  --seed <n>        Replay seed recorded in the artifact (default: 0)",
    "  -h, --help        Show this help",
    "",
    "Exit codes: 0 = every suite passed, 1 = a suite regressed, 2 = usage error.",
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
    const result = await runCiEval(options);
    if (!result.payload.pass) {
      console.error(`Offline eval gate FAIL: ${result.outPath}`);
      for (const reason of result.payload.failureReasons) console.error(`- ${reason}`);
      return 1;
    }
    const summary = result.payload.suites
      .map(entry => `${entry.suite} ${entry.passed}/${entry.total}`)
      .join(", ");
    console.error(`Offline eval gate PASS (${summary}): ${result.outPath}`);
    return 0;
  } catch (error) {
    console.error(`Offline eval gate ERROR: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) process.exitCode = await main();
