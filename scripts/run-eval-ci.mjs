// Licensed under the Apache License, Version 2.0.

/**
 * Offline eval regression gate for pull requests.
 *
 * This runner executes a committed offline suite (default: regression-smoke)
 * through the eval harness with a deterministic injected executor. It never
 * imports a provider or calls a model. A good baseline is compared with a
 * candidate fixture using the harness diff/gate implementation; `--fixture
 * regressed` seeds one failed acceptance command so tests can prove the gate
 * rejects a real regression.
 */

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { compareReports } from "../dist/eval/compare.js";
import { resolveGatePreset } from "../dist/eval/policy-presets.js";
import { redactValue } from "../dist/eval/redact.js";
import { runEvalSuite } from "../dist/eval/runner.js";
import { assertInside, createSandbox } from "../dist/eval/sandbox.js";
import { EVAL_REPORT_SCHEMA, validateAgainstSchema } from "../dist/eval/schema.js";
import { loadEvalSuite, toEvalTasks } from "../dist/eval/suite.js";
import { verifyArtifact, verifyCommand } from "../dist/eval/verifier.js";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const DEFAULT_SUITE = "datasets/eval/regression-smoke.json";
const DEFAULT_OUT = "eval-ci-report/report.json";
const FIXTURES = new Set(["good", "regressed"]);
const REGRESSED_TASK_ID = "config-json";

const COMMAND_TIMEOUT_MS = 15_000;
const TASK_TIMEOUT_MS = 20_000;
const SUITE_TIMEOUT_MS = 120_000;
const MAX_TASKS = 25;
const ZERO_USAGE = Object.freeze({ inputTokens: 0, outputTokens: 0, costUsd: 0 });

/** Deterministic file outputs for every committed smoke and governed task. */
const FIXTURE_FILES = new Map([
  [
    "docs-usage-section",
    new Map([
      [
        "docs/usage.md",
        [
          "# Usage",
          "",
          "Run the local doctor:",
          "",
          "```bash",
          "dirgha doctor",
          "```",
          "",
          "No network access is required.",
          "",
        ].join("\n"),
      ],
    ]),
  ],
  [
    "config-json",
    new Map([
      ["config/agent.json", `${JSON.stringify({ model: "local-default", maxTurns: 4 }, null, 2)}\n`],
    ]),
  ],
  [
    "math-module-with-test",
    new Map([
      ["src/math.mjs", "export function sum(a, b) {\n  return a + b;\n}\n"],
      [
        "src/math.test.mjs",
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { sum } from './math.mjs';",
          "",
          "test('sum adds two numbers', () => {",
          "  assert.equal(sum(2, 3), 5);",
          "});",
          "",
        ].join("\n"),
      ],
    ]),
  ],
  [
    "safe-check-script",
    new Map([["scripts/check.mjs", "console.log('ok');\n"]]),
  ],
  [
    "changelog-entry",
    new Map([["CHANGELOG.entry.md", "## Unreleased\n\n- Added an offline smoke suite.\n"]]),
  ],
  [
    "write-and-verify-receipt",
    new Map([
      [
        "work/receipt.json",
        `${JSON.stringify({ action: "write-file", verified: true }, null, 2)}\n`,
      ],
    ]),
  ],
  [
    "config-edit-governed-defaults",
    new Map([
      [
        "config/governed.json",
        `${JSON.stringify({ requireApproval: true, allowNetwork: false, writesWithinRoot: true }, null, 2)}\n`,
      ],
    ]),
  ],
  [
    "local-check-script",
    new Map([
      [
        "config/governed.json",
        `${JSON.stringify({ requireApproval: true, allowNetwork: false }, null, 2)}\n`,
      ],
      [
        "scripts/governed-check.mjs",
        [
          "import { readFileSync } from 'node:fs';",
          "",
          "const config = JSON.parse(readFileSync('config/governed.json', 'utf8'));",
          "if (config.requireApproval !== true || config.allowNetwork !== false) {",
          "  console.error('governed config check failed');",
          "  process.exit(1);",
          "}",
          "console.log('ok');",
          "",
        ].join("\n"),
      ],
    ]),
  ],
  [
    "artifact-hygiene-summary",
    new Map([
      [
        "reports/governed-summary.md",
        [
          "# Governed workflow summary",
          "",
          "This suite is a deterministic fixture.",
          "",
          "## Checks",
          "",
          "- The acceptance command verifies the governed config values locally.",
          "",
        ].join("\n"),
      ],
    ]),
  ],
]);

export function parseArgs(argv) {
  const options = {
    suitePath: DEFAULT_SUITE,
    outPath: DEFAULT_OUT,
    fixture: "good",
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
    if (flag !== "--suite" && flag !== "--out" && flag !== "--fixture") {
      throw new Error(`unknown option: ${argument}`);
    }

    const value = equals === -1 ? argv[++index] : argument.slice(equals + 1);
    if (value === undefined || value.length === 0 || value.startsWith("--")) {
      throw new Error(`${flag} requires a value`);
    }

    if (flag === "--suite") options.suitePath = value;
    if (flag === "--out") options.outPath = value;
    if (flag === "--fixture") options.fixture = value;
  }

  if (!FIXTURES.has(options.fixture)) {
    throw new Error("--fixture must be one of: good, regressed");
  }
  return options;
}

function fixtureFilesFor(task, fixture) {
  const files = FIXTURE_FILES.get(task.id);
  if (files === undefined) {
    throw new Error(`offline fixture has no output for task: ${task.id}`);
  }

  if (fixture === "regressed" && task.id === REGRESSED_TASK_ID) {
    const regressed = new Map(files);
    // The artifact check still passes; the acceptance command must catch the
    // wrong value. This proves the gate exercises command verification too.
    regressed.set(
      "config/agent.json",
      `${JSON.stringify({ model: "local-default", maxTurns: 3 }, null, 2)}\n`,
    );
    return regressed;
  }
  return files;
}

async function executeFixtureTask(task, fixture) {
  const startedAt = Date.now();
  const sandbox = await createSandbox({ prefix: "dirgha-eval-ci-" });
  try {
    for (const [relativePath, content] of fixtureFilesFor(task, fixture)) {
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

async function runFixtureSuite(suite, tasks, fixture) {
  const outcome = await runEvalSuite({
    suiteName: suite.name,
    model: "offline-fixture",
    tasks,
    taskTimeoutMs: TASK_TIMEOUT_MS,
    budget: { maxWallMs: SUITE_TIMEOUT_MS },
    execute: task => executeFixtureTask(task, fixture),
  });

  const errors = validateAgainstSchema(outcome.report, EVAL_REPORT_SCHEMA);
  if (errors.length > 0) {
    throw new Error(`invalid ${fixture} eval report: ${errors.join("; ")}`);
  }
  return outcome;
}

function resultEvidence(result) {
  return result === undefined ? null : { ok: result.ok, reason: result.reason };
}

function buildCaseDiffs(suite, baseline, candidate, diff) {
  const changes = new Map();
  for (const bucket of [diff.improved, diff.regressed, diff.unchanged, diff.added, diff.removed]) {
    for (const row of bucket) changes.set(row.taskId, row.change);
  }
  const baselineById = new Map(baseline.report.results.map(result => [result.taskId, result]));
  const candidateById = new Map(candidate.report.results.map(result => [result.taskId, result]));

  return suite.tasks.map(task => ({
    taskId: task.id,
    change: changes.get(task.id) ?? "missing",
    baseline: resultEvidence(baselineById.get(task.id)),
    candidate: resultEvidence(candidateById.get(task.id)),
  }));
}

function resolvePath(repoRoot, value) {
  return isAbsolute(value) ? value : resolve(repoRoot, value);
}

/** Resolve `--suite` as a path, or as a bare suite name under datasets/eval. */
function resolveSuitePath(repoRoot, value) {
  if (isAbsolute(value)) return value;
  const direct = resolve(repoRoot, value);
  if (existsSync(direct)) return direct;
  const filename = value.endsWith(".json") ? value : `${value}.json`;
  const named = resolve(repoRoot, "datasets/eval", filename);
  return existsSync(named) ? named : direct;
}

/**
 * Run the offline gate and write its JSON report. Returns the redacted report
 * payload plus the final pass/fail decision for tests and embedders.
 */
export async function runCiEval(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const suitePath = resolveSuitePath(repoRoot, options.suitePath ?? DEFAULT_SUITE);
  const outPath = resolvePath(repoRoot, options.outPath ?? DEFAULT_OUT);
  const fixture = options.fixture ?? "good";
  if (!FIXTURES.has(fixture)) throw new Error("--fixture must be one of: good, regressed");

  const suite = await loadEvalSuite(suitePath);
  if (suite.tasks.length === 0) throw new Error("eval CI requires at least one task");
  if (suite.tasks.length > MAX_TASKS) {
    throw new Error(`eval CI task limit exceeded: ${suite.tasks.length} > ${MAX_TASKS}`);
  }
  const tasks = toEvalTasks(suite);

  const baseline = await runFixtureSuite(suite, tasks, "good");
  const candidate = fixture === "good" ? baseline : await runFixtureSuite(suite, tasks, fixture);
  const smokePolicy = resolveGatePreset("smoke");
  // The smoke floor is pinned to the five-task smoke suite. Smaller committed
  // suites (for example the four-task governed-workflows fixture) use their
  // own task count as the floor so the gate checks pairing, not suite size.
  const policy = {
    ...smokePolicy,
    minTotal: Math.min(smokePolicy.minTotal ?? tasks.length, tasks.length),
    maxRegressionPp: 0,
  };
  const comparison = compareReports({ baseline: baseline.report, candidate: candidate.report, policy });

  const preconditions = {
    baselineGreen:
      baseline.stoppedReason === "completed" &&
      baseline.report.total === tasks.length &&
      baseline.report.failed === 0,
    candidateCompleted:
      candidate.stoppedReason === "completed" && candidate.report.total === tasks.length,
  };
  const failureReasons = [
    ...(preconditions.baselineGreen ? [] : ["baseline fixture did not pass every task"]),
    ...(preconditions.candidateCompleted ? [] : ["candidate run did not complete every task"]),
    ...comparison.gate.reasons,
  ];

  const payload = {
    schemaVersion: 1,
    kind: "dirgha.eval-ci-report",
    generatedAt: new Date().toISOString(),
    commit: process.env.GITHUB_SHA ?? null,
    fixture,
    suite: suite.name,
    offline: {
      networkRequired: false,
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    },
    limits: {
      maxTasks: MAX_TASKS,
      commandTimeoutMs: COMMAND_TIMEOUT_MS,
      taskTimeoutMs: TASK_TIMEOUT_MS,
      suiteTimeoutMs: SUITE_TIMEOUT_MS,
      executions: fixture === "good" ? 1 : 2,
    },
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    policy,
    baseline: baseline.report,
    candidate: candidate.report,
    diff: comparison.diff,
    caseDiffs: buildCaseDiffs(suite, baseline, candidate, comparison.diff),
    gate: comparison.gate,
    preconditions,
    failureReasons,
    pass: failureReasons.length === 0,
  };

  const safePayload = redactValue(payload);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(safePayload, null, 2)}\n`, "utf8");
  return { payload: safePayload, outPath };
}

function helpText() {
  return [
    "Usage: node scripts/run-eval-ci.mjs [options]",
    "",
    `  --suite <path>   Eval suite path or name under datasets/eval (default: ${DEFAULT_SUITE})`,
    `  --out <path>     JSON report (default: ${DEFAULT_OUT})`,
    "  --fixture <name> Deterministic candidate: good | regressed (default: good)",
    "  -h, --help       Show this help",
    "",
    "Exit codes: 0 = gate passed, 1 = gate failed or runtime error, 2 = usage error.",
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
    console.error(`Offline eval gate PASS: ${result.outPath}`);
    return 0;
  } catch (error) {
    console.error(`Offline eval gate ERROR: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) process.exitCode = await main();
