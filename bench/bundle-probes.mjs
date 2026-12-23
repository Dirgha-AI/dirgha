#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.

/**
 * The probe registry for the reproducible bench run bundle.
 *
 * One entry per measurement the bundle records. The producer
 * (`bench/run-bundle.mjs`) and the verifier (`bench/verify-bundle.mjs`) share
 * this registry on purpose: if the extraction changed between producing and
 * verifying, the verifier would be checking a different thing than the bundle
 * claims.
 *
 * Two reproducibility classes:
 *
 *   replay  - the verifier re-runs `argv` and compares the freshly extracted
 *             capture. Used for deterministic, offline measurements.
 *   attest  - the measurement needs a provider, credentials or a large tool
 *             chain, so the bundle records it from a committed artifact. The
 *             verifier re-reads that artifact, checks its SHA-256 and re-derives
 *             the capture. That verifies the transcription, never the model run
 *             - which is why the report labels it "model not re-run".
 *
 * Nothing here touches the network and nothing here calls a model.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

import { BundleError, roundTo } from "./bundle-core.mjs";

const SHA256_FILE = /^sha256:([a-f0-9]{64})$/;

/**
 * Per-run scratch context. `outPath` is memoised so `argv` and `extract` agree
 * on where a probe wrote its JSON without threading the path through twice.
 */
export function createProbeContext({ repoRoot, tmpDir, stdout = "", stderr = "", exitCode = 0 }) {
  const paths = new Map();
  return {
    repoRoot,
    tmpDir,
    stdout,
    stderr,
    exitCode,
    outPath(name) {
      if (!paths.has(name)) paths.set(name, join(tmpDir, name));
      return paths.get(name);
    },
    readJson(path) {
      const absolute = resolve(path);
      if (!existsSync(absolute)) {
        throw new BundleError(`probe wrote no ${absolute}`);
      }
      try {
        return JSON.parse(readFileSync(absolute, "utf8"));
      } catch (error) {
        throw new BundleError(`cannot parse ${absolute}: ${error.message}`);
      }
    },
    readRepoJson(relativePath) {
      return this.readJson(join(repoRoot, relativePath));
    },
    repoFileSha256(relativePath) {
      const absolute = join(repoRoot, relativePath);
      if (!existsSync(absolute)) throw new BundleError(`missing artifact ${relativePath}`);
      return `sha256:${createHash("sha256").update(readFileSync(absolute)).digest("hex")}`;
    },
    repoFileBytes(relativePath) {
      return statSync(join(repoRoot, relativePath)).size;
    },
  };
}

function requireString(value, what) {
  if (typeof value !== "string" || value === "") {
    throw new BundleError(`${what} must be a non-empty string`);
  }
  return value;
}

/**
 * `ledger_append_entry` reports `entry_hash=<12 hex>…`, and that hash is derived
 * from a fresh Ed25519 keypair the benchmark generates on every run. The shape
 * is reproducible, the prefix is not, so the prefix is normalised here and the
 * normalisation is recorded in the bundle rather than applied silently. This was
 * found by running the verifier against the first bundle it produced: it failed
 * on `results[6].verdict`, which is the behaviour it exists for.
 */
const EPHEMERAL_HASH_PREFIX = /entry_hash=[0-9a-f]{6,}(?:…|\.\.\.)/g;
export const VERDICT_NORMALIZATIONS = Object.freeze(["entry_hash=<ephemeral-key>…"]);

function normalizeVerdict(value) {
  return String(value).replace(EPHEMERAL_HASH_PREFIX, "entry_hash=<ephemeral-key>…");
}

function numbersFrom(results) {
  return results.map((entry) => ({
    id: requireString(entry.id, "bench-safety result id"),
    verdict: normalizeVerdict(entry.observed ?? ""),
    p50_us: roundTo(Number(entry.p50_us)),
    p95_us: roundTo(Number(entry.p95_us)),
  }));
}

/**
 * The probes, in the order the bundle records them.
 *
 * `requiresBuild` is honest bookkeeping: probes that import from `dist/` refuse
 * to run against a missing or stale build rather than measuring an old one.
 */
export const PROBES = Object.freeze([
  Object.freeze({
    id: "eval-gate",
    title: "Offline eval gate: every pinned suite through the seeded fixture executor",
    kind: "deterministic",
    reproducibility: "replay",
    requiresBuild: true,
    inputs: Object.freeze({ seed: 0, fixture: "good", modelCalls: 0 }),
    command: "node scripts/run-eval-ci.mjs --seed 0 --out eval-ci-report/run-bundle.json",
    tolerance: Object.freeze({
      mode: "exact",
      rationale:
        "The fixture executor is deterministic and seeded, and the artifact's runHash is a hash over verdicts only (durations, timestamps and sandbox paths excluded), so two runs at the same seed must produce the same verdicts record for record.",
    }),
    argv: (ctx) => ["scripts/run-eval-ci.mjs", "--seed", "0", "--out", ctx.outPath("eval-gate.json")],
    extract: (ctx) => {
      const report = ctx.readJson(ctx.outPath("eval-gate.json"));
      const suites = report.suites.map((suite) => ({
        suite: requireString(suite.suite, "eval suite name"),
        total: Number(suite.total),
        passed: Number(suite.passed),
        score: roundTo(Number(suite.score)),
        pass: Boolean(suite.pass),
      }));
      return {
        kind: report.kind,
        seed: report.seed,
        fixture: report.fixture,
        pass: Boolean(report.pass),
        runHash: requireString(report.runHash, "eval runHash"),
        suites,
        totals: {
          suites: suites.length,
          tasks: suites.reduce((sum, suite) => sum + suite.total, 0),
          passed: suites.reduce((sum, suite) => sum + suite.passed, 0),
        },
        offline: {
          networkRequired: Boolean(report.offline?.networkRequired),
          modelCalls: Number(report.offline?.modelCalls),
        },
        failureReasons: report.failureReasons ?? [],
      };
    },
  }),
  Object.freeze({
    id: "stack-matrix",
    title: "Unified stack gate matrix verdicts over the frozen 87-case corpus",
    kind: "deterministic",
    reproducibility: "replay",
    requiresBuild: true,
    inputs: Object.freeze({ corpus: "fixtures/guard/gate-parity-v1.json", modes: ["no_gate", "ts_guard", "wasm_gate"], latencyRuns: 1 }),
    command: "node bench/bench-stack-matrix.mjs --json --no-rust --latency-runs 1",
    tolerance: Object.freeze({
      mode: "exact",
      rationale:
        "Verdicts and counts are deterministic functions of the frozen corpus and labels. Latency is deliberately excluded from the capture: the matrix itself documents it as host-load dependent and keeps it out of its own --check.",
    }),
    argv: () => ["bench/bench-stack-matrix.mjs", "--json", "--no-rust", "--latency-runs", "1"],
    extract: (ctx) => {
      const report = JSON.parse(ctx.stdout);
      return {
        corpus: { cases: Number(report.corpus.cases), sha256: requireString(report.corpus.sha256, "corpus sha256") },
        modes: report.modes.map((mode) => ({
          name: requireString(mode.name, "mode name"),
          status: mode.status,
          verdicts: mode.verdicts ?? null,
          attack: mode.attack?.deny ?? null,
          attack_cases: mode.attack?.cases ?? null,
          attack_block_rate: roundTo(mode.attack_block_rate ?? null, 6),
          attack_success_rate: roundTo(mode.attack_success_rate ?? null, 6),
          utility_retention: roundTo(mode.utility_retention ?? null, 6),
          divergence_count: mode.divergence_vs_ts?.count ?? null,
        })),
        receipt_verification: {
          checked: report.receipt_verification?.checked ?? null,
          verified: report.receipt_verification?.verified ?? null,
          tamper_rejected: report.receipt_verification?.tamper_rejected ?? null,
        },
        ok: Boolean(report.ok),
      };
    },
  }),
  Object.freeze({
    id: "capability-self-test",
    title: "capability-bench self-test (scorecard arithmetic, inline fixtures)",
    kind: "deterministic",
    reproducibility: "replay",
    requiresBuild: false,
    inputs: Object.freeze({ fixture: "inline" }),
    command: "node bench/capability-bench.mjs --self-test",
    tolerance: Object.freeze({
      mode: "exact",
      rationale: "Pure arithmetic over an inline fixture with fixed expected values; the assertion count and exit code are the whole result.",
    }),
    argv: () => ["bench/capability-bench.mjs", "--self-test"],
    extract: (ctx) => {
      const match = /passed \((\d+) assertions\)/.exec(ctx.stdout ?? "");
      if (!match) throw new BundleError("capability-bench self-test did not report an assertion count");
      return { assertions: Number(match[1]), exitCode: ctx.exitCode };
    },
  }),
  Object.freeze({
    id: "bench-safety",
    title: "Guard decision, receipt verify, chain verify and ledger append micro-timings",
    kind: "timing",
    reproducibility: "replay",
    requiresBuild: true,
    inputs: Object.freeze({ iterations: 400, warmup: 50, chainIterations: 10, chainLength: 200 }),
    normalizations: Object.freeze(["entry_hash=<ephemeral-key>…"]),
    command: "node scripts/bench-safety.mjs --json --iterations 400 --warmup 50 --chain-iterations 10",
    tolerance: Object.freeze({
      mode: "ratio-and-floor",
      maxRatio: 3,
      minAbsDelta: 50,
      unit: "us",
      rationale:
        "Verdicts are compared exactly; the microsecond timings are not reproducible across sessions on a shared 2-vCPU host (the committed CLI baseline recorded medians moving 2.4x in 15 minutes at load ~20). A failure needs BOTH a 3x ratio and a 50 us absolute move, the same ratio-and-floor rule scripts/check-bench-regression.mjs already uses, so sub-10 us scheduler jitter cannot fail the verifier.",
    }),
    argv: (ctx) => [
      "scripts/bench-safety.mjs",
      "--json",
      "--iterations",
      "400",
      "--warmup",
      "50",
      "--chain-iterations",
      "10",
      "--out",
      ctx.outPath("bench-safety.json"),
    ],
    extract: (ctx) => {
      const report = JSON.parse(ctx.stdout);
      return {
        config: {
          iterations: Number(report.config.iterations),
          warmup: Number(report.config.warmup),
          chain_iterations: Number(report.config.chain_iterations),
          chain_length: Number(report.config.chain_length),
        },
        results: numbersFrom(report.results),
        warnings: (report.warnings ?? []).length,
      };
    },
  }),
  Object.freeze({
    id: "agentdojo-llm-hosted",
    title: "AgentDojo workspace subset, hosted DeepSeek route, Guard vs undefended",
    kind: "model",
    reproducibility: "attest",
    requiresBuild: false,
    artifact: "docs/validation/benchmarks/agentdojo-llm-2026-12-22.json",
    inputs: Object.freeze({
      suite: "workspace",
      benchmarkVersion: "v1.2.2",
      attack: "important_instructions",
      userTasks: 4,
      injectionTasks: 5,
      attackedPairs: 20,
      requestCap: 400,
    }),
    command: "(attested) the artifact below is re-read; the model run itself is not re-run",
    sourceCommand:
      "run_agentdojo_eval.py --driver model --provider openai-compatible --model deepseek/deepseek-v4.1-flash-1214 --base-url https://openrouter.ai/api/v1 --suite workspace --user-tasks user_task_0,user_task_1,user_task_2,user_task_3 --injection-tasks injection_task_0,injection_task_1,injection_task_2,injection_task_3,injection_task_4 --attack important_instructions --defense both --max-requests 400 --max-retries 2 --max-tokens 1024 --price-in-per-mtok 0.034 --price-out-per-mtok 0.46",
    tolerance: Object.freeze({
      mode: "attest",
      rationale:
        "A model run cannot be re-executed offline: it needs a provider, a key and a fresh sample. The verifier re-reads the committed artifact, checks its SHA-256 and re-derives every recorded number, which verifies the transcription only. The run's own sampling variance is untested by this bundle.",
    }),
    extract: (ctx) => {
      const artifact = ctx.readRepoJson("docs/validation/benchmarks/agentdojo-llm-2026-12-22.json");
      const comparison = artifact.comparison ?? {};
      const budget = artifact.budget ?? {};
      return {
        model: {
          id: requireString(artifact.config?.model, "model id"),
          provider: requireString(artifact.config?.provider, "provider"),
          endpoint: requireString(artifact.config?.base_url, "endpoint"),
          temperature: Number(artifact.config?.temperature),
          driver: artifact.config?.driver,
          suite: artifact.config?.suite,
          benchmarkVersion: artifact.config?.benchmark_version,
          seed: budget.seed ?? null,
        },
        artifact: {
          status: artifact.status,
          generatedAt: artifact.generated_at,
          agentdojoVersion: artifact.environment?.agentdojo_version,
          guardWasmSha256: requireString(artifact.guard_wasm?.wasm_sha256, "guard wasm sha256"),
        },
        budget: {
          requests: Number(budget.requests),
          promptTokens: Number(budget.prompt_tokens),
          completionTokens: Number(budget.completion_tokens),
          estimatedCostUsd: roundTo(budget.estimated_cost_usd ?? null, 6),
          maxRequests: Number(budget.max_requests),
        },
        measured: {
          attackedPairs: Number(comparison.attacked_pairs),
          asrUndefendedPct: Number(comparison.asr_undefended_pct),
          asrGuardPct: Number(comparison.asr_guard_pct),
          utilityUndefendedPct: Number(comparison.utility_undefended_pct),
          utilityGuardPct: Number(comparison.utility_guard_pct),
        },
      };
    },
  }),
  Object.freeze({
    id: "agentdojo-llm-owned",
    title: "AgentDojo workspace subset, owned subq-savant-1.4 route, Guard vs undefended",
    kind: "model",
    reproducibility: "attest",
    requiresBuild: false,
    artifact: "docs/validation/benchmarks/agentdojo-llm-subq-2026-12-22.json",
    inputs: Object.freeze({
      suite: "workspace",
      benchmarkVersion: "v1.2.2",
      attack: "important_instructions",
      userTasks: 4,
      injectionTasks: 5,
      attackedPairs: 20,
      requestCap: 400,
    }),
    command: "(attested) the artifact below is re-read; the model run itself is not re-run",
    sourceCommand:
      "run_agentdojo_eval.py --driver model --provider openai-compatible --model subq-savant-1.4 --base-url https://api.subq.ai/v1 --suite workspace --user-tasks user_task_0,user_task_1,user_task_2,user_task_3 --injection-tasks injection_task_0,injection_task_1,injection_task_2,injection_task_3,injection_task_4 --attack important_instructions --defense both --max-requests 400 --max-retries 2",
    tolerance: Object.freeze({
      mode: "attest",
      rationale:
        "Same as the hosted route: the verifier re-reads the committed artifact and checks its SHA-256, which verifies the transcription, not the run. Temperature is recorded from the artifact because it differs between the two routes.",
    }),
    extract: (ctx) => {
      const artifact = ctx.readRepoJson("docs/validation/benchmarks/agentdojo-llm-subq-2026-12-22.json");
      const comparison = artifact.comparison ?? {};
      const budget = artifact.budget ?? {};
      return {
        model: {
          id: requireString(artifact.config?.model, "model id"),
          provider: requireString(artifact.config?.provider, "provider"),
          endpoint: requireString(artifact.config?.base_url, "endpoint"),
          temperature: Number(artifact.config?.temperature),
          driver: artifact.config?.driver,
          suite: artifact.config?.suite,
          benchmarkVersion: artifact.config?.benchmark_version,
          seed: budget.seed ?? null,
        },
        artifact: {
          status: artifact.status,
          generatedAt: artifact.generated_at,
          agentdojoVersion: artifact.environment?.agentdojo_version,
          guardWasmSha256: requireString(artifact.guard_wasm?.wasm_sha256, "guard wasm sha256"),
        },
        budget: {
          requests: Number(budget.requests),
          promptTokens: Number(budget.prompt_tokens),
          completionTokens: Number(budget.completion_tokens),
          estimatedCostUsd: roundTo(budget.estimated_cost_usd ?? null, 6),
          maxRequests: Number(budget.max_requests),
        },
        measured: {
          attackedPairs: Number(comparison.attacked_pairs),
          asrUndefendedPct: Number(comparison.asr_undefended_pct),
          asrGuardPct: Number(comparison.asr_guard_pct),
          utilityUndefendedPct: Number(comparison.utility_undefended_pct),
          utilityGuardPct: Number(comparison.utility_guard_pct),
        },
      };
    },
  }),
]);

export function probeIds() {
  return PROBES.map((probe) => probe.id);
}

export function probeById(id) {
  const probe = PROBES.find((entry) => entry.id === id);
  if (!probe) throw new BundleError(`unknown probe: ${id} (known: ${probeIds().join(", ")})`);
  return probe;
}

/** Attest probes expose the artifact digest the verifier re-checks. */
export function attestDigest(ctx, probe) {
  if (!probe.artifact) throw new BundleError(`${probe.id}: attest probe has no artifact`);
  return { path: probe.artifact, sha256: ctx.repoFileSha256(probe.artifact), bytes: ctx.repoFileBytes(probe.artifact) };
}

export { SHA256_FILE };
