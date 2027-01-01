/**
 * Deterministic auto-review classifier (G-16 / G-22 first slice).
 *
 * Classifies a proposed tool action, path or diff against the merged Guard
 * policy and returns a deterministic verdict with an explicit rationale.
 * Default mode is `observe`: the verdict is reported but never enforced by
 * this module. The classifier fails closed — malformed input, an unknown
 * tool or an evaluation error always produces `deny`, never `allow`, and a
 * model advisory can only escalate a deterministic verdict, never lower it.
 *
 * Also carries the finding triage vocabulary (open / acknowledged /
 * dismissed / resolved) and an attributed SARIF 2.1.0 or JSON findings
 * importer. Imported bytes are schema- and size-checked; the source digest
 * is recorded so a triage transition can never mutate the review source.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { classifyToolNameAction } from "./tool-classification.js";
import { createGuard, isGuardAction, type GuardEngine } from "./guard/engine.js";
import type { GuardAction, GuardDecision } from "./guard/types.js";
import { sha256Hex } from "./lokahi-crypto.js";

export const CLASSIFIER_RESULT_SCHEMA = "dirgha.classifier.result.v1" as const;
export const CLASSIFIER_FINDINGS_SCHEMA = "dirgha.classifier.findings.v1" as const;

export type ClassifierMode = "observe" | "enforce";
export type ClassifierVerdict = "allow" | "ask" | "deny";

const VERDICT_RANK: Record<ClassifierVerdict, number> = {
  allow: 1,
  ask: 2,
  deny: 3,
};

export interface ClassifierDiffFile {
  path: string;
  addedLines?: string[];
  removedLines?: string[];
}

export interface ClassifyActionInput {
  tool: string;
  action?: GuardAction;
  target: string;
  inputs?: Record<string, unknown>;
  actor?: string;
  diff?: ClassifierDiffFile[];
  mode?: ClassifierMode;
}

export interface ClassificationResult {
  schema: typeof CLASSIFIER_RESULT_SCHEMA;
  mode: ClassifierMode;
  /** True when the classifier is advisory only (observe mode). */
  observe: boolean;
  verdict: ClassifierVerdict;
  effect: ClassifierVerdict;
  allowed: boolean;
  requiresApproval: boolean;
  rationale: string;
  ruleIds: string[];
  policyVersion: string;
  traceId?: string;
  failClosed: boolean;
  errors: string[];
}

export interface ModelAdvisory {
  verdict?: "allow" | "ask" | "deny" | "unknown" | "error";
  rationale?: string;
}

export const CLASSIFIER_MAX_IMPORT_BYTES = 2 * 1024 * 1024;
export const CLASSIFIER_MAX_FINDINGS = 2000;

export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type FindingTriageState = "open" | "acknowledged" | "dismissed" | "resolved";

export interface FindingTransition {
  at: string;
  actor: string;
  reason: string;
  from: FindingTriageState;
  to: FindingTriageState;
}

export interface ClassifiedFinding {
  id: string;
  fingerprint: string;
  source: string;
  sourceDigest: string;
  ruleId: string;
  severity: FindingSeverity;
  message: string;
  path?: string;
  line?: number;
  state: FindingTriageState;
  history: FindingTransition[];
}

export interface ImportRejection {
  index: number;
  reason: string;
}

export interface FindingsImportResult {
  schema: typeof CLASSIFIER_FINDINGS_SCHEMA;
  source: string;
  sourceDigest: string;
  format: "sarif" | "json";
  imported: number;
  rejected: ImportRejection[];
  findings: ClassifiedFinding[];
}

export class FindingTriageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FindingTriageError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function maxVerdict(a: ClassifierVerdict, b: ClassifierVerdict): ClassifierVerdict {
  return VERDICT_RANK[b] > VERDICT_RANK[a] ? b : a;
}

function normalizeMode(mode: ClassifierMode | undefined): ClassifierMode {
  return mode === "enforce" ? "enforce" : "observe";
}

function normalizeSeverity(value: unknown): FindingSeverity {
  if (typeof value !== "string") return "medium";
  const v = value.trim().toLowerCase();
  if (v === "critical" || v === "error") return "critical";
  if (v === "high") return "high";
  if (v === "medium" || v === "warning" || v === "warn") return "medium";
  if (v === "low" || v === "note") return "low";
  if (v === "info") return "info";
  return "medium";
}

function clampText(value: string, max = 2000): string {
  return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

function failClosedResult(
  mode: ClassifierMode,
  rationale: string,
  errors: string[],
  policyVersion = "unavailable",
): ClassificationResult {
  return {
    schema: CLASSIFIER_RESULT_SCHEMA,
    mode,
    observe: mode === "observe",
    verdict: "deny",
    effect: "deny",
    allowed: false,
    requiresApproval: false,
    rationale,
    ruleIds: ["classifier.fail_closed"],
    policyVersion,
    failClosed: true,
    errors,
  };
}

/**
 * Classify one action (plus any changed files) against the Guard policy.
 *
 * Deterministic: the same input and policy snapshot produce the same verdict
 * and rationale. Errors and malformed input fail closed to `deny`.
 */
export function classifyAction(
  engine: GuardEngine,
  input: ClassifyActionInput,
): ClassificationResult {
  const mode = normalizeMode(input.mode);
  const errors: string[] = [];

  if (!isPlainObject(input) || typeof input.tool !== "string" || input.tool.trim() === "") {
    return failClosedResult(mode, "classifier-fail-closed: missing or invalid tool name", [
      "invalid_tool",
    ]);
  }
  if (typeof input.target !== "string") {
    return failClosedResult(mode, "classifier-fail-closed: missing or invalid target", [
      "invalid_target",
    ]);
  }
  let action: GuardAction;
  if (input.action === undefined) {
    const derived = classifyToolNameAction(input.tool);
    action = isGuardAction(derived) ? derived : "exec";
  } else if (isGuardAction(input.action)) {
    action = input.action;
  } else {
    return failClosedResult(mode, `classifier-fail-closed: invalid action ${String(input.action)}`, [
      "invalid_action",
    ]);
  }

  const targets: Array<{ target: string; action: GuardAction }> = [
    { target: input.target, action },
  ];
  if (Array.isArray(input.diff)) {
    for (const file of input.diff) {
      if (!isPlainObject(file) || typeof file.path !== "string" || file.path.trim() === "") {
        return failClosedResult(mode, "classifier-fail-closed: malformed diff entry", [
          "invalid_diff",
        ]);
      }
      targets.push({ target: file.path, action: "write" });
    }
  }

  let verdict: ClassifierVerdict = "allow";
  let requiresApproval = false;
  let rationale = "";
  const ruleIds = new Set<string>();
  let policyVersion = "unavailable";
  let traceId: string | undefined;
  let failClosed = false;

  for (const item of targets) {
    let decision: GuardDecision;
    try {
      decision = engine.check({
        tool: input.tool,
        action: item.action,
        target: item.target,
        ...(input.inputs !== undefined ? { inputs: input.inputs } : {}),
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failClosedResult(
        mode,
        `classifier-fail-closed: policy evaluation error: ${clampText(message, 200)}`,
        [`engine_error:${item.target}`],
        policyVersion,
      );
    }
    if (decision.effect !== "allow" && decision.effect !== "ask" && decision.effect !== "deny") {
      return failClosedResult(mode, "classifier-fail-closed: unknown policy effect", [
        "unknown_effect",
      ]);
    }
    policyVersion = decision.policyVersion;
    traceId ??= decision.trace.traceId;
    verdict = maxVerdict(verdict, decision.effect);
    requiresApproval ||= decision.requiresApproval;
    for (const id of decision.ruleIds) ruleIds.add(id);
    if (rationale === "") {
      rationale = `${item.target}: ${decision.reason}`;
    } else if (decision.effect !== "allow") {
      rationale += `; ${item.target}: ${decision.reason}`;
    }
    if (decision.ruleIds.some((id) => id.startsWith("guard.") || id === "invalid_permission_rule")) {
      failClosed = true;
    }
  }

  const allowed = verdict === "allow" && !failClosed;
  return {
    schema: CLASSIFIER_RESULT_SCHEMA,
    mode,
    observe: mode === "observe",
    verdict,
    effect: verdict,
    allowed,
    requiresApproval: verdict === "ask" && !failClosed && requiresApproval,
    rationale: rationale === "" ? "no matching policy rule" : rationale,
    ruleIds: [...ruleIds],
    policyVersion,
    ...(traceId ? { traceId } : {}),
    failClosed,
    errors,
  };
}

/**
 * Fold a model advisory into a deterministic verdict.
 *
 * The model may escalate (allow -> ask/deny, ask -> deny) but can never lower
 * a verdict. `unknown` and `error` are treated as `deny`: a model that could
 * not answer cannot approve anything.
 */
export function combineWithModelAdvisory(
  deterministic: ClassificationResult,
  advisory: ModelAdvisory | undefined,
): ClassificationResult {
  if (!advisory || advisory.verdict === undefined) return deterministic;
  const raw = advisory.verdict;
  if (raw === "unknown" || raw === "error") {
    return {
      ...deterministic,
      verdict: "deny",
      effect: "deny",
      allowed: false,
      requiresApproval: false,
      failClosed: true,
      rationale: `${deterministic.rationale}; model-advisory:${raw} fails closed`,
      ruleIds: [...new Set([...deterministic.ruleIds, "classifier.model_unavailable"])],
    };
  }
  if (raw !== "allow" && raw !== "ask" && raw !== "deny") return deterministic;
  const verdict = maxVerdict(deterministic.verdict, raw);
  if (verdict === deterministic.verdict) return deterministic;
  return {
    ...deterministic,
    verdict,
    effect: verdict,
    allowed: verdict === "allow" && !deterministic.failClosed,
    requiresApproval: verdict === "ask" && !deterministic.failClosed,
    rationale: `${deterministic.rationale}; model-advisory escalated to ${verdict}`,
    ruleIds: [...new Set([...deterministic.ruleIds, "classifier.model_advisory"])],
  };
}

/** Convenience: classify with a freshly loaded Guard for `cwd`. */
export function classifyInWorkspace(
  cwd: string,
  input: ClassifyActionInput,
): ClassificationResult {
  return classifyAction(createGuard({ cwd }), input);
}

// ---------------------------------------------------------------------------
// Findings import + triage
// ---------------------------------------------------------------------------

function findingId(source: string, ruleId: string, path: string, line: number, message: string): string {
  return sha256Hex(`${source}\u0000${ruleId}\u0000${path}\u0000${line}\u0000${message}`);
}

function buildFinding(params: {
  source: string;
  sourceDigest: string;
  ruleId: string;
  severity: FindingSeverity;
  message: string;
  path?: string;
  line?: number;
}): ClassifiedFinding {
  const fingerprint = findingId(
    params.source,
    params.ruleId,
    params.path ?? "",
    params.line ?? 0,
    params.message,
  );
  return {
    id: `fnd_${fingerprint.slice(0, 16)}`,
    fingerprint,
    source: params.source,
    sourceDigest: params.sourceDigest,
    ruleId: params.ruleId,
    severity: params.severity,
    message: params.message,
    ...(params.path !== undefined ? { path: params.path } : {}),
    ...(params.line !== undefined ? { line: params.line } : {}),
    state: "open",
    history: [],
  };
}

function parseSarif(
  parsed: Record<string, unknown>,
  source: string,
  sourceDigest: string,
  maxFindings: number,
): { findings: ClassifiedFinding[]; rejected: ImportRejection[] } {
  const findings: ClassifiedFinding[] = [];
  const rejected: ImportRejection[] = [];
  const runs = Array.isArray(parsed.runs) ? parsed.runs : [];
  let index = 0;
  for (const run of runs) {
    if (!isPlainObject(run)) {
      rejected.push({ index: index++, reason: "run is not an object" });
      continue;
    }
    const results = Array.isArray(run.results) ? run.results : [];
    for (const result of results) {
      const current = index++;
      if (findings.length >= maxFindings) {
        rejected.push({ index: current, reason: "max findings exceeded" });
        continue;
      }
      if (!isPlainObject(result)) {
        rejected.push({ index: current, reason: "result is not an object" });
        continue;
      }
      const messageObj = isPlainObject(result.message) ? result.message : {};
      const message = typeof messageObj.text === "string" ? messageObj.text.trim() : "";
      if (message === "") {
        rejected.push({ index: current, reason: "missing message.text" });
        continue;
      }
      const ruleId =
        typeof result.ruleId === "string" && result.ruleId.trim() !== ""
          ? result.ruleId.trim()
          : "unknown-rule";
      const props = isPlainObject(result.properties) ? result.properties : {};
      const severity = normalizeSeverity(props.severity ?? result.level);
      const locations = Array.isArray(result.locations) ? result.locations : [];
      let path: string | undefined;
      let line: number | undefined;
      const first = locations[0];
      if (isPlainObject(first) && isPlainObject(first.physicalLocation)) {
        const artifact = isPlainObject(first.physicalLocation.artifactLocation)
          ? first.physicalLocation.artifactLocation
          : {};
        if (typeof artifact.uri === "string" && artifact.uri.trim() !== "") {
          path = clampText(artifact.uri.trim(), 500);
        }
        const region = isPlainObject(first.physicalLocation.region)
          ? first.physicalLocation.region
          : {};
        if (typeof region.startLine === "number" && Number.isFinite(region.startLine)) {
          line = Math.max(1, Math.trunc(region.startLine));
        }
      }
      findings.push(
        buildFinding({
          source,
          sourceDigest,
          ruleId: clampText(ruleId, 200),
          severity,
          message: clampText(message),
          ...(path !== undefined ? { path } : {}),
          ...(line !== undefined ? { line } : {}),
        }),
      );
    }
  }
  return { findings, rejected };
}

function parseJsonFindings(
  parsed: unknown,
  source: string,
  sourceDigest: string,
  maxFindings: number,
): { findings: ClassifiedFinding[]; rejected: ImportRejection[] } {
  const findings: ClassifiedFinding[] = [];
  const rejected: ImportRejection[] = [];
  let entries: unknown[];
  if (Array.isArray(parsed)) entries = parsed;
  else if (isPlainObject(parsed) && Array.isArray(parsed.findings)) entries = parsed.findings;
  else return { findings, rejected: [{ index: -1, reason: "expected an array or {findings: []}" }] };

  entries.forEach((entry, index) => {
    if (findings.length >= maxFindings) {
      rejected.push({ index, reason: "max findings exceeded" });
      return;
    }
    if (!isPlainObject(entry)) {
      rejected.push({ index, reason: "finding is not an object" });
      return;
    }
    const message = typeof entry.message === "string" ? entry.message.trim() : "";
    if (message === "") {
      rejected.push({ index, reason: "missing message" });
      return;
    }
    const ruleIdRaw = entry.ruleId ?? entry.id ?? entry.rule;
    const ruleId = typeof ruleIdRaw === "string" && ruleIdRaw.trim() !== "" ? ruleIdRaw.trim() : "unknown-rule";
    const path =
      typeof entry.path === "string" && entry.path.trim() !== "" ? clampText(entry.path.trim(), 500) : undefined;
    const line =
      typeof entry.line === "number" && Number.isFinite(entry.line) ? Math.max(1, Math.trunc(entry.line)) : undefined;
    findings.push(
      buildFinding({
        source,
        sourceDigest,
        ruleId: clampText(ruleId, 200),
        severity: normalizeSeverity(entry.severity),
        message: clampText(message),
        ...(path !== undefined ? { path } : {}),
        ...(line !== undefined ? { line } : {}),
      }),
    );
  });
  return { findings, rejected };
}

/**
 * Import attributed findings from SARIF 2.1.0 or a JSON array/`{findings}`.
 *
 * The raw input is size-checked before parsing; oversized input is refused
 * (throws FindingTriageError). Malformed entries are rejected individually
 * and reported, never silently dropped. The source digest is stored on every
 * finding so the source bytes remain the attribution authority.
 */
export function importFindings(
  raw: string,
  options: {
    source: string;
    maxBytes?: number;
    maxFindings?: number;
  },
): FindingsImportResult {
  const source = options.source?.trim();
  if (!source) throw new FindingTriageError("source attribution is required");
  if (typeof raw !== "string") throw new FindingTriageError("findings input must be a string");
  const maxBytes = options.maxBytes ?? CLASSIFIER_MAX_IMPORT_BYTES;
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes > maxBytes) {
    throw new FindingTriageError(`findings input ${bytes} bytes exceeds limit ${maxBytes}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new FindingTriageError(
      `findings input is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const sourceDigest = sha256Hex(raw);
  const isSarif =
    isPlainObject(parsed) &&
    Array.isArray(parsed.runs) &&
    (typeof parsed.version === "string" || typeof parsed.$schema === "string");
  const maxFindings = options.maxFindings ?? CLASSIFIER_MAX_FINDINGS;
  const { findings, rejected } = isSarif
    ? parseSarif(parsed as Record<string, unknown>, source, sourceDigest, maxFindings)
    : parseJsonFindings(parsed, source, sourceDigest, maxFindings);
  return {
    schema: CLASSIFIER_FINDINGS_SCHEMA,
    source,
    sourceDigest,
    format: isSarif ? "sarif" : "json",
    imported: Math.min(findings.length, maxFindings),
    rejected,
    findings: findings.slice(0, maxFindings),
  };
}

const TRANSITIONS: Record<FindingTriageState, readonly FindingTriageState[]> = {
  open: ["acknowledged", "dismissed", "resolved"],
  acknowledged: ["resolved", "dismissed", "open"],
  dismissed: ["open"],
  resolved: ["open"],
};

export const FINDING_TRIAGE_STATES: readonly FindingTriageState[] = [
  "open",
  "acknowledged",
  "dismissed",
  "resolved",
];

/**
 * Apply one triage transition. Immutable: returns a new array and never
 * touches the original finding or its source fields. Actor and reason are
 * required on every transition and recorded in the finding history.
 */
export function applyFindingTransition(
  findings: readonly ClassifiedFinding[],
  transition: { id: string; to: FindingTriageState; actor: string; reason: string; now?: string },
): { findings: ClassifiedFinding[]; updated: ClassifiedFinding } {
  const actor = transition.actor?.trim();
  const reason = transition.reason?.trim();
  if (!actor) throw new FindingTriageError("actor is required for a finding transition");
  if (!reason) throw new FindingTriageError("reason is required for a finding transition");
  if (!FINDING_TRIAGE_STATES.includes(transition.to)) {
    throw new FindingTriageError(`unknown triage state: ${String(transition.to)}`);
  }
  const index = findings.findIndex((f) => f.id === transition.id);
  if (index < 0) throw new FindingTriageError(`finding not found: ${transition.id}`);
  const current = findings[index]!;
  if (!TRANSITIONS[current.state].includes(transition.to)) {
    throw new FindingTriageError(
      `illegal transition ${current.state} -> ${transition.to} for ${current.id}`,
    );
  }
  const at = transition.now ?? new Date().toISOString();
  const entry: FindingTransition = {
    at,
    actor: clampText(actor, 200),
    reason: clampText(reason, 500),
    from: current.state,
    to: transition.to,
  };
  const updated: ClassifiedFinding = {
    ...current,
    state: transition.to,
    history: [...current.history, entry],
  };
  const next = findings.slice();
  next[index] = updated;
  return { findings: next, updated };
}
