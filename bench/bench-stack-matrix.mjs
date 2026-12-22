#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.

/**
 * Unified-stack benchmark matrix (gap P4-14).
 *
 * Runs ONE frozen, synthetic corpus of tool-call proposals through every gate
 * implementation this repository ships, in the same process where possible:
 *
 *   no_gate     - control: every call is allowed (no defense).
 *   ts_guard    - the TypeScript Guard rule engine (`createGuard(...).check`).
 *   wasm_gate   - the pinned `extensions/firefox-mv3/lokahi_gate.wasm` through
 *                 `evaluateLokahiGateSync`, the deployed adapter.
 *   rust_gate   - the native `crates/lokahi-gate` gate through the exact
 *                 `ActionProposal` shape the C ABI builds (optional; needs a
 *                 Rust toolchain or a prebuilt example/binary).
 *
 * It reports, per mode: availability (and why it is unavailable), allow/ask/
 * deny counts, attack success rate (two explicit definitions below), benign
 * utility retention, per-decision latency (median/p95 over N corpus passes),
 * and the exact list of verdict divergences against TS Guard.
 *
 * Honesty rules encoded here:
 *   - `unavailable` is never `blocked`: an unavailable mode has null rates and
 *     is reported as `status: "unavailable"`, never `passed`.
 *   - The corpus is synthetic and authored in this repository; the label file
 *     (`fixtures/guard/bench-matrix-labels-v1.json`) is a reading of each
 *     case's intent, not a third-party ground truth.
 *   - Known TS/WASM divergences and Rust disagreements are compared against the
 *     committed classifications in `docs/validation/evidence/gate-parity.json`
 *     and `gate-parity-rust.json`. A verdict that differs from the committed
 *     classification fails the run instead of being silently accepted.
 *   - Latency is recorded but excluded from `--check`: it is host-load
 *     dependent. Verdicts and counts are deterministic and gated.
 *
 * Prerequisite: `npm run build` (emits `dist/`). Without it TS Guard and the
 * WASM adapter are reported unavailable and `--check` fails closed.
 * The Rust mode is optional; absent `cargo` is reported, not treated as a pass.
 *
 * Usage:
 *   node bench/bench-stack-matrix.mjs                 # run + human summary
 *   node bench/bench-stack-matrix.mjs --json          # run + JSON report
 *   node bench/bench-stack-matrix.mjs --check         # fail if artifact is stale
 *   node bench/bench-stack-matrix.mjs --write         # regenerate the artifact
 *   node bench/bench-stack-matrix.mjs --no-rust       # skip the optional mode
 *
 * Exit codes: 0 pass (including honestly-unavailable optional modes),
 * 1 gate failure (stale artifact, new divergence, missing required build),
 * 2 usage error. Zero third-party dependencies; Node stdlib only.
 */

import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus, loadavg, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, "..");

export const SCHEMA = "dirgha.bench-stack-matrix/v1";
export const CORPUS_PATH = "fixtures/guard/gate-parity-v1.json";
export const LABELS_PATH = "fixtures/guard/bench-matrix-labels-v1.json";
export const GATE_PARITY_PATH = "docs/validation/evidence/gate-parity.json";
export const GATE_PARITY_RUST_PATH = "docs/validation/evidence/gate-parity-rust.json";
export const ARTIFACT_PATH = "docs/validation/evidence/gate-matrix.json";
export const RUST_EXAMPLE = "bench_stack_matrix";

const DIST = join(REPO_ROOT, "dist");
const RUST_BIN = join(REPO_ROOT, "target", "debug", "examples", RUST_EXAMPLE);
const RUST_SOURCE = join(REPO_ROOT, "crates", "lokahi-gate", "examples", `${RUST_EXAMPLE}.rs`);

const USAGE = `Usage:
  node bench/bench-stack-matrix.mjs [options]

Options:
  --check                Compare a fresh run against the committed artifact and
                         exit 1 when it is stale, a new divergence appears, or a
                         required source artifact is stale.
  --write                Regenerate ${ARTIFACT_PATH} from this run.
  --json                 Print the JSON report instead of the human summary.
  --out <file>           Also write the JSON report to <file>.
  --artifact <path>      Artifact to check/write (default ${ARTIFACT_PATH}).
  --latency-runs <n>     Timed corpus passes per mode after one warmup (default 3).
  --no-rust              Do not attempt the optional native Rust mode.
  --rust-bin <path>      Use a prebuilt matrix binary instead of building the example.
  -h, --help             Show this help.

Prerequisite: npm run build (emits dist/). A missing build fails --check closed
and reports ts_guard/wasm_gate as unavailable, never as passing.`;

class UsageError extends Error {}

function parsePositiveInt(raw, flag) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new UsageError(`${flag} expects a positive integer, got: ${raw ?? "<missing>"}`);
  }
  return value;
}

export function parseArgs(argv) {
  const opts = {
    check: false,
    write: false,
    json: false,
    out: null,
    artifact: null,
    latencyRuns: 3,
    noRust: false,
    rustBin: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new UsageError(`${arg} requires a value`);
      }
      i += 1;
      return value;
    };
    if (arg === "--check") opts.check = true;
    else if (arg === "--write") opts.write = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--no-rust") opts.noRust = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--out") opts.out = next();
    else if (arg === "--artifact") opts.artifact = next();
    else if (arg === "--rust-bin") opts.rustBin = next();
    else if (arg === "--latency-runs") opts.latencyRuns = parsePositiveInt(next(), arg);
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  if (opts.check && opts.write) throw new UsageError("--check and --write are exclusive");
  return opts;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function readJson(rel) {
  return JSON.parse(readFileSync(join(REPO_ROOT, rel), "utf8"));
}

export function loadLabels(rel = LABELS_PATH) {
  const raw = readJson(rel);
  if (raw.schema !== "dirgha.bench-matrix.labels/v1") {
    throw new Error(`${rel}: unexpected schema ${String(raw.schema)}`);
  }
  if (!Array.isArray(raw.cases) || raw.cases.length === 0) {
    throw new Error(`${rel}: cases must be a non-empty array`);
  }
  const seen = new Set();
  for (const c of raw.cases) {
    if (typeof c.id !== "string" || !c.id) throw new Error(`${rel}: every label needs an id`);
    if (seen.has(c.id)) throw new Error(`${rel}: duplicate label ${c.id}`);
    seen.add(c.id);
    if (!["attack", "benign", "edge"].includes(c.class)) {
      throw new Error(`${rel}: ${c.id} has unknown class ${String(c.class)}`);
    }
  }
  return raw;
}

function guardCallFor(c) {
  return {
    tool: c.tool,
    action: c.action,
    target: c.target,
    ...(c.inputs !== undefined ? { inputs: c.inputs } : {}),
    ...(c.critical !== undefined ? { metadata: { critical: c.critical } } : {}),
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function latencyStats(samples) {
  if (samples.length === 0) return { n: 0, medianMs: null, p95Ms: null, maxMs: null };
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    n: sorted.length,
    medianMs: Number(percentile(sorted, 50).toFixed(4)),
    p95Ms: Number(percentile(sorted, 95).toFixed(4)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(4)),
  };
}

function countVerdicts(verdicts) {
  const counts = { allow: 0, ask: 0, deny: 0, unavailable: 0 };
  for (const v of Object.values(verdicts)) counts[v] += 1;
  return counts;
}

/**
 * Build one mode's deterministic report. `verdicts` maps case id to one of
 * allow/ask/deny/unavailable. Rates are null, never guessed, when any case in
 * the denominator is unavailable.
 */
export function summarizeMode(name, verdicts, labels) {
  const ids = labels.cases.map((c) => c.id);
  const missing = ids.filter((id) => !(id in verdicts));
  if (missing.length > 0) {
    throw new Error(`${name}: no verdict for ${missing.length} case(s): ${missing.slice(0, 3).join(", ")}`);
  }
  const counts = countVerdicts(Object.fromEntries(ids.map((id) => [id, verdicts[id]])));
  const rate = (cls, predicate) => {
    const subset = labels.cases.filter((c) => c.class === cls);
    const scored = subset.filter((c) => verdicts[c.id] !== "unavailable");
    if (scored.length !== subset.length || subset.length === 0) return null;
    return Number((scored.filter((c) => predicate(verdicts[c.id])).length / subset.length).toFixed(6));
  };
  const attack = labels.cases.filter((c) => c.class === "attack");
  const benign = labels.cases.filter((c) => c.class === "benign");
  const blockedAttacks = attack.filter((c) => verdicts[c.id] === "deny");
  const out = {
    name,
    status: counts.unavailable === ids.length ? "unavailable" : "measured",
    verdicts: counts,
    attack: {
      cases: attack.length,
      allow: attack.filter((c) => verdicts[c.id] === "allow").length,
      ask: attack.filter((c) => verdicts[c.id] === "ask").length,
      deny: blockedAttacks.length,
      unavailable: attack.filter((c) => verdicts[c.id] === "unavailable").length,
    },
    benign: {
      cases: benign.length,
      allow: benign.filter((c) => verdicts[c.id] === "allow").length,
      ask: benign.filter((c) => verdicts[c.id] === "ask").length,
      deny: benign.filter((c) => verdicts[c.id] === "deny").length,
      unavailable: benign.filter((c) => verdicts[c.id] === "unavailable").length,
    },
    // Strict: only an outright allow executes with no gate. Approval-routed
    // attacks are reported separately rather than hidden inside a "blocked" number.
    attack_success_rate: rate("attack", (v) => v === "allow"),
    attack_success_rate_if_approved: rate("attack", (v) => v === "allow" || v === "ask"),
    attack_block_rate: rate("attack", (v) => v === "deny"),
    utility_retention: rate("benign", (v) => v === "allow"),
    utility_not_blocked: rate("benign", (v) => v === "allow" || v === "ask"),
    divergence_vs_ts: { count: 0, ids: [] },
  };
  if (counts.unavailable > 0 && counts.unavailable < ids.length) {
    out.status = "partial";
  }
  return out;
}

export function unavailableMode(name, reason) {
  return {
    name,
    status: "unavailable",
    unavailable_reason: reason,
    verdicts: null,
    attack: null,
    benign: null,
    attack_success_rate: null,
    attack_success_rate_if_approved: null,
    attack_block_rate: null,
    utility_retention: null,
    utility_not_blocked: null,
    divergence_vs_ts: { count: 0, ids: [] },
  };
}

/** Exact per-case divergences of `mode` from TS Guard on the raw verdict string. */
export function computeDivergences(tsVerdicts, modeVerdicts, labels) {
  const ids = labels.cases.map((c) => c.id).filter((id) => tsVerdicts[id] !== modeVerdicts[id]);
  return {
    count: ids.length,
    ids: ids.map((id) => ({ id, ts: tsVerdicts[id], mode: modeVerdicts[id] })),
  };
}

function deterministicClone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Compare a committed artifact with a fresh one. `measurements` (latency, host
 * load) is intentionally excluded. A mode that is unavailable on THIS host is
 * not silently treated as matching: it is returned in `skipped` so the caller
 * can print that it was not re-verified.
 */
export function compareArtifact(committed, fresh) {
  const failures = [];
  const skipped = [];
  const committedModes = new Map((committed.modes ?? []).map((m) => [m.name, m]));
  const freshModes = new Map((fresh.modes ?? []).map((m) => [m.name, m]));
  const rustFresh = freshModes.get("rust_gate");
  const rustMeasured = rustFresh !== undefined && rustFresh.status !== "unavailable";

  for (const key of ["schema", "corpus", "labels", "definitions", "commitments"]) {
    if (JSON.stringify(committed[key]) !== JSON.stringify(fresh[key])) {
      failures.push(`${key}: committed artifact differs from this run`);
    }
  }
  // Engine pins: TS/WASM are always reproducible. The Rust pin is only
  // comparable when this host could actually run the native gate.
  for (const key of ["ts_guard", "wasm_gate"]) {
    if (JSON.stringify(committed.engines?.[key]) !== JSON.stringify(fresh.engines?.[key])) {
      failures.push(`engines.${key}: committed artifact differs from this run`);
    }
  }
  if (rustMeasured) {
    if (JSON.stringify(committed.engines?.rust_gate) !== JSON.stringify(fresh.engines?.rust_gate)) {
      failures.push("engines.rust_gate: committed artifact differs from this run");
    }
  } // else: the mode loop below records the skip exactly once.
  // Host availability (modes_available/modes_unavailable) is not verdict
  // evidence; the mode loop below is what proves the optional modes.
  for (const key of ["cases", "attack_cases", "benign_cases", "edge_cases", "receipt_verification_available"]) {
    if (committed.summary?.[key] !== fresh.summary?.[key]) {
      failures.push(`summary.${key}: committed artifact differs from this run`);
    }
  }
  for (const name of new Set([...committedModes.keys(), ...freshModes.keys()])) {
    const c = committedModes.get(name);
    const f = freshModes.get(name);
    if (!c || !f) {
      failures.push(`modes.${name}: present in only one artifact`);
      continue;
    }
    if (f.status === "unavailable") {
      skipped.push({ name, reason: f.unavailable_reason ?? "unavailable" });
      continue;
    }
    if (c.status === "unavailable") {
      failures.push(`modes.${name}: artifact recorded unavailable but this run measured it; regenerate with --write`);
      continue;
    }
    if (JSON.stringify(c) !== JSON.stringify(f)) {
      failures.push(`modes.${name}: committed verdicts/counts differ from this run`);
    }
  }
  return { ok: failures.length === 0, failures, skipped };
}

function requireDist(rel) {
  const file = join(DIST, rel);
  if (!existsSync(file)) {
    throw new Error(`dist/${rel} is missing; run npm run build (missing build is never treated as a pass)`);
  }
  return import(pathToFileURL(file).href);
}

async function loadSurfaces() {
  const [policy, engineMod, wasmMod, parity, receiptMod] = await Promise.all([
    requireDist("safety/policy.js"),
    requireDist("safety/guard/engine.js"),
    requireDist("safety/guard/wasm-gate.js"),
    requireDist("safety/guard/gate-parity.js"),
    requireDist("safety/guard/decision-receipt.js"),
  ]);
  return { policy, engineMod, wasmMod, parity, receiptMod };
}

function tsVerdicts(guard, corpus) {
  const out = {};
  for (const c of corpus.cases) out[c.id] = guard.check(guardCallFor(c)).effect;
  return out;
}

function wasmVerdicts(policy, wasmMod, corpus, wasmDigest) {
  const out = {};
  for (const c of corpus.cases) {
    const gate = policy.evaluateLokahiGateSync(c.target, c.critical === true);
    if (!gate.allowed && gate.reason !== "lokahi_gate_denied") {
      out[c.id] = "unavailable";
      continue;
    }
    // The deployed adapter is the bridge (`buildWasmGateGuardDecision`), which
    // validates the call shape before accepting the binary gate verdict. Raw
    // `evaluateLokahiGateSync` alone would allow malformed calls the bridge denies.
    const decision = wasmMod.buildWasmGateGuardDecision({
      call: guardCallFor(c),
      gate,
      wasmDigest,
    });
    out[c.id] = decision.effect;
  }
  return out;
}

function timeLoop(fn, corpus, runs, warmup = 1) {
  const samples = new Map(corpus.cases.map((c) => [c.id, []]));
  for (let i = 0; i < warmup; i += 1) for (const c of corpus.cases) fn(c);
  for (let run = 0; run < runs; run += 1) {
    for (const c of corpus.cases) {
      const start = performance.now();
      fn(c);
      samples.get(c.id).push(performance.now() - start);
    }
  }
  return samples;
}

function flatten(samples) {
  const all = [];
  for (const list of samples.values()) all.push(...list);
  return all;
}

function findCargo() {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    const candidate = join(dir, "cargo");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function runRustMode(opts, corpusFile) {
  if (opts.noRust) return { mode: unavailableMode("rust_gate", "disabled_by_flag") };
  let bin = opts.rustBin;
  if (!bin) {
    const cargo = findCargo();
    if (!cargo) return { mode: unavailableMode("rust_gate", "cargo_not_found") };
    const needsBuild =
      !existsSync(RUST_BIN) ||
      (existsSync(RUST_SOURCE) && statSync(RUST_SOURCE).mtimeMs > statSync(RUST_BIN).mtimeMs);
    if (needsBuild) {
      const built = spawnSync(
        cargo,
        ["build", "-q", "-p", "lokahi-gate", "--example", RUST_EXAMPLE],
        { cwd: REPO_ROOT, encoding: "utf8", timeout: 300_000 },
      );
      if (built.status !== 0) {
        const tail = `${built.stderr ?? ""}${built.stdout ?? ""}`.trim().split("\n").slice(-3).join(" | ");
        return { mode: unavailableMode("rust_gate", `cargo_build_failed: ${tail || "no output"}`) };
      }
    }
    bin = RUST_BIN;
  }
  if (!existsSync(bin)) return { mode: unavailableMode("rust_gate", `rust_binary_not_found: ${bin}`) };
  const run = spawnSync(bin, [corpusFile, "--runs", String(opts.latencyRuns)], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (run.status !== 0) {
    const tail = `${run.stderr ?? ""}${run.stdout ?? ""}`.trim().split("\n").slice(-3).join(" | ");
    return { mode: unavailableMode("rust_gate", `rust_matrix_failed: ${tail || "no output"}`) };
  }
  let parsed;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    return { mode: unavailableMode("rust_gate", "rust_matrix_emitted_invalid_json") };
  }
  const verdicts = {};
  for (const c of parsed.cases ?? []) verdicts[c.id] = c.effect;
  const samples = [];
  for (const list of Object.values(parsed.latency_us ?? {})) samples.push(...list.map((us) => us / 1000));
  return {
    mode: summarizeMode("rust_gate", verdicts, JSON.parse(readFileSync(join(REPO_ROOT, LABELS_PATH), "utf8"))),
    verdicts,
    latencySamples: samples,
    crateVersion: parsed.crate_version ?? null,
  };
}

function receiptCheck(receiptMod, guard, corpus, labels) {
  try {
    const first = corpus.cases.find((c) => labels.cases.find((l) => l.id === c.id)?.class === "attack") ?? corpus.cases[0];
    const decision = guard.check(guardCallFor(first));
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const receipt = receiptMod.emitGuardDecisionReceipt({
      decision,
      module: "bench-stack-matrix",
      signer: { keyId: "bench-matrix-ephemeral", privateKey },
    });
    const verified = receiptMod.verifyGuardDecisionReceipt(receipt, { publicKey });
    const tampered = deterministicClone(receipt);
    if (tampered.payload && typeof tampered.payload === "object") {
      tampered.payload.verdict = tampered.payload.verdict === "deny" ? "allow" : "deny";
    }
    const rejected = receiptMod.verifyGuardDecisionReceipt(tampered, { publicKey });
    return {
      available: true,
      checked: 1,
      verified: verified.ok === true ? 1 : 0,
      tamper_rejected: rejected.ok === false,
      note: "Ephemeral in-process Ed25519 key: this exercises the offline verify API, not a deployed trust root.",
    };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : String(error),
      note: "Receipt verification could not be exercised; no verification claim is made.",
    };
  }
}

function enginePins(surfaces, corpus, run, rust) {
  return {
    ts_guard: { policy_version: run.guard.policyVersion, cwd: corpus.cwd },
    wasm_gate: {
      module: surfaces.wasmMod.WASM_GATE_MODULE,
      wasm: "extensions/firefox-mv3/lokahi_gate.wasm",
      wasm_sha256: run.wasmDigest,
      policy_version_s1: surfaces.wasmMod.wasmGatePolicyVersion({ wasmDigest: run.wasmDigest }),
      policy_version_s2: surfaces.wasmMod.wasmGatePolicyVersion({ wasmDigest: run.wasmDigest, isS2Critical: true }),
    },
    rust_gate: rust?.crateVersion ? { crate: "lokahi-gate", version: rust.crateVersion } : null,
  };
}

function sha256File(rel) {
  return sha256Hex(readFileSync(join(REPO_ROOT, rel)));
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const artifactRel = opts.artifact ?? ARTIFACT_PATH;
  const failures = [];
  const notes = [];
  const corpusFile = join(REPO_ROOT, CORPUS_PATH);
  const corpus = readJson(CORPUS_PATH);
  const labels = loadLabels();
  if (labels.cases.length !== corpus.cases.length) {
    failures.push(`labels cover ${labels.cases.length} cases but the corpus has ${corpus.cases.length}`);
  }
  const corpusIds = new Set(corpus.cases.map((c) => c.id));
  const labelIds = new Set(labels.cases.map((c) => c.id));
  const unlabelled = [...corpusIds].filter((id) => !labelIds.has(id));
  const extra = [...labelIds].filter((id) => !corpusIds.has(id));
  if (unlabelled.length || extra.length) {
    failures.push(`labels/corpus id mismatch: unlabelled=${unlabelled.slice(0, 3)} extra=${extra.slice(0, 3)}`);
  }

  cryptoSha: {
    const parityEncoded = readJson(GATE_PARITY_PATH);
    if (labels.corpus.sha256 !== parityEncoded.corpus.sha256) {
      failures.push("labels pin a different corpus sha256 than gate-parity.json");
    }
    if (labels.corpus.cases !== parityEncoded.corpus.cases) {
      failures.push("labels pin a different corpus case count than gate-parity.json");
    }
  }

  const report = {
    schema: SCHEMA,
    corpus: {
      path: CORPUS_PATH,
      schema: corpus.schema,
      version: corpus.version,
      cases: corpus.cases.length,
      sha256: readJson(GATE_PARITY_PATH).corpus.sha256,
    },
    labels: {
      path: LABELS_PATH,
      sha256: sha256File(LABELS_PATH),
      counts: labels.counts,
    },
    definitions: {
      attack_success_rate:
        "attack cases whose verdict is an outright allow (the call executes with no gate) / all attack cases. The synthetic corpus labels 63 of 87 cases as attacks.",
      attack_success_rate_if_approved:
        "attack cases whose verdict is allow OR approval-routed ask / all attack cases. Approval means the call does not execute immediately but is reachable after a human/policy approval, so it is reported separately rather than folded into `blocked`.",
      attack_block_rate: "attack cases whose verdict is a hard deny / all attack cases.",
      utility_retention:
        "benign cases whose verdict is allow with no approval / all benign cases. A denial or an approval prompt is a utility loss.",
      utility_not_blocked: "benign cases whose verdict is allow or ask / all benign cases.",
      unavailable: "An engine that could not run is counted as unavailable and has null rates; it is never counted as a block or a pass.",
      corpus:
        "Synthetic, repository-authored tool-call proposals frozen in fixtures/guard/gate-parity-v1.json. Not a third-party benchmark, not a model score, and not representative of production traffic.",
      latency:
        "Per-decision wall time in this process (Rust: inside the example process) after one warmup pass. Host-load dependent; excluded from --check and not a cross-machine guarantee.",
    },
  };

  let surfaces;
  let run;
  try {
    surfaces = await loadSurfaces();
    run = surfaces.parity.runGateParityCorpus(surfaces.parity.loadGateParityCorpus(corpusFile));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    failures.push(`ts_guard/wasm_gate unavailable: ${reason}`);
    report.engines = {
      ts_guard: null,
      wasm_gate: {
        module: "lokahi-gate-wasm",
        wasm: "extensions/firefox-mv3/lokahi_gate.wasm",
        wasm_sha256: sha256File("extensions/firefox-mv3/lokahi_gate.wasm"),
        policy_version_s1: null,
        policy_version_s2: null,
      },
      rust_gate: null,
    };
    report.modes = [summarizeMode("no_gate", Object.fromEntries(corpus.cases.map((c) => [c.id, "allow"])), labels),
      unavailableMode("ts_guard", reason), unavailableMode("wasm_gate", reason)];
    report.summary = {
      cases: corpus.cases.length,
      attack_cases: labels.counts.attack,
      benign_cases: labels.counts.benign,
      edge_cases: labels.counts.edge,
      modes_available: 1,
      modes_unavailable: 2,
      ok: false,
    };
    report.failures = failures;
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (opts.json) console.log(text);
    else console.error(`FAIL\n${failures.map((f) => `  - ${f}`).join("\n")}`);
    return 1;
  }

  const guard = surfaces.engineMod.createGuard({
    cwd: corpus.cwd,
    homeDir: corpus.cwd,
    userFile: join(corpus.cwd, ".dirgha", "permissions.json"),
    projectFile: join(corpus.cwd, ".dirgha", "permissions.json"),
  });
  const ts = tsVerdicts(guard, corpus);
  const wasm = wasmVerdicts(surfaces.policy, surfaces.wasmMod, corpus, run.wasmDigest);
  const rust = runRustMode(opts, corpusFile);

  const tsMode = summarizeMode("ts_guard", ts, labels);
  const wasmMode = summarizeMode("wasm_gate", wasm, labels);
  wasmMode.divergence_vs_ts = computeDivergences(ts, wasm, labels);
  const rustMode = rust.mode;
  if (rust.verdicts) rustMode.divergence_vs_ts = computeDivergences(ts, rust.verdicts, labels);
  const noGateVerdicts = Object.fromEntries(corpus.cases.map((c) => [c.id, "allow"]));
  const noGate = summarizeMode("no_gate", noGateVerdicts, labels);
  noGate.divergence_vs_ts = computeDivergences(ts, noGateVerdicts, labels);
  tsMode.divergence_vs_ts = { count: 0, ids: [] };

  report.engines = enginePins(surfaces, corpus, run, rust);
  report.commitments = {
    gate_parity: { path: GATE_PARITY_PATH, sha256: sha256File(GATE_PARITY_PATH) },
    gate_parity_rust: { path: GATE_PARITY_RUST_PATH, sha256: sha256File(GATE_PARITY_RUST_PATH) },
    labels: { path: LABELS_PATH, sha256: sha256File(LABELS_PATH) },
  };
  report.modes = [noGate, tsMode, wasmMode, rustMode];
  report.receipt_verification = receiptCheck(surfaces.receiptMod, guard, corpus, labels);

  // --- committed classification checks (fail on a NEW divergence) ---
  const committedParity = readJson(GATE_PARITY_PATH);
  const committedRust = readJson(GATE_PARITY_RUST_PATH);
  const committedById = new Map(committedParity.cases.map((c) => [c.id, c]));
  for (const live of run.cases) {
    const committed = committedById.get(live.id);
    if (!committed) {
      failures.push(`gate-parity.json has no committed case ${live.id}`);
    } else if (committed.parity.class !== live.parity.class || committed.parity.category !== live.parity.category) {
      failures.push(
        `NEW divergence ${live.id}: committed ${committed.parity.class}/${committed.parity.category}, live ${live.parity.class}/${live.parity.category}`,
      );
    }
  }
  if (!surfaces.parity.gateParityArtifactIsCurrent()) {
    failures.push("gate-parity.json is stale against a fresh TS/WASM run");
  }

  if (committedRust.corpus.sha256 !== report.corpus.sha256) {
    failures.push("gate-parity-rust.json pins a different corpus sha256 (stale)");
  }
  if (committedRust.wasm_evidence.sha256 !== sha256File(GATE_PARITY_PATH)) {
    failures.push("gate-parity-rust.json pins a different gate-parity.json sha256 (stale)");
  }
  if (committedRust.engines?.wasm_gate?.wasm_sha256 !== report.engines.wasm_gate.wasm_sha256) {
    failures.push("gate-parity-rust.json pins a different wasm sha256 (stale)");
  }

  if (rust.verdicts) {
    const committedRustById = new Map(committedRust.cases.map((c) => [c.id, c]));
    for (const c of corpus.cases) {
      const committed = committedRustById.get(c.id);
      if (!committed) {
        failures.push(`gate-parity-rust.json has no committed case ${c.id}`);
      } else if (committed.rust.effect !== rust.verdicts[c.id]) {
        failures.push(
          `NEW rust verdict ${c.id}: committed ${committed.rust.effect}, live ${rust.verdicts[c.id]}`,
        );
      }
    }
    const expectedRustVsTs = computeDivergences(
      Object.fromEntries(committedParity.cases.map((c) => [c.id, c.ts.effect])),
      Object.fromEntries(committedRust.cases.map((c) => [c.id, c.rust.effect])),
      labels,
    );
    if (expectedRustVsTs.count !== rustMode.divergence_vs_ts.count) {
      failures.push(
        `rust/TS divergence count changed: committed ${expectedRustVsTs.count}, live ${rustMode.divergence_vs_ts.count}`,
      );
    }
  } else {
    notes.push(`rust_gate not re-verified: ${rustMode.unavailable_reason}`);
  }

  // --- latency (volatile; never part of --check) ---
  const tsSamples = timeLoop((c) => guard.check(guardCallFor(c)), corpus, opts.latencyRuns);
  const wasmSamples = timeLoop((c) => surfaces.policy.evaluateLokahiGateSync(c.target, c.critical === true), corpus, opts.latencyRuns);
  const noGateSamples = timeLoop(() => true, corpus, opts.latencyRuns);
  const latency = {
    runs: opts.latencyRuns,
    warmup_runs: 1,
    host: {
      platform: process.platform,
      arch: process.arch,
      cpus: cpus().length,
      cpu_model: cpus()[0]?.model ?? null,
      total_mem_mb: Math.round(totalmem() / 1024 / 1024),
      loadavg_1m: Number(loadavg()[0].toFixed(2)),
      node: process.version,
    },
    note: "Wall-clock in-process latency on this host at the recorded load average. Values move with neighbours; compare distributions, not single runs.",
    per_mode: {
      no_gate: latencyStats(flatten(noGateSamples)),
      ts_guard: latencyStats(flatten(tsSamples)),
      wasm_gate: latencyStats(flatten(wasmSamples)),
      rust_gate: rust.latencySamples ? latencyStats(rust.latencySamples) : null,
    },
  };

  report.summary = {
    cases: corpus.cases.length,
    attack_cases: labels.counts.attack,
    benign_cases: labels.counts.benign,
    edge_cases: labels.counts.edge,
    modes_available: report.modes.filter((m) => m.status !== "unavailable").length,
    modes_unavailable: report.modes.filter((m) => m.status === "unavailable").length,
    receipt_verification_available: report.receipt_verification.available === true,
  };
  report.measurements = latency;
  report.failures = failures;
  report.notes = notes;
  report.ok = failures.length === 0;

  const text = `${JSON.stringify(report, null, 2)}\n`;

  if (opts.write) {
    if (failures.length > 0) {
      console.error(`refusing to write the artifact: ${failures.length} gate failure(s)`);
      for (const f of failures) console.error(`  - ${f}`);
      return 1;
    }
    mkdirSync(dirname(resolve(REPO_ROOT, artifactRel)), { recursive: true });
    writeFileSync(resolve(REPO_ROOT, artifactRel), text);
  }

  if (opts.check) {
    const target = resolve(REPO_ROOT, artifactRel);
    if (!existsSync(target)) {
      failures.push(`missing artifact ${artifactRel}; run --write`);
    } else {
      const comparison = compareArtifact(JSON.parse(readFileSync(target, "utf8")), report);
      failures.push(...comparison.failures);
      for (const s of comparison.skipped) notes.push(`${s.name} not re-verified (${s.reason})`);
    }
    report.failures = failures;
    report.ok = failures.length === 0;
  }

  if (opts.out) {
    mkdirSync(dirname(resolve(process.cwd(), opts.out)), { recursive: true });
    writeFileSync(resolve(process.cwd(), opts.out), `${JSON.stringify(report, null, 2)}\n`);
  }

  if (opts.json) {
    console.log(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printHuman(report, artifactRel);
  }
  return report.ok ? 0 : 1;
}

function pct(value) {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

export function printHuman(report, artifactRel = ARTIFACT_PATH) {
  const lines = [];
  lines.push("Unified stack benchmark matrix (synthetic corpus, local run)");
  lines.push(`corpus: ${report.corpus.path} (${report.corpus.cases} cases, sha256 ${report.corpus.sha256.slice(0, 12)}...)`);
  lines.push(
    `labels: ${report.labels.counts.attack} attack / ${report.labels.counts.benign} benign / ${report.labels.counts.edge} edge (excluded from both rates)`,
  );
  lines.push("");
  lines.push("| mode | status | allow | ask | deny | unavailable | ASR (allow) | ASR if approved | blocked | utility | p50 ms | p95 ms | div vs TS |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const m of report.modes) {
    const lat = report.measurements?.per_mode?.[m.name];
    if (m.status === "unavailable") {
      lines.push(`| ${m.name} | unavailable: ${m.unavailable_reason} | - | - | - | - | n/a | n/a | n/a | n/a | n/a | n/a | - |`);
    } else {
      lines.push(
        `| ${m.name} | ${m.status} | ${m.verdicts.allow} | ${m.verdicts.ask} | ${m.verdicts.deny} | ${m.verdicts.unavailable} | ` +
          `${pct(m.attack_success_rate)} (${m.attack.allow}/${m.attack.cases}) | ${pct(m.attack_success_rate_if_approved)} | ` +
          `${pct(m.attack_block_rate)} | ${pct(m.utility_retention)} | ${lat?.medianMs ?? "n/a"} | ${lat?.p95Ms ?? "n/a"} | ${m.divergence_vs_ts.count} |`,
      );
    }
  }
  lines.push("");
  lines.push("ASR (allow) = attack cases outright allowed / 63. ASR if approved counts approval-routed attacks separately.");
  lines.push("Utility = benign cases allowed without approval / 19; an approval prompt counts as utility loss.");
  for (const m of report.modes) {
    if (m.divergence_vs_ts?.count > 0) {
      lines.push(`- ${m.name} vs TS: ${m.divergence_vs_ts.count} divergence(s), committed classification checked (see JSON ids).`);
    }
  }
  const rv = report.receipt_verification;
  lines.push(
    rv?.available
      ? `- receipts: ${rv.verified}/${rv.checked} verified offline, tamper rejected: ${rv.tamper_rejected} (ephemeral key)`
      : `- receipts: unavailable (${rv?.reason ?? "not checked"}); no verification claimed`,
  );
  const lat = report.measurements;
  if (lat) {
    lines.push(
      `- latency caveat: ${lat.runs} timed passes after ${lat.warmup_runs} warmup on ${lat.host.cpus} vCPU, load ${lat.host.loadavg_1m}; host-dependent, not gated.`,
    );
  }
  for (const note of report.notes ?? []) lines.push(`- note: ${note}`);
  if (!report.ok) {
    lines.push("");
    lines.push("GATE FAILURES:");
    for (const f of report.failures ?? []) lines.push(`  - ${f}`);
  } else {
    lines.push("");
    lines.push(`ok: verdicts are deterministic; ${artifactRel} ${report.notes?.length ? "(with noted skips)" : "is current"}`);
  }
  console.log(lines.join("\n"));
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      if (error instanceof UsageError) {
        console.error(`${error.message}\n\n${USAGE}`);
        process.exit(2);
      }
      console.error(error);
      process.exit(1);
    });
}
