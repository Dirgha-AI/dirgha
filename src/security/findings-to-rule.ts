/**
 * Scan / AppSec findings → Guard rule proposals.
 *
 * A confirmed finding (secret kind, scanner rule, AppSec probe) is mapped to a
 * proposed Guard `PolicyRule` that *prevents* the weakness from recurring
 * instead of only re-testing it. Proposals are pure and deterministic: the
 * same finding always yields the same proposal id, rule id and digests, so an
 * approval can be bound to exact bytes and replaying the mapping is safe.
 *
 * Safety properties:
 * - A proposal is only ever `deny` or `ask`; it can never be `allow`, so it
 *   cannot weaken a built-in rule (deny-wins is absolute in the engine).
 * - Credential findings are always `deny`, never prompt-only.
 * - Rule ids are namespaced (`scan.…`) and may not collide with frozen Guard
 *   or built-in rule ids.
 * - A file finding is scoped to the exact (glob-escaped) file path; a
 *   non-file finding is scoped to the exact network host. Unscopable,
 *   absolute, traversal or glob-ambiguous targets are refused, not widened.
 *
 * The approval gate reuses the canonical approvals model/store: a proposal is
 * a draft until a digest-bound `policy_override` approval is `approved`.
 * Applying writes the rule into the local Guard rules file
 * (`~/.dirgha/permissions.json` or `.dirgha/permissions.json` by default),
 * validates the merged file and fails closed on any read/write/verify error.
 * Approval and application events are emitted as canonical
 * `dirgha.receipt/v1` receipts through the shared receipts path.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RequestApprovalInput } from "../approvals/model.js";
import type { ApprovalRecord } from "../approvals/model.js";
import type { AppSecReceipt } from "../appsec/report.js";
import type { ArnikoFinding } from "../modules/arniko/local-scan.js";
import {
  canonicalizeJcs,
  sha256Hex,
  type CryptoKeyInput,
} from "../receipts/canonical.js";
import {
  signReceipt,
  verifyReceipt,
  type ReceiptVerifyOptions,
} from "../receipts/receipt.js";
import type { CanonicalReceipt, ReceiptVerification } from "../receipts/schema.js";
import { GUARD_FROZEN_RULE_IDS } from "../safety/guard/types.js";
import {
  BUILTIN_PERMISSION_RULES,
  validatePermissionRule,
  type PermissionRule,
} from "../safety/permission-rules.js";
import type { BuiltinSecretFinding } from "./builtin-secret-scanner.js";

/** Schema of a proposed Guard rule derived from a scan finding. */
export const GUARD_RULE_PROPOSAL_SCHEMA = "dirgha.guard.rule-proposal.v1" as const;

/** Policy id carried in the deterministic proposal explanation. */
export const GUARD_RULE_PROPOSAL_POLICY = "dirgha.guard.scan-rule-proposal.v1" as const;

/** Receipt kind for an approved rule proposal. */
export const GUARD_RULE_APPROVED_RECEIPT_KIND = "guard.rule-approved" as const;

/** Receipt kind for a rule actually written to the Guard rules file. */
export const GUARD_RULE_APPLIED_RECEIPT_KIND = "guard.rule-applied" as const;

/** Tool/action names an approval for a rule proposal binds to. */
export const GUARD_RULE_APPROVAL_TOOL = "guard" as const;
export const GUARD_RULE_APPROVAL_ACTION = "apply-rule" as const;

// ---------------------------------------------------------------------------
// Normalized finding
// ---------------------------------------------------------------------------

export const NORMALIZED_FINDING_SCHEMA = "dirgha.scan.finding.v1" as const;

export type NormalizedFindingSeverity = "note" | "warning" | "error" | "critical";

export type NormalizedFindingState =
  | "exploitable"
  | "reachable"
  | "present"
  | "unreachable"
  | "not_applicable"
  | "unknown";

/**
 * One scanner-agnostic finding. Adapters below translate the in-repo scanner
 * shapes (built-in secrets, Arniko local scan, AppSec) into this record; the
 * mapper only ever reads these fields.
 */
export interface NormalizedScanFinding {
  /** Scanner or module that produced the finding. */
  scanner: string;
  /** Scanner rule id, secret kind, CWE id or probe id. */
  ruleId: string;
  message: string;
  severity: NormalizedFindingSeverity;
  /** Workspace-relative file path, when the finding is file-scoped. */
  file?: string;
  line?: number;
  state?: NormalizedFindingState;
  /** Origin / URL / command for non-file findings. */
  target?: string;
  /** Optional scanner-provided stable fingerprint. */
  fingerprint?: string;
}

/** Adapt the zero-dependency secret scanner's finding shape. */
export function fromBuiltinSecretFinding(
  finding: BuiltinSecretFinding,
): NormalizedScanFinding {
  return {
    scanner: finding.scanner,
    ruleId: finding.ruleId,
    message: finding.message,
    severity: finding.severity === "error" ? "error" : "warning",
    ...(finding.file ? { file: finding.file } : {}),
    line: finding.line,
    state: "present",
  };
}

/** Adapt an Arniko local-scan finding (secret, Semgrep, Gitleaks, Trivy…). */
export function fromArnikoFinding(finding: ArnikoFinding): NormalizedScanFinding {
  return {
    scanner: finding.scanner,
    ruleId: finding.ruleId,
    message: finding.message,
    severity: finding.severity,
    ...(finding.file ? { file: finding.file } : {}),
    ...(finding.line !== undefined ? { line: finding.line } : {}),
    state: "present",
  };
}

/** Adapt an AppSec probe receipt: the finding is scoped to the target origin. */
export function fromAppSecReceipt(receipt: AppSecReceipt): NormalizedScanFinding {
  return {
    scanner: "appsec",
    ruleId: receipt.probe,
    message: `AppSec probe ${receipt.probe} reproduced a finding against ${receipt.target}`,
    severity: "error",
    target: receipt.target,
    state: "present",
    fingerprint: receipt.findingId,
  };
}

// ---------------------------------------------------------------------------
// Proposal model
// ---------------------------------------------------------------------------

export type ProposedRuleEffect = "deny" | "ask";

export type ProposalRefusalCode =
  | "invalid_finding"
  | "not_actionable"
  | "below_threshold"
  | "unscoped_finding"
  | "unsafe_target"
  | "reserved_rule_id";

export interface RuleProposalExplanation {
  policy: typeof GUARD_RULE_PROPOSAL_POLICY;
  findingDigest: string;
  severity: NormalizedFindingSeverity;
  state: NormalizedFindingState;
  effect: ProposedRuleEffect;
  targetKind: "file" | "network";
  target: string;
  /** Sorted, human-readable policy inputs; deterministic for a given finding. */
  basis: string[];
}

/**
 * A proposed Guard rule. `proposalDigest` commits to every field except
 * itself; the approvals layer binds an approval to that exact digest.
 */
export interface GuardRuleProposal {
  schema: typeof GUARD_RULE_PROPOSAL_SCHEMA;
  /** Stable id, also used as the Guard rule id. */
  proposalId: string;
  finding: NormalizedScanFinding;
  findingDigest: string;
  effect: ProposedRuleEffect;
  rule: PermissionRule;
  ruleDigest: string;
  rationale: string;
  explain: RuleProposalExplanation;
  /** sha256(JCS(proposal without proposalDigest)). */
  proposalDigest: string;
}

export type ProposalResult =
  | { ok: true; proposal: GuardRuleProposal }
  | { ok: false; code: ProposalRefusalCode; reason: string };

const SEVERITY_EFFECT: Record<NormalizedFindingSeverity, ProposedRuleEffect | null> = {
  critical: "deny",
  error: "deny",
  warning: "ask",
  note: null,
};

const FINDING_SEVERITIES: readonly NormalizedFindingSeverity[] = [
  "note",
  "warning",
  "error",
  "critical",
];

const FINDING_STATES: readonly NormalizedFindingState[] = [
  "exploitable",
  "reachable",
  "present",
  "unreachable",
  "not_applicable",
  "unknown",
];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function slug(value: string): string {
  const out = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return out.length > 0 ? out : "x";
}

/** A credential finding: the built-in secret scanner or a `builtin-*` kind. */
export function isCredentialFinding(finding: NormalizedScanFinding): boolean {
  return (
    finding.scanner === "dirgha-builtin-secrets" ||
    finding.ruleId.startsWith("builtin-")
  );
}

const RESERVED_RULE_ID_PREFIXES = ["guard.", "builtin.", "builtin-"] as const;

/**
 * Frozen Guard / built-in ids and Guard-owned namespaces a generated rule may
 * never claim. A proposal id is always `scan.…`, so this is a belt-and-braces
 * check against hand-built proposals.
 */
export function isReservedRuleId(id: string): boolean {
  if (!isNonEmptyString(id)) return true;
  if ((GUARD_FROZEN_RULE_IDS as readonly string[]).includes(id)) return true;
  if (BUILTIN_PERMISSION_RULES.some((rule) => rule.id === id)) return true;
  return RESERVED_RULE_ID_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/**
 * True when a rule could weaken the built-in policy. A proposal must never
 * produce one: `allow` rules are refused outright, and only deny/ask effects
 * are accepted.
 */
export function ruleWeakensBuiltinPolicy(rule: PermissionRule): boolean {
  return rule.effect === "allow";
}

interface NormalizedTarget {
  ok: true;
  kind: "file" | "network";
  value: string;
}

interface TargetRefusal {
  ok: false;
  reason: string;
}

function escapeGlobLiteralSegment(segment: string): string | null {
  // The path matcher is a glob compiler: `*` and `?` are escaped through
  // single-character classes, while bracket/brace metacharacters cannot be
  // expressed safely and are refused rather than over-matched.
  if (/[[\]{}]/.test(segment)) return null;
  return segment.replace(/\*/g, "[*]").replace(/\?/g, "[?]");
}

/**
 * Normalize a workspace-relative file path into a literal glob. Absolute
 * paths, traversal and NUL bytes are refused: a rule must stay scoped to the
 * workspace file that carried the finding.
 */
export function normalizeFindingPath(file: string): NormalizedTarget | TargetRefusal {
  if (!isNonEmptyString(file)) return { ok: false, reason: "file path must be a non-empty string" };
  if (file.includes("\u0000")) return { ok: false, reason: "file path contains a NUL byte" };
  const slashed = file.trim().replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed)) {
    return { ok: false, reason: "absolute file paths are not scoped to the workspace" };
  }
  const segments: string[] = [];
  for (const raw of slashed.split("/")) {
    if (raw === "" || raw === ".") continue;
    if (raw === "..") return { ok: false, reason: "file path escapes the workspace" };
    const escaped = escapeGlobLiteralSegment(raw);
    if (escaped === null) {
      return {
        ok: false,
        reason: `file path segment ${JSON.stringify(raw)} contains glob metacharacters`,
      };
    }
    segments.push(escaped);
  }
  if (segments.length === 0) return { ok: false, reason: "file path has no segments" };
  return { ok: true, kind: "file", value: segments.join("/") };
}

function hostnameOf(target: string): string | null {
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `https://${target}`;
  try {
    return new URL(candidate).hostname;
  } catch {
    return null;
  }
}

/**
 * Normalize a non-file target to the exact network host the Guard network
 * matcher compares against. Wildcards, IPv6 literals and glob metacharacters
 * are refused rather than widened.
 */
export function normalizeFindingHost(target: string): NormalizedTarget | TargetRefusal {
  if (!isNonEmptyString(target)) {
    return { ok: false, reason: "target must be a non-empty string" };
  }
  const host = hostnameOf(target.trim());
  if (!host) return { ok: false, reason: "target is not a URL or hostname" };
  if (host.startsWith("[") || /[[\]{}]/.test(host)) {
    return { ok: false, reason: "IPv6 / glob-shaped hosts are not supported" };
  }
  if (host.includes("*") || host.includes("?")) {
    return { ok: false, reason: "wildcard hosts are not supported" };
  }
  if (host.trim().length === 0) return { ok: false, reason: "target has no hostname" };
  return { ok: true, kind: "network", value: host.toLowerCase() };
}

function findingState(finding: NormalizedScanFinding): NormalizedFindingState {
  return finding.state && FINDING_STATES.includes(finding.state)
    ? finding.state
    : "unknown";
}

function findingIdentity(
  finding: NormalizedScanFinding,
  target: NormalizedTarget,
): Record<string, unknown> {
  return {
    scanner: finding.scanner,
    ruleId: finding.ruleId,
    severity: finding.severity,
    state: findingState(finding),
    targetKind: target.kind,
    target: target.value,
    fingerprint: finding.fingerprint ?? null,
  };
}

/**
 * Deterministically map one normalized finding to a proposed Guard rule.
 *
 * Severity policy: `critical`/`error` → deny, `warning` → ask, `note` → no
 * proposal. Credential findings are always deny. `unreachable` /
 * `not_applicable` findings and findings with no scoped target are refused.
 */
export function proposeGuardRule(finding: NormalizedScanFinding): ProposalResult {
  if (!finding || typeof finding !== "object") {
    return { ok: false, code: "invalid_finding", reason: "finding must be an object" };
  }
  if (!isNonEmptyString(finding.scanner) || !isNonEmptyString(finding.ruleId)) {
    return {
      ok: false,
      code: "invalid_finding",
      reason: "finding.scanner and finding.ruleId must be non-empty strings",
    };
  }
  if (!FINDING_SEVERITIES.includes(finding.severity)) {
    return {
      ok: false,
      code: "invalid_finding",
      reason: `finding.severity must be one of ${FINDING_SEVERITIES.join("|")}`,
    };
  }

  const state = findingState(finding);
  if (state === "unreachable" || state === "not_applicable") {
    return {
      ok: false,
      code: "not_actionable",
      reason: `finding state ${state} is not an actionable weakness`,
    };
  }

  const credential = isCredentialFinding(finding);
  const effect = credential ? "deny" : SEVERITY_EFFECT[finding.severity];
  if (!effect) {
    return {
      ok: false,
      code: "below_threshold",
      reason: `severity ${finding.severity} does not justify a Guard rule`,
    };
  }

  let target: NormalizedTarget;
  if (isNonEmptyString(finding.file)) {
    const normalized = normalizeFindingPath(finding.file);
    if (!normalized.ok) {
      return { ok: false, code: "unsafe_target", reason: normalized.reason };
    }
    target = normalized;
  } else if (isNonEmptyString(finding.target)) {
    const normalized = normalizeFindingHost(finding.target);
    if (!normalized.ok) {
      return { ok: false, code: "unsafe_target", reason: normalized.reason };
    }
    target = normalized;
  } else {
    return {
      ok: false,
      code: "unscoped_finding",
      reason: "finding has neither a file path nor a network target to scope a rule",
    };
  }

  const identity = findingIdentity(finding, target);
  const findingDigest = sha256Hex(canonicalizeJcs(identity));
  const proposalId = `scan.${slug(finding.scanner)}.${slug(finding.ruleId)}.${findingDigest.slice(0, 12)}`;

  if (isReservedRuleId(proposalId)) {
    return {
      ok: false,
      code: "reserved_rule_id",
      reason: `proposal id ${proposalId} collides with a frozen rule id`,
    };
  }

  const action = target.kind === "file" ? "write" : "network";
  const rule: PermissionRule = {
    id: proposalId,
    action,
    resource: target.value,
    effect,
    reason:
      `scan ${finding.scanner}/${finding.ruleId}: ${effect} ${action} on ` +
      `${target.kind} ${target.value} until the finding is resolved`,
    source: "user",
  };
  if (ruleWeakensBuiltinPolicy(rule)) {
    return {
      ok: false,
      code: "reserved_rule_id",
      reason: "proposed rule would weaken the built-in policy",
    };
  }

  const ruleDigest = sha256Hex(canonicalizeJcs(rule));
  const basis = [
    `effect:${effect}`,
    `scanner:${finding.scanner}`,
    `severity:${finding.severity}`,
    `state:${state}`,
    `target:${target.kind}`,
    ...(credential ? ["credential-finding"] : []),
  ].sort();

  const explain: RuleProposalExplanation = {
    policy: GUARD_RULE_PROPOSAL_POLICY,
    findingDigest,
    severity: finding.severity,
    state,
    effect,
    targetKind: target.kind,
    target: target.value,
    basis,
  };

  const rationale =
    `severity ${finding.severity} maps to ${effect} for ${action} on ${target.kind} ` +
    `${target.value}${credential ? "; credential findings are never prompt-only" : ""}`;

  const body = {
    schema: GUARD_RULE_PROPOSAL_SCHEMA,
    proposalId,
    finding,
    findingDigest,
    effect,
    rule,
    ruleDigest,
    rationale,
    explain,
  } satisfies Omit<GuardRuleProposal, "proposalDigest">;

  return {
    ok: true,
    proposal: { ...body, proposalDigest: sha256Hex(canonicalizeJcs(body)) },
  };
}

/** Recompute the digest a proposal must carry. */
export function proposalDigestOf(proposal: GuardRuleProposal): string {
  const { proposalDigest: _ignored, ...body } = proposal;
  return sha256Hex(canonicalizeJcs(body));
}

/** The rule as it is written to a rules file: loader-owned fields removed. */
export function toPolicyFileRule(rule: PermissionRule): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: rule.id,
    action: rule.action,
    resource: rule.resource,
    effect: rule.effect,
    reason: rule.reason,
  };
  if (rule.tools) out.tools = [...rule.tools];
  if (rule.priority !== undefined) out.priority = rule.priority;
  if (rule.conditions) out.conditions = { ...rule.conditions };
  return out;
}

// ---------------------------------------------------------------------------
// Approval gate
// ---------------------------------------------------------------------------

export interface RuleProposalApprovalOptions {
  workspaceId: string;
  requester: RequestApprovalInput["requester"];
  riskLevel?: RequestApprovalInput["riskLevel"];
  ttlSeconds?: number;
  stepUp?: boolean | { required?: boolean; methods?: string[] };
}

/**
 * Canonical approval request for a rule proposal. The action input is the
 * whole proposal and the digest is its `proposalDigest`, so an approval can
 * never authorize a different rule or a re-scoped finding.
 */
export function buildRuleProposalApprovalInput(
  proposal: GuardRuleProposal,
  options: RuleProposalApprovalOptions,
): RequestApprovalInput {
  return {
    workspaceId: options.workspaceId,
    kind: "policy_override",
    requester: options.requester,
    action: {
      tool: GUARD_RULE_APPROVAL_TOOL,
      action: GUARD_RULE_APPROVAL_ACTION,
      target: proposal.proposalId,
      input: proposal,
      inputDigest: proposal.proposalDigest,
    },
    resource: {
      summary:
        `Apply Guard ${proposal.effect} rule ${proposal.rule.id} for ` +
        `${proposal.explain.targetKind} ${proposal.explain.target}`,
      diffRef: null,
      contextRef: `guard:rule-proposal:${proposal.proposalId}`,
    },
    riskLevel:
      options.riskLevel ?? (proposal.effect === "deny" ? "high" : "medium"),
    ...(options.stepUp !== undefined ? { stepUp: options.stepUp } : {}),
    ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
  };
}

/** Minimal approval reader; `LocalApprovalStore` satisfies it. */
export interface RuleApprovalReader {
  get(id: string): Promise<ApprovalRecord | null>;
}

export type ApplyRuleRefusalCode =
  | "proposal_tampered"
  | "approval_not_found"
  | "approval_pending"
  | "approval_expired"
  | "approval_denied"
  | "approval_cancelled"
  | "approval_action_mismatch"
  | "approval_target_mismatch"
  | "approval_digest_mismatch"
  | "rules_file_invalid"
  | "rules_file_changed"
  | "rule_id_conflict"
  | "receipt_failed"
  | "apply_failed"
  | "apply_verification_failed";

export interface ApplyRuleOptions {
  proposal: GuardRuleProposal;
  approvalId: string;
  store: RuleApprovalReader;
  /** Rules file to extend; defaults to `<home>/.dirgha/permissions.json`. */
  rulesFile?: string;
  homeDir?: string;
  /** When set, approval/application receipts are emitted (and must succeed). */
  signer?: GuardRuleReceiptSigner;
  issuance?: GuardRuleReceiptIssuance;
  now?: Date;
}

export interface ApplyRuleSuccess {
  ok: true;
  /** False when the exact rule was already present (idempotent replay). */
  applied: boolean;
  idempotent: boolean;
  ruleId: string;
  rulesFile: string;
  approvalId: string;
  receipts: GuardRuleReceipts | null;
}

export type ApplyRuleResult =
  | ApplyRuleSuccess
  | { ok: false; code: ApplyRuleRefusalCode; reason: string };

interface RulesFileState {
  path: string;
  exists: boolean;
  shape: "array" | "object";
  wrapper: Record<string, unknown>;
  rawRules: unknown[];
  text: string | null;
}

type RulesFileRead =
  | { ok: true; state: RulesFileState }
  | { ok: false; code: "rules_file_invalid"; reason: string };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRulesFile(filePath: string): RulesFileRead {
  let text: string | null = null;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        ok: false,
        code: "rules_file_invalid",
        reason: `unreadable rules file ${filePath}: ${errorMessage(err)}`,
      };
    }
  }
  if (text === null) {
    return {
      ok: true,
      state: {
        path: filePath,
        exists: false,
        shape: "array",
        wrapper: {},
        rawRules: [],
        text: null,
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      code: "rules_file_invalid",
      reason: `malformed JSON in ${filePath}: ${errorMessage(err)}`,
    };
  }

  let shape: "array" | "object";
  let wrapper: Record<string, unknown> = {};
  let rawRules: unknown[];
  if (Array.isArray(parsed)) {
    shape = "array";
    rawRules = parsed;
  } else if (isRecord(parsed) && Array.isArray(parsed.rules)) {
    shape = "object";
    wrapper = { ...parsed };
    rawRules = parsed.rules;
  } else {
    return {
      ok: false,
      code: "rules_file_invalid",
      reason: `${filePath} must be a JSON array or an object with a rules array`,
    };
  }

  for (let index = 0; index < rawRules.length; index += 1) {
    const checked = validatePermissionRule(rawRules[index], "user", filePath);
    if (!checked.ok) {
      return {
        ok: false,
        code: "rules_file_invalid",
        reason: `rule[${index}] in ${filePath}: ${checked.error}`,
      };
    }
  }

  return {
    ok: true,
    state: { path: filePath, exists: true, shape, wrapper, rawRules, text },
  };
}

function serializeRulesFile(state: RulesFileState, rawRules: unknown[]): string {
  if (state.shape === "array") return `${JSON.stringify(rawRules, null, 2)}\n`;
  return `${JSON.stringify({ ...state.wrapper, rules: rawRules }, null, 2)}\n`;
}

function ruleIdentity(rule: PermissionRule): string {
  const { source: _source, origin: _origin, ...rest } = rule;
  return canonicalizeJcs(rest);
}

/**
 * Check the proposal's own consistency before anything is trusted. A
 * hand-mutated proposal must never reach the policy file.
 */
function proposalIntegrityError(proposal: GuardRuleProposal): string | null {
  if (!proposal || typeof proposal !== "object") return "proposal must be an object";
  if (proposal.schema !== GUARD_RULE_PROPOSAL_SCHEMA) return "unsupported proposal schema";
  if (!proposal.rule || typeof proposal.rule !== "object") return "proposal.rule is missing";
  if (proposal.effect !== "deny" && proposal.effect !== "ask") {
    return `unsupported proposal effect: ${String(proposal.effect)}`;
  }
  if (proposal.rule.effect !== proposal.effect) return "rule effect does not match proposal effect";
  if (proposal.rule.id !== proposal.proposalId) return "rule id does not match proposal id";
  if (isReservedRuleId(proposal.rule.id)) return "rule id is reserved";
  if (ruleWeakensBuiltinPolicy(proposal.rule)) return "rule would weaken the built-in policy";
  if (sha256Hex(canonicalizeJcs(proposal.rule)) !== proposal.ruleDigest) {
    return "rule digest mismatch";
  }
  if (proposalDigestOf(proposal) !== proposal.proposalDigest) {
    return "proposal digest mismatch";
  }
  const reproposed = proposeGuardRule(proposal.finding);
  if (!reproposed.ok) return `finding no longer maps to a rule: ${reproposed.reason}`;
  if (
    reproposed.proposal.proposalId !== proposal.proposalId ||
    reproposed.proposal.ruleDigest !== proposal.ruleDigest ||
    reproposed.proposal.proposalDigest !== proposal.proposalDigest
  ) {
    return "proposal does not match its finding";
  }
  return null;
}

function approvalRefusal(approval: ApprovalRecord, now: Date): ApplyRuleRefusalCode | null {
  if (approval.status === "pending") return "approval_pending";
  if (approval.status === "denied") return "approval_denied";
  if (approval.status === "cancelled") return "approval_cancelled";
  if (approval.status === "expired") return "approval_expired";
  if (approval.status !== "approved") return "approval_pending";
  if (approval.decision?.outcome !== "approve") return "approval_denied";
  // TTL applies to the decision window: an old approval is not a standing permit.
  if (Date.parse(approval.expiresAt) <= now.getTime()) return "approval_expired";
  return null;
}

/**
 * Apply an approved rule proposal to the local Guard rules file.
 *
 * Fails closed on: a tampered proposal, a missing/pending/denied/expired
 * approval, an approval bound to different bytes, an invalid or concurrently
 * changed rules file, a conflicting rule id, a receipt signing failure, and
 * any write or read-back verification failure.
 */
export async function applyApprovedRule(
  options: ApplyRuleOptions,
): Promise<ApplyRuleResult> {
  const now = options.now ?? new Date();
  const proposal = options.proposal;

  const integrity = proposalIntegrityError(proposal);
  if (integrity !== null) {
    return { ok: false, code: "proposal_tampered", reason: integrity };
  }

  const approval = await options.store.get(options.approvalId);
  if (!approval) {
    return {
      ok: false,
      code: "approval_not_found",
      reason: `approval ${options.approvalId} does not exist`,
    };
  }
  const refused = approvalRefusal(approval, now);
  if (refused !== null) {
    return {
      ok: false,
      code: refused,
      reason: `approval ${approval.id} is ${approval.status}`,
    };
  }
  if (
    approval.action.tool !== GUARD_RULE_APPROVAL_TOOL ||
    approval.action.action !== GUARD_RULE_APPROVAL_ACTION
  ) {
    return {
      ok: false,
      code: "approval_action_mismatch",
      reason: `approval is for ${approval.action.tool}/${approval.action.action}, not ${GUARD_RULE_APPROVAL_TOOL}/${GUARD_RULE_APPROVAL_ACTION}`,
    };
  }
  if (approval.action.target !== proposal.proposalId) {
    return {
      ok: false,
      code: "approval_target_mismatch",
      reason: `approval targets ${approval.action.target}, proposal is ${proposal.proposalId}`,
    };
  }
  if (approval.action.inputDigest !== proposal.proposalDigest) {
    return {
      ok: false,
      code: "approval_digest_mismatch",
      reason: "approval digest does not match the proposal",
    };
  }

  const rulesFile =
    options.rulesFile ??
    join(options.homeDir ?? homedir(), ".dirgha", "permissions.json");
  const read = readRulesFile(rulesFile);
  if (!read.ok) return read;
  const state = read.state;

  const existing = state.rawRules
    .map((raw) => validatePermissionRule(raw, "user", rulesFile))
    .filter((checked): checked is { ok: true; rule: PermissionRule } => checked.ok)
    .map((checked) => checked.rule)
    .filter((rule) => rule.id === proposal.rule.id);

  if (existing.length > 0) {
    const identity = ruleIdentity(proposal.rule);
    const same = existing.every((rule) => ruleIdentity(rule) === identity);
    if (!same) {
      return {
        ok: false,
        code: "rule_id_conflict",
        reason: `rules file already defines ${proposal.rule.id} with different content`,
      };
    }
    return {
      ok: true,
      applied: false,
      idempotent: true,
      ruleId: proposal.rule.id,
      rulesFile,
      approvalId: approval.id,
      receipts: null,
    };
  }

  const mergedRules = [...state.rawRules, toPolicyFileRule(proposal.rule)];
  for (let index = 0; index < mergedRules.length; index += 1) {
    const checked = validatePermissionRule(mergedRules[index], "user", rulesFile);
    if (!checked.ok) {
      return {
        ok: false,
        code: "rules_file_invalid",
        reason: `merged rule[${index}]: ${checked.error}`,
      };
    }
  }
  const mergedText = serializeRulesFile(state, mergedRules);
  const beforeDigest = state.text === null ? null : sha256Hex(state.text);
  const afterDigest = sha256Hex(mergedText);

  let receipts: GuardRuleReceipts | null = null;
  if (options.signer) {
    try {
      receipts = {
        approval: emitRuleReceipt(
          buildRuleApprovalReceiptPayload(proposal, approval),
          options.signer,
          GUARD_RULE_APPROVED_RECEIPT_KIND,
          options.issuance,
        ),
        applied: emitRuleReceipt(
          buildRuleAppliedReceiptPayload(proposal, approval, {
            applied: true,
            rulesFileSha256Before: beforeDigest,
            rulesFileSha256After: afterDigest,
          }),
          options.signer,
          GUARD_RULE_APPLIED_RECEIPT_KIND,
          options.issuance,
        ),
      };
    } catch (err) {
      return { ok: false, code: "receipt_failed", reason: errorMessage(err) };
    }
  }

  let mode = 0o600;
  try {
    mode = statSync(rulesFile).mode & 0o777;
  } catch {
    // New file: keep the restrictive default.
  }

  const tmpPath = `${rulesFile}.${process.pid}.${sha256Hex(String(now.getTime())).slice(0, 8)}.tmp`;
  try {
    mkdirSync(dirname(rulesFile), { recursive: true });
    // Detect a concurrent writer between our read and the atomic rename.
    const current = readRulesFile(rulesFile);
    if (!current.ok || current.state.text !== state.text) {
      return {
        ok: false,
        code: "rules_file_changed",
        reason: "rules file changed while the rule was being prepared",
      };
    }
    writeFileSync(tmpPath, mergedText, { encoding: "utf8", mode });
    renameSync(tmpPath, rulesFile);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup: the original write error is the one reported.
    }
    return { ok: false, code: "apply_failed", reason: errorMessage(err) };
  }

  try {
    if (readFileSync(rulesFile, "utf8") !== mergedText) {
      return {
        ok: false,
        code: "apply_verification_failed",
        reason: "rules file read-back does not match the merged content",
      };
    }
  } catch (err) {
    return {
      ok: false,
      code: "apply_verification_failed",
      reason: `rules file read-back failed: ${errorMessage(err)}`,
    };
  }

  return {
    ok: true,
    applied: true,
    idempotent: false,
    ruleId: proposal.rule.id,
    rulesFile,
    approvalId: approval.id,
    receipts,
  };
}

// ---------------------------------------------------------------------------
// Canonical receipts
// ---------------------------------------------------------------------------

/** Ed25519 signer for rule receipts (a Dirgha ID key id + key material). */
export interface GuardRuleReceiptSigner {
  keyId: string;
  privateKey: CryptoKeyInput;
}

export interface GuardRuleReceiptIssuance {
  /** Envelope timestamp override (tests / replay); never part of the payload. */
  issuedAt?: string;
  /** Envelope nonce override (tests / replay); never part of the payload. */
  nonce?: string;
}

export interface GuardRuleReceipts {
  approval: CanonicalReceipt;
  applied: CanonicalReceipt;
}

export interface GuardRuleAppliedDetails {
  applied: boolean;
  rulesFileSha256Before: string | null;
  rulesFileSha256After: string;
}

/** Deterministic payload for the approval event. */
export function buildRuleApprovalReceiptPayload(
  proposal: GuardRuleProposal,
  approval: ApprovalRecord,
): Record<string, unknown> {
  return {
    source_schema: GUARD_RULE_PROPOSAL_SCHEMA,
    event: "approved",
    proposal_id: proposal.proposalId,
    proposal_digest: proposal.proposalDigest,
    rule_id: proposal.rule.id,
    rule_digest: proposal.ruleDigest,
    effect: proposal.effect,
    approval_id: approval.id,
    approval_receipt_ref: approval.receiptRef,
  };
}

/** Deterministic payload for the rule-applied event. */
export function buildRuleAppliedReceiptPayload(
  proposal: GuardRuleProposal,
  approval: ApprovalRecord,
  details: GuardRuleAppliedDetails,
): Record<string, unknown> {
  return {
    ...buildRuleApprovalReceiptPayload(proposal, approval),
    event: "applied",
    applied: details.applied,
    rules_file_sha256_before: details.rulesFileSha256Before,
    rules_file_sha256_after: details.rulesFileSha256After,
  };
}

/** Sign one rule receipt through the shared `dirgha.receipt/v1` path. */
export function emitRuleReceipt(
  payload: Record<string, unknown>,
  signer: GuardRuleReceiptSigner,
  kind: string,
  issuance: GuardRuleReceiptIssuance = {},
): CanonicalReceipt {
  return signReceipt(payload, signer.privateKey, {
    keyId: signer.keyId,
    kind,
    ...(issuance.issuedAt !== undefined ? { issuedAt: issuance.issuedAt } : {}),
    ...(issuance.nonce !== undefined ? { nonce: issuance.nonce } : {}),
  });
}

export interface GuardRuleReceiptVerifyOptions extends ReceiptVerifyOptions {
  /** Bind the receipt payload to this proposal (and approval). */
  proposal?: GuardRuleProposal;
  approval?: ApprovalRecord;
  /** Required to bind an applied receipt to its file digests. */
  applied?: GuardRuleAppliedDetails;
}

const RULE_RECEIPT_KINDS: readonly string[] = [
  GUARD_RULE_APPROVED_RECEIPT_KIND,
  GUARD_RULE_APPLIED_RECEIPT_KIND,
];

/**
 * Offline-verify a rule receipt. Supplying `proposal` + `approval` (and
 * `applied` for an application receipt) binds the payload to those exact
 * bytes; a valid receipt for another rule fails `expected_mismatch`.
 */
export function verifyGuardRuleReceipt(
  receipt: unknown,
  options: GuardRuleReceiptVerifyOptions = {},
): ReceiptVerification {
  const { proposal, approval, applied, ...receiptOptions } = options;
  let expected = receiptOptions.expected;
  if (proposal && approval) {
    const bound = applied
      ? buildRuleAppliedReceiptPayload(proposal, approval, applied)
      : buildRuleApprovalReceiptPayload(proposal, approval);
    expected = { ...(expected ?? {}), ...bound };
  }
  const result = verifyReceipt(receipt, {
    ...receiptOptions,
    ...(expected !== undefined ? { expected } : {}),
  });
  if (!result.ok) return result;
  if (
    isRecord(receipt) &&
    !RULE_RECEIPT_KINDS.includes(String(receipt.kind))
  ) {
    return { ...result, ok: false, reason: "unexpected_kind", state: "failed" };
  }
  return result;
}
