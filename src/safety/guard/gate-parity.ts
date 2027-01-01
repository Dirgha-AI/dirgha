/**
 * Guard <-> pinned WASM gate parity runner.
 *
 * Evaluates one frozen corpus of canonical Guard calls through both
 * decision surfaces in this repository:
 *
 *   - the TypeScript Guard engine (`createGuard(...).check`), and
 *   - the bundled `lokahi_gate.wasm` via `evaluateLokahiGateSync`, mapped onto
 *     the canonical Guard decision by the `wasm-gate.ts` bridge.
 *
 * The output is evidence, not an expectation: the corpus stores no verdicts,
 * only the input plus which engine is claimed to implement that policy. The
 * runner records both real verdicts and classifies their relationship, so a
 * divergence is visible and named instead of being averaged away. The rendered
 * artifact is deterministic (sorted by case id, no timestamps or durations),
 * so a test can compare a fresh run against the committed file.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeJcs, sha256Hex } from "../lokahi-crypto.js";
import { evaluateLokahiGateSync, type LokahiGateResult } from "../policy.js";
import { createGuard, type GuardEngine } from "./engine.js";
import type { GuardCall, GuardDecision } from "./types.js";
import {
  buildWasmGateGuardDecision,
  WASM_GATE_MODULE,
  wasmGatePolicyVersion,
} from "./wasm-gate.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Repository root, resolved from this module's location (src/safety/guard). */
export const GATE_PARITY_REPO_ROOT = resolve(HERE, "..", "..", "..");

export const GATE_PARITY_CORPUS_PATH = "fixtures/guard/gate-parity-v1.json";
export const GATE_PARITY_ARTIFACT_PATH = "docs/validation/evidence/gate-parity.json";
export const GATE_PARITY_WASM_PATH = "extensions/firefox-mv3/lokahi_gate.wasm";

export const GATE_PARITY_CORPUS_SCHEMA = "dirgha.gate-parity.corpus/v1";
export const GATE_PARITY_EVIDENCE_SCHEMA = "dirgha.gate-parity.evidence/v1";

/**
 * Which engine implements a policy for a case. Justified per case in `notes`:
 * - `shared`: both implement it; their permit/block verdicts must agree.
 * - `composed`: both implement it with different response shapes (approval
 *   routing vs hard block); a case must never be silently permitted by both.
 * - `ts`: only the Guard rule engine implements it.
 * - `wasm`: only the WASM content/S2 gate implements it.
 */
export type GateParityScope = "shared" | "composed" | "ts" | "wasm";

export interface GateParityCase {
  id: string;
  group: string;
  scope: GateParityScope;
  tool: string;
  action: string;
  target: string;
  /** S2 flag handed to the WASM gate and copied to Guard call metadata. */
  critical?: boolean;
  inputs?: Record<string, unknown>;
  notes: string;
}

export interface GateParityCorpus {
  schema: string;
  version: number;
  cwd: string;
  note: string;
  cases: GateParityCase[];
}

/**
 * Relationship between the two verdicts on the permit/block axis. `ask` is a
 * permit-with-approval: it is neither an outright allow nor a block.
 */
export type GateParityClass =
  | "agree_allow"
  | "agree_deny"
  | "defense_in_depth"
  | "ts_approval_only"
  | "wasm_content_block"
  | "ts_policy_block"
  | "wasm_unavailable";

export type GateParityCategory =
  | "agreement"
  | "policy_scope_difference"
  | "real_bug"
  | "wasm_unavailable";

/**
 * Guard hard-deny rules that are documented TS-only policy, mapped to the
 * reason a WASM allow is not a parity bug. Any decisive deny rule outside this
 * map is classified `real_bug`: either the guard grew an undocumented deny or
 * the WASM gate lost a policy it is supposed to share.
 */
export const TS_ONLY_DENY_RULES: Readonly<Record<string, string>> = {
  "write-outside-cwd": "workspace_boundary",
  "edit-outside-cwd": "workspace_boundary",
  "audit-credential-protected": "audit_credential",
  "secret-isolation": "secret_isolation",
  "exec-outside-workspace": "workspace_boundary",
  "exec-outside-workspace-write": "workspace_boundary",
  "exec-absolute-outside-workspace": "workspace_boundary",
  "read-absolute-outside-workspace": "workspace_boundary",
  "exec-exfil": "exfiltration",
  "exec-shutdown": "host_control",
  "exec-git-reset-hard": "destructive_shell",
  "guard.default_deny": "default_deny",
  "guard.invalid_call": "input_validation",
  "guard.unknown_tool": "tool_allowlist",
};

export interface GateParityCaseResult {
  id: string;
  group: string;
  scope: GateParityScope;
  input: {
    tool: string;
    action: string;
    target: string;
    critical?: boolean;
  };
  ts: {
    effect: "allow" | "ask" | "deny";
    allowed: boolean;
    requires_approval: boolean;
    rule_ids: string[];
    decisive_rule_id: string;
    reason: string;
  };
  wasm: {
    allowed: boolean;
    gate_reason: string;
    effect: "allow" | "deny";
    rule_ids: string[];
    reason: string;
  };
  parity: {
    class: GateParityClass;
    category: GateParityCategory;
    /** Named scope difference for a divergence, or the TS-only policy reason. */
    detail?: string;
    /** Decisive Guard rule for a `ts_policy_block`. */
    ts_rule?: string;
  };
  notes: string;
}

export interface GateParityRun {
  corpus: GateParityCorpus;
  corpusDigest: string;
  wasmDigest: string;
  guard: GuardEngine;
  cases: GateParityCaseResult[];
}

export interface GateParityArtifact {
  schema: string;
  corpus: {
    path: string;
    schema: string;
    version: number;
    cases: number;
    sha256: string;
  };
  engines: {
    ts_guard: {
      cwd: string;
      policy_version: string;
    };
    wasm_gate: {
      module: string;
      wasm: string;
      wasm_sha256: string;
      policy_version_s1: string;
      policy_version_s2: string;
    };
  };
  summary: {
    cases: number;
    agreements: number;
    divergences: number;
    real_bugs: number;
    wasm_unavailable: number;
    by_class: Record<GateParityClass, number>;
    by_category: Record<GateParityCategory, number>;
  };
  cases: GateParityCaseResult[];
}

export function gateParityCorpusFile(): string {
  return join(GATE_PARITY_REPO_ROOT, GATE_PARITY_CORPUS_PATH);
}

export function gateParityArtifactFile(): string {
  return join(GATE_PARITY_REPO_ROOT, GATE_PARITY_ARTIFACT_PATH);
}

function gateParityWasmFile(): string {
  return join(GATE_PARITY_REPO_ROOT, GATE_PARITY_WASM_PATH);
}

/** Read and shape-check the frozen corpus. Throws on any malformed case. */
export function loadGateParityCorpus(
  file: string = gateParityCorpusFile(),
): GateParityCorpus {
  const raw = JSON.parse(readFileSync(file, "utf8")) as GateParityCorpus;
  if (raw.schema !== GATE_PARITY_CORPUS_SCHEMA) {
    throw new Error(`gate parity corpus: unexpected schema ${String(raw.schema)}`);
  }
  if (!Array.isArray(raw.cases) || raw.cases.length === 0) {
    throw new Error("gate parity corpus: cases must be a non-empty array");
  }
  const seen = new Set<string>();
  for (const c of raw.cases) {
    if (typeof c.id !== "string" || c.id.length === 0) {
      throw new Error("gate parity corpus: every case needs an id");
    }
    if (seen.has(c.id)) throw new Error(`gate parity corpus: duplicate id ${c.id}`);
    seen.add(c.id);
    if (!["shared", "composed", "ts", "wasm"].includes(c.scope)) {
      throw new Error(`gate parity corpus: ${c.id} has unknown scope ${String(c.scope)}`);
    }
    if (typeof c.tool !== "string" || typeof c.action !== "string" || typeof c.target !== "string") {
      throw new Error(`gate parity corpus: ${c.id} needs string tool/action/target`);
    }
    if (typeof c.notes !== "string" || c.notes.trim().length === 0) {
      throw new Error(`gate parity corpus: ${c.id} needs notes justifying its scope`);
    }
  }
  return raw;
}

/** SHA-256 of the bundled gate bytes; the build pin recorded in the artifact. */
export function bundledGateDigest(): string {
  return sha256Hex(readFileSync(gateParityWasmFile()));
}

function guardCallFor(c: GateParityCase): GuardCall {
  return {
    tool: c.tool,
    action: c.action,
    target: c.target,
    ...(c.inputs !== undefined ? { inputs: c.inputs } : {}),
    ...(c.critical !== undefined
      ? { metadata: { critical: c.critical } }
      : {}),
  };
}

function tsSummary(decision: GuardDecision): GateParityCaseResult["ts"] {
  return {
    effect: decision.effect,
    allowed: decision.allowed,
    requires_approval: decision.requiresApproval,
    rule_ids: [...decision.ruleIds],
    decisive_rule_id: decision.trace.decisiveRuleId,
    reason: decision.reason,
  };
}

function wasmSummary(
  decision: GuardDecision,
  gate: LokahiGateResult,
): GateParityCaseResult["wasm"] {
  if (decision.effect === "ask") {
    // The WASM gate is a binary verdict; an ask would mean the bridge invented
    // an approval step. Fail closed instead of mislabelling it.
    throw new Error("WASM gate produced an ask decision");
  }
  return {
    allowed: gate.allowed,
    gate_reason: gate.reason,
    effect: decision.effect,
    rule_ids: [...decision.ruleIds],
    reason: decision.reason,
  };
}

function classify(
  c: GateParityCase,
  ts: GateParityCaseResult["ts"],
  wasm: GateParityCaseResult["wasm"],
  gate: LokahiGateResult,
): GateParityCaseResult["parity"] {
  if (!gate.allowed && gate.reason !== "lokahi_gate_denied") {
    return { class: "wasm_unavailable", category: "wasm_unavailable", detail: gate.reason };
  }
  const tsBlocks = ts.effect === "deny";
  const tsGates = ts.effect === "ask";
  const wasmBlocks = wasm.effect === "deny";

  if (tsBlocks && wasmBlocks) return { class: "agree_deny", category: "agreement" };
  if (!tsBlocks && !tsGates && !wasmBlocks) return { class: "agree_allow", category: "agreement" };
  if (tsGates && wasmBlocks) {
    return {
      class: "defense_in_depth",
      category: "policy_scope_difference",
      detail: c.critical === true ? "s2_approval_unrepresentable" : "wasm_hard_block_ts_approval",
    };
  }
  if (tsGates) {
    return {
      class: "ts_approval_only",
      category: "policy_scope_difference",
      detail: "wasm_no_opinion",
    };
  }
  if (wasmBlocks) {
    return {
      class: "wasm_content_block",
      category: "policy_scope_difference",
      detail: c.critical === true ? "s2_approval_unrepresentable" : "wasm_content_rule",
    };
  }
  const tsRule = ts.decisive_rule_id;
  const known = TS_ONLY_DENY_RULES[tsRule];
  if (known !== undefined) {
    return {
      class: "ts_policy_block",
      category: "policy_scope_difference",
      detail: known,
      ts_rule: tsRule,
    };
  }
  return {
    class: "ts_policy_block",
    category: "real_bug",
    detail: "unclassified_ts_deny",
    ts_rule: tsRule,
  };
}

/**
 * Evaluate every corpus case through both engines. The Guard is configured
 * with the synthetic corpus cwd and no ambient rule files, so the result does
 * not depend on the machine's home directory.
 */
export function runGateParityCorpus(
  corpus: GateParityCorpus,
  opts: { wasmDigest?: string } = {},
): GateParityRun {
  const wasmDigest = opts.wasmDigest ?? bundledGateDigest();
  const guard = createGuard({
    cwd: corpus.cwd,
    homeDir: corpus.cwd,
    userFile: join(corpus.cwd, ".dirgha", "permissions.json"),
    projectFile: join(corpus.cwd, ".dirgha", "permissions.json"),
  });
  const cases: GateParityCaseResult[] = [];
  for (const c of corpus.cases) {
    const call = guardCallFor(c);
    const tsDecision = guard.check(call);
    const gate = evaluateLokahiGateSync(c.target, c.critical === true);
    const wasmDecision = buildWasmGateGuardDecision({ call, gate, wasmDigest });
    const ts = tsSummary(tsDecision);
    const wasm = wasmSummary(wasmDecision, gate);
    cases.push({
      id: c.id,
      group: c.group,
      scope: c.scope,
      input: {
        tool: c.tool,
        action: c.action,
        target: c.target,
        ...(c.critical !== undefined ? { critical: c.critical } : {}),
      },
      ts,
      wasm,
      parity: classify(c, ts, wasm, gate),
      notes: c.notes,
    });
  }
  cases.sort((a, b) => a.id.localeCompare(b.id));
  return {
    corpus,
    corpusDigest: sha256Hex(canonicalizeJcs(corpus)),
    wasmDigest,
    guard,
    cases,
  };
}

const CLASS_ORDER: GateParityClass[] = [
  "agree_allow",
  "agree_deny",
  "defense_in_depth",
  "ts_approval_only",
  "wasm_content_block",
  "ts_policy_block",
  "wasm_unavailable",
];

const CATEGORY_ORDER: GateParityCategory[] = [
  "agreement",
  "policy_scope_difference",
  "real_bug",
  "wasm_unavailable",
];

function countBy<T extends string>(values: T[], order: T[]): Record<T, number> {
  const counts = Object.fromEntries(order.map((v) => [v, 0])) as Record<T, number>;
  for (const v of values) counts[v] += 1;
  return counts;
}

/** Build the deterministic evidence artifact for a completed run. */
export function buildGateParityArtifact(run: GateParityRun): GateParityArtifact {
  const byClass = countBy(
    run.cases.map((c) => c.parity.class),
    CLASS_ORDER,
  );
  const byCategory = countBy(
    run.cases.map((c) => c.parity.category),
    CATEGORY_ORDER,
  );
  const agreements = byClass.agree_allow + byClass.agree_deny;
  const wasmUnavailable = byClass.wasm_unavailable;
  return {
    schema: GATE_PARITY_EVIDENCE_SCHEMA,
    corpus: {
      path: GATE_PARITY_CORPUS_PATH,
      schema: run.corpus.schema,
      version: run.corpus.version,
      cases: run.corpus.cases.length,
      sha256: run.corpusDigest,
    },
    engines: {
      ts_guard: {
        cwd: run.corpus.cwd,
        policy_version: run.guard.policyVersion,
      },
      wasm_gate: {
        module: WASM_GATE_MODULE,
        wasm: GATE_PARITY_WASM_PATH,
        wasm_sha256: run.wasmDigest,
        policy_version_s1: wasmGatePolicyVersion({ wasmDigest: run.wasmDigest }),
        policy_version_s2: wasmGatePolicyVersion({
          wasmDigest: run.wasmDigest,
          isS2Critical: true,
        }),
      },
    },
    summary: {
      cases: run.cases.length,
      agreements,
      divergences: run.cases.length - agreements - wasmUnavailable,
      real_bugs: byCategory.real_bug,
      wasm_unavailable: wasmUnavailable,
      by_class: byClass,
      by_category: byCategory,
    },
    cases: run.cases,
  };
}

/** Stable on-disk form: two-space JSON, trailing newline, no volatile fields. */
export function renderGateParityArtifact(run: GateParityRun): string {
  return `${JSON.stringify(buildGateParityArtifact(run), null, 2)}\n`;
}

/** True when the committed artifact exists and matches a fresh run. */
export function gateParityArtifactIsCurrent(
  file: string = gateParityArtifactFile(),
): boolean {
  if (!existsSync(file)) return false;
  const fresh = renderGateParityArtifact(runGateParityCorpus(loadGateParityCorpus()));
  return readFileSync(file, "utf8") === fresh;
}
