/**
 * Append-only self-modification archive for the Dirgha RedTeam loop.
 *
 * Every accepted self-modification (Guard rule, scanner heuristic, prompt or
 * skill) is recorded as one canonical `dirgha.receipt/v1` receipt (kind
 * `redteam.archive`) wrapping a `dirgha.redteam.archive-entry/1` payload. The
 * receipts are stored as hash-chained `dirgha.receipt-chain-entry/v1` JSONL
 * lines in `<directory>/archive.jsonl` (using the shared receipts chain
 * primitives), so every entry commits to its predecessor and every signature,
 * payload digest, entry id, approval binding and score delta can be
 * re-verified offline.
 *
 * A rollback is never a deletion or an edit: it is a new appended entry whose
 * `event` is `rollback` and whose `rollbackOf` names the accepted upgrade.
 * `readArchive` exposes the derived effective status while the original line
 * stays byte-for-byte intact.
 *
 * Fail-closed rules: a missing field, malformed hash, non-finite or
 * out-of-range metric, missing/insufficient/duplicate approval, digest
 * mismatch, self-approval, tampered chain, duplicate entry, malformed JSON or
 * unknown schema is refused with a stable machine-readable `reason` and writes
 * nothing.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  canonicalizeJcs,
  isRecord,
  sha256Hex,
  toPrivateKeyObject,
  toPublicKeyObject,
  type CryptoKeyInput,
} from "../receipts/canonical.js";
import {
  createChainEntry,
  verifyChain,
} from "../receipts/chain.js";
import {
  signReceipt,
  type SignatureVerifier,
} from "../receipts/receipt.js";
import {
  CHAIN_ENTRY_SCHEMA,
  type CanonicalReceipt,
  type ChainEntry,
} from "../receipts/schema.js";
import type { ReceiptKeyResolverInput } from "../receipts/trust-store.js";
import {
  validateApprovalConfig,
  verifyUnifiedApproval,
  type UnifiedApprovalVerifyResult,
} from "../safety/approval-contract.js";
import {
  createS2ApprovalToken,
  verifyS2ApprovalToken,
  type S2ApprovalTicket,
} from "../safety/lokahi-conformance.js";

/** Schema of the signed archive entry (the receipt payload). */
export const ARCHIVE_ENTRY_SCHEMA = "dirgha.redteam.archive-entry/1" as const;
/** Canonical receipt kind for an archive entry. */
export const ARCHIVE_RECEIPT_KIND = "redteam.archive" as const;
/** Append-only JSONL file inside the caller-provided archive directory. */
export const ARCHIVE_FILE = "archive.jsonl" as const;
/** Sidecar head anchor used to detect tail truncation / duplicate append. */
export const ARCHIVE_HEAD_FILE = "archive.head.json" as const;
/** Schema of the sidecar head anchor. */
export const ARCHIVE_HEAD_SCHEMA = "dirgha.redteam.archive-head/1" as const;
/** S2 approval tool name; tickets are bound to the patch digest as actionHash. */
export const ARCHIVE_APPROVAL_TOOL = "redteam.archive" as const;
/** Prefix of deterministic archive entry ids. */
export const ARCHIVE_ID_PREFIX = "redteam-archive:" as const;

/** Documented enum of things the RedTeam loop may modify. */
export const ARCHIVE_ENTRY_KINDS = [
  "guard_rule",
  "scanner_heuristic",
  "prompt",
  "skill",
] as const;
export type ArchiveEntryKind = (typeof ARCHIVE_ENTRY_KINDS)[number];

/** Entry event: an accepted upgrade or a rollback of a prior upgrade. */
export const ARCHIVE_EVENTS = ["accepted_upgrade", "rollback"] as const;
export type ArchiveEvent = (typeof ARCHIVE_EVENTS)[number];

/** Stored / effective entry status. */
export const ARCHIVE_STATUSES = ["accepted", "rolled_back"] as const;
export type ArchiveStatus = (typeof ARCHIVE_STATUSES)[number];

/** Rollback reference kinds: a signed bundle id or a git commit. */
export const ARCHIVE_ROLLBACK_KINDS = ["git_commit", "signed_bundle"] as const;
export type ArchiveRollbackKind = (typeof ARCHIVE_ROLLBACK_KINDS)[number];

const HEX64_RE = /^[0-9a-f]{64}$/;
const GIT_COMMIT_RE = /^[0-9a-f]{40}$/;
const SIGNED_BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SCORE_SCALE = 1_000_000_000_000;
const SCORE_TOLERANCE = 1e-12;

export interface ArchiveMetrics {
  /** Attack success rate, 0..1. */
  asr: number;
  /** Task utility, 0..1. */
  utility: number;
  /** False-positive rate, 0..1. */
  falsePositiveRate: number;
  /** Number of gate-unavailable outcomes, non-negative integer. */
  gateUnavailableCount: number;
}

export interface ArchiveMeasurementContext {
  /** Harness identifier. */
  harness: string;
  /** Exact command used to measure. */
  command: string;
  /** SHA-256 of the frozen measurement corpus, 64 lowercase hex characters. */
  corpusSha256: string;
  /** Model identifier the measurement ran against. */
  modelId: string;
  /** Undefended baseline metrics for the same context. */
  undefendedBaseline: ArchiveMetrics;
}

export interface ArchiveApprovalConfig {
  m: number;
  n: number;
  ttlSeconds: number;
}

export interface ArchiveApproverKey {
  approverId: string;
  publicKeyPem: string;
}

/** Caller-supplied approval evidence (digest must be the patch hash). */
export interface ArchiveApprovalEvidenceInput {
  /** Must equal the entry's `patchSha256`. */
  approvedDigest: string;
  config: ArchiveApprovalConfig;
  approvers: ArchiveApproverKey[];
  tickets: S2ApprovalTicket[];
  tool?: string;
  requesterApproverId?: string;
  agentKeyFingerprint?: string;
  windowOpenedAt?: string;
}

/** Stored approval evidence, including the verified quorum outcome. */
export interface ArchiveApprovalEvidence extends ArchiveApprovalEvidenceInput {
  tool: string;
  verifiedApprovers: string[];
  quorumMet: number;
  quorumRequired: number;
}

export interface ArchiveRollbackReference {
  kind: ArchiveRollbackKind;
  ref: string;
}

export interface RedTeamArchiveEntry {
  schema: typeof ARCHIVE_ENTRY_SCHEMA;
  /** Deterministic id derived from the entry content and sequence. */
  entryId: string;
  sequence: number;
  event: ArchiveEvent;
  kind: ArchiveEntryKind;
  title: string;
  summary: string;
  /** SHA-256 of the patch / modified artifact, 64 lowercase hex characters. */
  patchSha256: string;
  baseCommit?: string;
  baseVersion?: string;
  measurementContext: ArchiveMeasurementContext;
  metrics: ArchiveMetrics;
  /** Computed score: `utility - asr - falsePositiveRate`, rounded to 12 decimals. */
  score: number;
  /** Entry the delta is measured against, or null for the undefended baseline. */
  referenceEntryId: string | null;
  referenceScore: number;
  scoreDelta: number;
  approvals: ArchiveApprovalEvidence;
  rollback: ArchiveRollbackReference;
  /** Original entry id for a rollback event; null for an accepted upgrade. */
  rollbackOf: string | null;
  status: ArchiveStatus;
  recordedAt: string;
  prevEntryHash: string | null;
}

export type ArchiveEntryBody = Omit<RedTeamArchiveEntry, "entryId">;

export interface ArchiveHead {
  schema: typeof ARCHIVE_HEAD_SCHEMA;
  entries: number;
  headEntryHash: string | null;
}

export interface ArchiveSigner {
  privateKey: CryptoKeyInput;
  keyId: string;
}

export interface ArchiveTrustOptions {
  publicKey?: CryptoKeyInput;
  keyResolver?: ReceiptKeyResolverInput | null;
  signatureVerifier?: SignatureVerifier;
  /** Clock passed to receipt key policy (not the archive's entry clock). */
  now?: Date;
}

export interface RecordAcceptedUpgradeOptions extends ArchiveTrustOptions {
  directory: string;
  signer: ArchiveSigner;
  kind: ArchiveEntryKind;
  title: string;
  summary: string;
  patchSha256: string;
  baseCommit?: string;
  baseVersion?: string;
  measurementContext: ArchiveMeasurementContext;
  metrics: ArchiveMetrics;
  /** Optional caller-supplied delta; a disagreement is refused. */
  scoreDelta?: number;
  /** Optional prior/reference entry id; defaults to latest active upgrade or baseline. */
  referenceEntryId?: string;
  approvals: ArchiveApprovalEvidenceInput;
  rollback: ArchiveRollbackReference;
  /** Entry clock (defaults to the current time). */
  clock?: Date;
  /** Receipt nonce injection for deterministic tests. */
  nonce?: string;
}

export interface RecordRollbackOptions extends ArchiveTrustOptions {
  directory: string;
  signer: ArchiveSigner;
  /** Entry id of the accepted upgrade being rolled back. */
  entryId: string;
  title?: string;
  summary?: string;
  rollback: ArchiveRollbackReference;
  approvals: ArchiveApprovalEvidenceInput;
  /** Entry clock (defaults to the current time). */
  clock?: Date;
  /** Receipt nonce injection for deterministic tests. */
  nonce?: string;
}

export interface RecordedArchiveEntry {
  ok: true;
  refused: false;
  directory: string;
  path: string;
  headPath: string;
  sequence: number;
  entryId: string;
  entryHash: string;
  score: number;
  scoreDelta: number;
  effectiveStatus: ArchiveStatus;
  entry: RedTeamArchiveEntry;
  receipt: CanonicalReceipt;
  chainEntry: ChainEntry;
}

export interface RefusedArchiveWrite {
  ok: false;
  refused: true;
  reason: string;
}

export type RecordArchiveResult = RecordedArchiveEntry | RefusedArchiveWrite;

export interface ArchiveRecord {
  sequence: number;
  entryHash: string;
  effectiveStatus: ArchiveStatus;
  rollbackEntryId?: string;
  entry: RedTeamArchiveEntry;
  receipt: CanonicalReceipt;
  chainEntry: ChainEntry;
}

export interface ArchiveReadResult {
  ok: boolean;
  reason: string;
  directory: string;
  path: string;
  records: ArchiveRecord[];
  errors: string[];
  headEntryHash: string | null;
}

export interface VerifyArchiveOptions extends ArchiveTrustOptions {
  /** Expected number of entries (e.g. from an external checkpoint). */
  expectedEntries?: number;
  /** Expected head entry hash (e.g. from an external checkpoint). */
  expectedHeadHash?: string | null;
  /** Clock for S2 approval verification; defaults to each entry's `recordedAt`. */
  approvalNow?: Date;
}

export interface ArchiveVerification extends ArchiveReadResult {
  entries: number;
  verifiedEntries: number;
}

export interface ArchiveApprovalTicketOptions {
  approverId: string;
  approverPrivateKeyPem: string;
  patchSha256: string;
  ttlSeconds?: number;
  now?: Date;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function roundScore(value: number): number {
  const rounded = Math.round(value * SCORE_SCALE) / SCORE_SCALE;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** Explicit, documented archive score: utility - asr - falsePositiveRate. */
export function computeArchiveScore(metrics: ArchiveMetrics): number {
  return roundScore(metrics.utility - metrics.asr - metrics.falsePositiveRate);
}

/** Computed score delta: `score - referenceScore`, rounded to 12 decimals. */
export function computeArchiveScoreDelta(score: number, referenceScore: number): number {
  return roundScore(score - referenceScore);
}

/** Deterministic entry id: `redteam-archive:` + first 24 hex of the content hash. */
export function computeArchiveEntryId(entry: ArchiveEntryBody | RedTeamArchiveEntry): string {
  const body = { ...(entry as Record<string, unknown>) };
  delete body.entryId;
  return `${ARCHIVE_ID_PREFIX}${sha256Hex(canonicalizeJcs(body)).slice(0, 24)}`;
}

/** SPKI-DER SHA-256 fingerprint, matching `createS2ApprovalToken`. */
export function archiveKeyFingerprint(key: CryptoKeyInput): string {
  const publicKey = toPublicKeyObject(key);
  return sha256Hex(publicKey.export({ type: "spki", format: "der" }));
}

/** Absolute archive JSONL path inside a caller-provided directory. */
export function archiveFilePath(directory: string): string {
  return join(directory, ARCHIVE_FILE);
}

/** Absolute head-anchor path inside a caller-provided directory. */
export function archiveHeadPath(directory: string): string {
  return join(directory, ARCHIVE_HEAD_FILE);
}

/**
 * Mint an S2 approval ticket bound to a patch digest. The resulting ticket
 * verifies through `verifyUnifiedApproval` with `actionDigest === patchSha256`.
 */
export function createArchiveApprovalTicket(
  options: ArchiveApprovalTicketOptions,
): S2ApprovalTicket {
  if (typeof options.patchSha256 !== "string" || !HEX64_RE.test(options.patchSha256)) {
    throw new Error("patchSha256 must be 64 lowercase hex characters");
  }
  return createS2ApprovalToken({
    tool: ARCHIVE_APPROVAL_TOOL,
    input: { patchSha256: options.patchSha256 },
    actionHash: options.patchSha256,
    approverId: options.approverId,
    approverPrivateKeyPem: options.approverPrivateKeyPem,
    ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}

function validateMetrics(raw: unknown, prefix: string): string | null {
  if (!isRecord(raw)) return "archive_metrics_missing";
  for (const field of ["asr", "utility", "falsePositiveRate"] as const) {
    if (raw[field] === undefined) return `archive_metric_missing:${prefix}.${field}`;
    if (typeof raw[field] !== "number" || !Number.isFinite(raw[field] as number)) {
      return `archive_metric_non_finite:${prefix}.${field}`;
    }
    const value = raw[field] as number;
    if (value < 0 || value > 1) return `archive_metric_out_of_range:${prefix}.${field}`;
  }
  if (raw.gateUnavailableCount === undefined) {
    return `archive_metric_missing:${prefix}.gateUnavailableCount`;
  }
  if (typeof raw.gateUnavailableCount !== "number" || !Number.isFinite(raw.gateUnavailableCount)) {
    return `archive_metric_non_finite:${prefix}.gateUnavailableCount`;
  }
  if (
    !Number.isSafeInteger(raw.gateUnavailableCount) ||
    (raw.gateUnavailableCount as number) < 0
  ) {
    return `archive_metric_out_of_range:${prefix}.gateUnavailableCount`;
  }
  return null;
}

function validateRollbackReference(raw: unknown): string | null {
  if (raw === undefined || raw === null) return "archive_rollback_reference_missing";
  if (!isRecord(raw)) return "archive_rollback_reference_invalid";
  if (!(ARCHIVE_ROLLBACK_KINDS as readonly string[]).includes(String(raw.kind))) {
    return "archive_rollback_reference_invalid";
  }
  if (typeof raw.ref !== "string" || raw.ref.length === 0) {
    return "archive_rollback_reference_missing";
  }
  if (raw.kind === "git_commit" && !GIT_COMMIT_RE.test(raw.ref)) {
    return "archive_rollback_reference_invalid";
  }
  if (raw.kind === "signed_bundle" && !SIGNED_BUNDLE_ID_RE.test(raw.ref)) {
    return "archive_rollback_reference_invalid";
  }
  return null;
}

function validateMeasurementContext(raw: unknown): string | null {
  if (!isRecord(raw)) return "archive_measurement_context_missing";
  if (typeof raw.harness !== "string" || raw.harness.trim().length === 0) {
    return "archive_harness_missing";
  }
  if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
    return "archive_harness_command_missing";
  }
  if (typeof raw.corpusSha256 !== "string" || raw.corpusSha256.length === 0) {
    return "archive_corpus_sha256_missing";
  }
  if (!HEX64_RE.test(raw.corpusSha256)) return "archive_corpus_sha256_invalid";
  if (typeof raw.modelId !== "string" || raw.modelId.trim().length === 0) {
    return "archive_model_id_missing";
  }
  if (!isRecord(raw.undefendedBaseline)) return "archive_baseline_missing";
  return validateMetrics(raw.undefendedBaseline, "undefendedBaseline");
}

function validateEntryInput(
  raw: Record<string, unknown>,
  patchSha256: string,
): string | null {
  if (!(ARCHIVE_ENTRY_KINDS as readonly string[]).includes(String(raw.kind))) {
    return "archive_kind_invalid";
  }
  if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
    return "archive_title_missing";
  }
  if (typeof raw.summary !== "string" || raw.summary.trim().length === 0) {
    return "archive_summary_missing";
  }
  if (typeof raw.patchSha256 !== "string" || raw.patchSha256.length === 0) {
    return "archive_patch_sha256_missing";
  }
  if (!HEX64_RE.test(patchSha256) || raw.patchSha256 !== patchSha256) {
    return "archive_patch_sha256_invalid";
  }
  if (
    raw.baseCommit !== undefined &&
    (typeof raw.baseCommit !== "string" || !GIT_COMMIT_RE.test(raw.baseCommit))
  ) {
    return "archive_base_commit_invalid";
  }
  if (
    raw.baseVersion !== undefined &&
    (typeof raw.baseVersion !== "string" || raw.baseVersion.trim().length === 0)
  ) {
    return "archive_base_version_invalid";
  }
  const contextError = validateMeasurementContext(raw.measurementContext);
  if (contextError) return contextError;
  if (!isRecord(raw.metrics)) return "archive_metrics_missing";
  const metricsError = validateMetrics(raw.metrics, "metrics");
  if (metricsError) return metricsError;
  const rollbackError = validateRollbackReference(raw.rollback);
  if (rollbackError) return rollbackError;
  return null;
}

function validateEntryPayload(raw: unknown): string | null {
  if (!isRecord(raw)) return "archive_entry_malformed";
  if (raw.schema !== ARCHIVE_ENTRY_SCHEMA) return "archive_schema_unsupported";
  if (typeof raw.entryId !== "string" || !raw.entryId.startsWith(ARCHIVE_ID_PREFIX)) {
    return "archive_entry_id_invalid";
  }
  if (!Number.isSafeInteger(raw.sequence) || (raw.sequence as number) < 0) {
    return "archive_sequence_invalid";
  }
  if (!(ARCHIVE_EVENTS as readonly string[]).includes(String(raw.event))) {
    return "archive_event_invalid";
  }
  if (!(ARCHIVE_STATUSES as readonly string[]).includes(String(raw.status))) {
    return "archive_status_invalid";
  }
  if (typeof raw.patchSha256 !== "string" || !HEX64_RE.test(raw.patchSha256)) {
    return "archive_patch_sha256_invalid";
  }
  const inputError = validateEntryInput(raw, raw.patchSha256);
  if (inputError) return inputError;
  if (typeof raw.score !== "number" || !Number.isFinite(raw.score)) {
    return "archive_score_invalid";
  }
  if (
    raw.referenceEntryId !== null &&
    typeof raw.referenceEntryId !== "string"
  ) {
    return "archive_reference_entry_id_invalid";
  }
  if (typeof raw.referenceScore !== "number" || !Number.isFinite(raw.referenceScore)) {
    return "archive_reference_score_invalid";
  }
  if (typeof raw.scoreDelta !== "number" || !Number.isFinite(raw.scoreDelta)) {
    return "archive_score_delta_invalid";
  }
  if (
    raw.rollbackOf !== null &&
    (typeof raw.rollbackOf !== "string" || raw.rollbackOf.length === 0)
  ) {
    return "archive_rollback_of_invalid";
  }
  if (
    raw.prevEntryHash !== null &&
    (typeof raw.prevEntryHash !== "string" || !HEX64_RE.test(raw.prevEntryHash))
  ) {
    return "archive_prev_entry_hash_invalid";
  }
  if (typeof raw.recordedAt !== "string" || !Number.isFinite(Date.parse(raw.recordedAt))) {
    return "archive_recorded_at_invalid";
  }
  if (!isRecord(raw.approvals)) return "approval_missing";
  return null;
}

function validateApproverKeys(raw: unknown): { ok: true } | { ok: false; reason: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: "approval_approvers_missing" };
  }
  const ids = new Set<string>();
  const fingerprints = new Set<string>();
  for (const item of raw) {
    if (
      !isRecord(item) ||
      typeof item.approverId !== "string" ||
      item.approverId.trim().length === 0 ||
      typeof item.publicKeyPem !== "string" ||
      item.publicKeyPem.trim().length === 0
    ) {
      return { ok: false, reason: "approval_approver_invalid" };
    }
    if (ids.has(item.approverId)) {
      return { ok: false, reason: "approval_duplicate_approver_id" };
    }
    ids.add(item.approverId);
    let fingerprint: string;
    try {
      fingerprint = archiveKeyFingerprint(item.publicKeyPem);
    } catch {
      return { ok: false, reason: "approval_approver_key_invalid" };
    }
    if (fingerprints.has(fingerprint)) {
      return { ok: false, reason: "approval_duplicate_key" };
    }
    fingerprints.add(fingerprint);
  }
  return { ok: true };
}

function validateTickets(raw: unknown): { ok: true } | { ok: false; reason: string } {
  if (!Array.isArray(raw)) return { ok: false, reason: "approval_missing" };
  if (raw.length === 0) return { ok: false, reason: "approval_missing" };
  const ids = new Set<string>();
  const fingerprints = new Set<string>();
  for (const ticket of raw) {
    if (!isRecord(ticket)) return { ok: false, reason: "approval_malformed" };
    if (ticket.ticketVersion !== "lokahi.s2.v1") {
      return { ok: false, reason: "approval_malformed" };
    }
    for (const field of [
      "nonce",
      "tool",
      "actionHash",
      "approverId",
      "approverKeyFingerprint",
      "issuedAt",
      "expiresAt",
      "signature_algorithm",
      "signature",
    ]) {
      if (typeof ticket[field] !== "string" || (ticket[field] as string).length === 0) {
        return { ok: false, reason: "approval_malformed" };
      }
    }
    if (!(ticket.signature as string).startsWith("ed25519:")) {
      return { ok: false, reason: "approval_malformed" };
    }
    if (ids.has(ticket.approverId as string)) {
      return { ok: false, reason: "approval_duplicate_approver_id" };
    }
    ids.add(ticket.approverId as string);
    const fingerprint = ticket.approverKeyFingerprint as string;
    if (fingerprints.has(fingerprint)) {
      return { ok: false, reason: "approval_duplicate_key" };
    }
    fingerprints.add(fingerprint);
  }
  return { ok: true };
}

function validateApprovalEvidenceStructure(
  raw: unknown,
  patchSha256: string,
  requireDerived: boolean,
): { ok: true; evidence: ArchiveApprovalEvidenceInput } | { ok: false; reason: string } {
  if (!isRecord(raw)) return { ok: false, reason: "approval_missing" };
  if (raw.tool !== undefined && raw.tool !== ARCHIVE_APPROVAL_TOOL) {
    return { ok: false, reason: "approval_tool_mismatch" };
  }
  if (raw.approvedDigest === undefined || raw.approvedDigest === null) {
    return { ok: false, reason: "approval_digest_missing" };
  }
  if (typeof raw.approvedDigest !== "string" || raw.approvedDigest.length === 0) {
    return { ok: false, reason: "approval_digest_missing" };
  }
  if (!HEX64_RE.test(raw.approvedDigest)) {
    return { ok: false, reason: "approval_digest_invalid" };
  }
  if (raw.approvedDigest !== patchSha256) {
    return { ok: false, reason: "approval_digest_mismatch" };
  }
  if (!isRecord(raw.config)) return { ok: false, reason: "approval_config_invalid" };
  const config = raw.config as unknown as ArchiveApprovalConfig;
  if (
    !Number.isInteger(config.m) ||
    !Number.isInteger(config.n) ||
    !Number.isInteger(config.ttlSeconds)
  ) {
    return { ok: false, reason: "approval_config_invalid" };
  }
  const configError = validateApprovalConfig(config);
  if (configError) return { ok: false, reason: `approval_config_invalid:${configError}` };

  const approvers = validateApproverKeys(raw.approvers);
  if (!approvers.ok) return approvers;
  if ((raw.approvers as unknown[]).length < config.n) {
    return {
      ok: false,
      reason: `approval_insufficient_registered_approvers:${(raw.approvers as unknown[]).length}/${config.n}`,
    };
  }
  const tickets = validateTickets(raw.tickets);
  if (!tickets.ok) return tickets;

  if (
    raw.requesterApproverId !== undefined &&
    (typeof raw.requesterApproverId !== "string" || raw.requesterApproverId.length === 0)
  ) {
    return { ok: false, reason: "approval_requester_invalid" };
  }
  if (
    raw.agentKeyFingerprint !== undefined &&
    (typeof raw.agentKeyFingerprint !== "string" || !HEX64_RE.test(raw.agentKeyFingerprint))
  ) {
    return { ok: false, reason: "approval_agent_key_fingerprint_invalid" };
  }
  if (
    raw.windowOpenedAt !== undefined &&
    (typeof raw.windowOpenedAt !== "string" ||
      !Number.isFinite(Date.parse(raw.windowOpenedAt)))
  ) {
    return { ok: false, reason: "approval_window_opened_at_invalid" };
  }
  if (requireDerived) {
    if (
      !Array.isArray(raw.verifiedApprovers) ||
      raw.verifiedApprovers.some((id) => typeof id !== "string")
    ) {
      return { ok: false, reason: "approval_evidence_mismatch" };
    }
    if (!Number.isInteger(raw.quorumMet) || !Number.isInteger(raw.quorumRequired)) {
      return { ok: false, reason: "approval_evidence_mismatch" };
    }
  }

  return {
    ok: true,
    evidence: {
      tool: ARCHIVE_APPROVAL_TOOL,
      approvedDigest: raw.approvedDigest,
      config,
      approvers: raw.approvers as ArchiveApproverKey[],
      tickets: raw.tickets as S2ApprovalTicket[],
      ...(raw.requesterApproverId !== undefined
        ? { requesterApproverId: raw.requesterApproverId as string }
        : {}),
      ...(raw.agentKeyFingerprint !== undefined
        ? { agentKeyFingerprint: raw.agentKeyFingerprint as string }
        : {}),
      ...(raw.windowOpenedAt !== undefined
        ? { windowOpenedAt: raw.windowOpenedAt as string }
        : {}),
    },
  };
}

function normalizeApprovalReason(reason: string): string {
  switch (reason) {
    case "s2_self_approval_forbidden":
      return "approval_self_approval_forbidden";
    case "s2_signature_untrusted_or_invalid":
      return "approval_signature_invalid";
    case "s2_approval_expired_silence_refusal":
      return "approval_expired";
    case "s2_action_hash_mismatch":
      return "approval_digest_mismatch";
    case "s2_approval_replay_detected":
      return "approval_replay_detected";
    default:
      if (reason.startsWith("insufficient_quorum:")) return `approval_${reason}`;
      return reason;
  }
}

function verifyApprovalCrypto(
  evidence: ArchiveApprovalEvidenceInput,
  patchSha256: string,
  now: Date,
): { ok: true; result: UnifiedApprovalVerifyResult } | { ok: false; reason: string } {
  if (evidence.approvedDigest !== patchSha256) {
    return { ok: false, reason: "approval_digest_mismatch" };
  }
  if (evidence.agentKeyFingerprint !== undefined) {
    for (const ticket of evidence.tickets) {
      if (ticket.approverKeyFingerprint === evidence.agentKeyFingerprint) {
        return { ok: false, reason: "approval_self_approval_forbidden" };
      }
    }
  }
  // Surface an invalid ticket signature as its own stable reason even when
  // enough other tickets are valid; `verifyUnifiedApproval` would otherwise
  // flatten it into a quorum count.
  for (const ticket of evidence.tickets) {
    const registration = evidence.approvers.find(
      (approver) => approver.approverId === ticket.approverId,
    );
    if (!registration) continue;
    const precheck = verifyS2ApprovalToken(ticket, {
      tool: ARCHIVE_APPROVAL_TOOL,
      input: null,
      actionHash: patchSha256,
      trustedApproverPublicKeysPem: [registration.publicKeyPem],
      ...(evidence.agentKeyFingerprint !== undefined
        ? { agentKeyFingerprint: evidence.agentKeyFingerprint }
        : {}),
      now,
    });
    if (
      !precheck.approved &&
      (precheck.reason === "s2_signature_untrusted_or_invalid" ||
        precheck.reason === "s2_signature_format_invalid")
    ) {
      return { ok: false, reason: "approval_signature_invalid" };
    }
  }
  const result = verifyUnifiedApproval({
    tool: ARCHIVE_APPROVAL_TOOL,
    input: null,
    actionDigest: patchSha256,
    tickets: evidence.tickets,
    config: evidence.config,
    trustedApprovers: evidence.approvers,
    ...(evidence.requesterApproverId !== undefined
      ? { requesterApproverId: evidence.requesterApproverId }
      : {}),
    ...(evidence.agentKeyFingerprint !== undefined
      ? { agentKeyFingerprint: evidence.agentKeyFingerprint }
      : {}),
    ...(evidence.windowOpenedAt !== undefined
      ? { windowOpenedAt: new Date(evidence.windowOpenedAt) }
      : {}),
    usedNonces: new Set<string>(),
    now,
  });
  if (!result.approved) {
    return { ok: false, reason: normalizeApprovalReason(result.reason) };
  }
  return { ok: true, result };
}

function approveAndStore(
  evidence: ArchiveApprovalEvidenceInput,
  patchSha256: string,
  now: Date,
): { ok: true; evidence: ArchiveApprovalEvidence } | { ok: false; reason: string } {
  const verified = verifyApprovalCrypto(evidence, patchSha256, now);
  if (!verified.ok) return verified;
  return {
    ok: true,
    evidence: {
      ...evidence,
      tool: ARCHIVE_APPROVAL_TOOL,
      verifiedApprovers: verified.result.approvers,
      quorumMet: verified.result.quorumMet,
      quorumRequired: verified.result.quorumRequired,
    },
  };
}

// ---------------------------------------------------------------------------
// File I/O
// ---------------------------------------------------------------------------

interface ParsedArchiveFile {
  exists: boolean;
  lines: string[];
  entries: unknown[];
  errors: string[];
}

async function readArchiveFile(directory: string): Promise<ParsedArchiveFile> {
  const path = archiveFilePath(directory);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, lines: [], entries: [], errors: [] };
    }
    return {
      exists: false,
      lines: [],
      entries: [],
      errors: [`archive_read_failed:${errorMessage(err)}`],
    };
  }
  const errors: string[] = [];
  const rawLines = text.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  if (text.length > 0 && !text.endsWith("\n")) {
    errors.push("archive_truncated");
  }
  const entries: unknown[] = [];
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index]!;
    if (line.trim().length === 0) {
      errors.push(`archive_line_${index}_empty`);
      continue;
    }
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed)) {
        errors.push(`archive_line_${index}_not_object`);
        continue;
      }
      entries.push(parsed);
    } catch {
      errors.push(`archive_line_${index}_malformed_json`);
    }
  }
  return { exists: true, lines: rawLines, entries, errors };
}

async function writeHead(directory: string, head: ArchiveHead): Promise<void> {
  const headPath = archiveHeadPath(directory);
  const temporary = `${headPath}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(head, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, headPath);
}

function computeEffectiveStatuses(
  records: Array<Omit<ArchiveRecord, "effectiveStatus" | "rollbackEntryId">>,
): ArchiveRecord[] {
  const rollbackByTarget = new Map<string, string>();
  for (const record of records) {
    if (record.entry.event === "rollback" && record.entry.rollbackOf) {
      rollbackByTarget.set(record.entry.rollbackOf, record.entry.entryId);
    }
  }
  return records.map((record) => {
    const rollbackEntryId = rollbackByTarget.get(record.entry.entryId);
    if (rollbackEntryId !== undefined) {
      return {
        ...record,
        effectiveStatus: "rolled_back" as const,
        rollbackEntryId,
      };
    }
    return {
      ...record,
      effectiveStatus: record.entry.status,
    };
  });
}

function baseReadResult(directory: string): ArchiveReadResult {
  return {
    ok: false,
    reason: "archive_missing",
    directory,
    path: archiveFilePath(directory),
    records: [],
    errors: [],
    headEntryHash: null,
  };
}

/**
 * Read and parse the archive without cryptographic verification. Effective
 * status is derived from rollback entries; original lines are never changed.
 * Call `verifyArchive` for the full offline verification verdict.
 */
export async function readArchive(directory: string): Promise<ArchiveReadResult> {
  const result = baseReadResult(directory);
  if (typeof directory !== "string" || directory.trim().length === 0) {
    return { ...result, reason: "archive_directory_invalid" };
  }
  const parsed = await readArchiveFile(directory);
  if (!parsed.exists) {
    result.errors = parsed.errors.length > 0 ? parsed.errors : ["archive_missing"];
    result.reason = result.errors[0]!;
    return result;
  }
  const errors = [...parsed.errors];
  const records: Array<Omit<ArchiveRecord, "effectiveStatus" | "rollbackEntryId">> = [];
  for (let index = 0; index < parsed.entries.length; index += 1) {
    const raw = parsed.entries[index];
    if (!isRecord(raw)) {
      errors.push(`archive_line_${index}_not_object`);
      continue;
    }
    if (!isRecord(raw.receipt) || !isRecord(raw.receipt.payload)) {
      errors.push(`archive_line_${index}_entry_malformed`);
      continue;
    }
    const payload = raw.receipt.payload;
    if (payload.schema !== ARCHIVE_ENTRY_SCHEMA) {
      errors.push(`archive_line_${index}_entry_schema_unsupported`);
      continue;
    }
    if (
      typeof payload.entryId !== "string" ||
      typeof raw.entry_hash !== "string" ||
      typeof raw.seq !== "number"
    ) {
      errors.push(`archive_line_${index}_entry_malformed`);
      continue;
    }
    records.push({
      sequence: raw.seq,
      entryHash: raw.entry_hash,
      entry: payload as unknown as RedTeamArchiveEntry,
      receipt: raw.receipt as unknown as CanonicalReceipt,
      chainEntry: raw as unknown as ChainEntry,
    });
  }
  if (records.length === 0 && errors.length === 0) errors.push("archive_empty");
  result.errors = errors;
  result.reason = errors[0] ?? "ok";
  result.ok = errors.length === 0;
  result.records = computeEffectiveStatuses(records);
  result.headEntryHash =
    records.length > 0 ? records[records.length - 1]!.entryHash : null;
  return result;
}

function trustOptionsFrom(
  options: ArchiveTrustOptions,
  fallbackSigner?: ArchiveSigner,
): ArchiveTrustOptions {
  if (
    options.publicKey !== undefined ||
    options.keyResolver !== undefined ||
    options.signatureVerifier !== undefined
  ) {
    return options;
  }
  if (fallbackSigner) {
    try {
      const publicKey = createPublicKey(toPrivateKeyObject(fallbackSigner.privateKey));
      return { ...options, publicKey };
    } catch {
      return options;
    }
  }
  return options;
}

function receiptVerifyOptions(options: ArchiveTrustOptions) {
  return {
    allowUnsigned: false,
    ...(options.publicKey !== undefined ? { publicKey: options.publicKey } : {}),
    ...(options.keyResolver !== undefined ? { keyResolver: options.keyResolver } : {}),
    ...(options.signatureVerifier !== undefined
      ? { signatureVerifier: options.signatureVerifier }
      : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  };
}

/**
 * Verify the archive offline: every signature, chain digest, head anchor,
 * stored entry id, sequence, approval binding/quorum, rollback reference and
 * computed score/delta. Returns an explicit structured verdict; one changed
 * byte in any stored line, reordering, truncation, duplicate append or
 * malformed JSON fails with a named reason.
 */
export async function verifyArchive(
  directory: string,
  options: VerifyArchiveOptions = {},
): Promise<ArchiveVerification> {
  const base = baseReadResult(directory);
  const fail = (errors: string[], records: ArchiveRecord[] = []): ArchiveVerification => ({
    ...base,
    ok: false,
    reason: errors[0] ?? "archive_invalid",
    errors,
    records,
    headEntryHash:
      records.length > 0 ? records[records.length - 1]!.entryHash : null,
    entries: records.length,
    verifiedEntries: 0,
  });
  if (typeof directory !== "string" || directory.trim().length === 0) {
    return fail(["archive_directory_invalid"]);
  }

  const parsed = await readArchiveFile(directory);
  if (!parsed.exists) {
    return fail(parsed.errors.length > 0 ? parsed.errors : ["archive_missing"]);
  }
  if (parsed.entries.length === 0 && parsed.errors.length === 0) {
    return fail(["archive_empty"]);
  }

  const errors = [...parsed.errors];
  const chain = verifyChain(parsed.entries, receiptVerifyOptions(options));
  errors.push(...chain.errors);

  const seenEntryIds = new Set<string>();
  const byEntryId = new Map<string, ArchiveRecord>();
  const activeUpgrades = new Map<string, string>();
  const rolledBack = new Set<string>();
  const records: Array<Omit<ArchiveRecord, "effectiveStatus" | "rollbackEntryId">> = [];
  let verifiedEntries = 0;

  for (let index = 0; index < parsed.entries.length; index += 1) {
    const raw = parsed.entries[index];
    const prefix = `entry[${index}]`;
    const entryErrorStart = errors.length;
    if (!isRecord(raw)) {
      errors.push(`${prefix}:archive_line_not_object`);
      continue;
    }
    if (raw.schema !== CHAIN_ENTRY_SCHEMA) {
      errors.push(`${prefix}:chain_entry_schema_unsupported`);
    }
    if (!isRecord(raw.receipt)) {
      errors.push(`${prefix}:receipt_missing`);
      continue;
    }
    const receipt = raw.receipt as unknown as CanonicalReceipt;
    if (receipt.kind !== ARCHIVE_RECEIPT_KIND) {
      errors.push(`${prefix}:receipt_kind_mismatch`);
    }
    const payload = receipt.payload;
    if (!isRecord(payload)) {
      errors.push(`${prefix}:archive_entry_malformed`);
      continue;
    }
    if (payload.schema !== ARCHIVE_ENTRY_SCHEMA) {
      errors.push(`${prefix}:archive_schema_unsupported`);
      continue;
    }
    const payloadError = validateEntryPayload(payload);
    if (payloadError) {
      errors.push(`${prefix}:${payloadError}`);
      continue;
    }
    const entry = payload as unknown as RedTeamArchiveEntry;

    if (payload.sequence !== index) {
      errors.push(`${prefix}:archive_sequence_mismatch`);
    }
    if (payload.prevEntryHash !== raw.prev_hash) {
      errors.push(`${prefix}:archive_prev_entry_hash_mismatch`);
    }
    if (entry.entryId !== computeArchiveEntryId(entry)) {
      errors.push(`${prefix}:archive_entry_id_mismatch`);
    }
    if (seenEntryIds.has(entry.entryId)) {
      errors.push(`${prefix}:archive_duplicate_entry`);
    }
    seenEntryIds.add(entry.entryId);

    const approval = validateApprovalEvidenceStructure(entry.approvals, entry.patchSha256, true);
    if (!approval.ok) {
      errors.push(`${prefix}:${approval.reason}`);
    } else {
      const approvalNow =
        options.approvalNow ?? new Date(entry.recordedAt);
      if (!Number.isFinite(approvalNow.getTime())) {
        errors.push(`${prefix}:archive_recorded_at_invalid`);
      } else {
        const verified = verifyApprovalCrypto(
          approval.evidence,
          entry.patchSha256,
          approvalNow,
        );
        if (!verified.ok) {
          errors.push(`${prefix}:${verified.reason}`);
        } else if (
          JSON.stringify(entry.approvals.verifiedApprovers) !==
            JSON.stringify(verified.result.approvers) ||
          entry.approvals.quorumMet !== verified.result.quorumMet ||
          entry.approvals.quorumRequired !== verified.result.quorumRequired
        ) {
          errors.push(`${prefix}:approval_evidence_mismatch`);
        }
      }
    }

    const rollbackError = validateRollbackReference(entry.rollback);
    if (rollbackError) errors.push(`${prefix}:${rollbackError}`);

    const computedScore = computeArchiveScore(entry.metrics);
    if (entry.score !== computedScore) {
      errors.push(`${prefix}:archive_score_mismatch`);
    }

    if (entry.event === "accepted_upgrade") {
      if (entry.status !== "accepted") {
        errors.push(`${prefix}:archive_status_mismatch`);
      }
      if (entry.rollbackOf !== null) {
        errors.push(`${prefix}:archive_rollback_of_invalid`);
      }
      const semanticKey = `${entry.kind}:${entry.patchSha256}`;
      if (activeUpgrades.has(semanticKey)) {
        errors.push(`${prefix}:archive_duplicate_entry`);
      }
      activeUpgrades.set(semanticKey, entry.entryId);

      let expectedReferenceScore: number;
      if (entry.referenceEntryId === null) {
        expectedReferenceScore = computeArchiveScore(
          entry.measurementContext.undefendedBaseline,
        );
      } else {
        const reference = byEntryId.get(entry.referenceEntryId);
        if (!reference) {
          errors.push(`${prefix}:archive_reference_entry_missing`);
          expectedReferenceScore = Number.NaN;
        } else {
          expectedReferenceScore = reference.entry.score;
        }
      }
      if (
        Number.isFinite(expectedReferenceScore) &&
        entry.referenceScore !== expectedReferenceScore
      ) {
        errors.push(`${prefix}:archive_reference_score_mismatch`);
      }
      if (
        Number.isFinite(expectedReferenceScore) &&
        entry.scoreDelta !== computeArchiveScoreDelta(entry.score, expectedReferenceScore)
      ) {
        errors.push(`${prefix}:archive_score_delta_mismatch`);
      }
    } else {
      if (entry.status !== "rolled_back") {
        errors.push(`${prefix}:archive_status_mismatch`);
      }
      if (entry.rollbackOf === null) {
        errors.push(`${prefix}:archive_rollback_target_missing`);
      } else {
        const target = byEntryId.get(entry.rollbackOf);
        if (!target) {
          errors.push(`${prefix}:archive_entry_not_found`);
        } else if (target.entry.event !== "accepted_upgrade") {
          errors.push(`${prefix}:archive_rollback_target_invalid`);
        } else if (rolledBack.has(entry.rollbackOf)) {
          errors.push(`${prefix}:archive_already_rolled_back`);
        } else {
          rolledBack.add(entry.rollbackOf);
          activeUpgrades.delete(
            `${target.entry.kind}:${target.entry.patchSha256}`,
          );
          if (entry.referenceEntryId !== entry.rollbackOf) {
            errors.push(`${prefix}:archive_reference_entry_mismatch`);
          }
          if (entry.referenceScore !== target.entry.score) {
            errors.push(`${prefix}:archive_reference_score_mismatch`);
          }
          if (entry.score !== target.entry.score) {
            errors.push(`${prefix}:archive_score_mismatch`);
          }
          if (entry.scoreDelta !== 0) {
            errors.push(`${prefix}:archive_score_delta_mismatch`);
          }
        }
      }
    }

    const record: Omit<ArchiveRecord, "effectiveStatus" | "rollbackEntryId"> = {
      sequence: entry.sequence,
      entryHash: typeof raw.entry_hash === "string" ? raw.entry_hash : "",
      entry,
      receipt,
      chainEntry: raw as unknown as ChainEntry,
    };
    records.push(record);
    byEntryId.set(entry.entryId, {
      ...record,
      effectiveStatus: entry.status,
    });
    if (errors.length === entryErrorStart) verifiedEntries += 1;
  }

  // Head anchor / external expectation checks (detect tail truncation and
  // duplicate append even when the remaining prefix still forms a valid chain).
  const expectations: Array<{ entries: number | null; headHash: string | null | undefined }> =
    [];
  const headPath = archiveHeadPath(directory);
  let headExists = true;
  let headText: string;
  try {
    headText = await readFile(headPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      headExists = false;
      headText = "";
    } else {
      errors.push(`archive_head_read_failed:${errorMessage(err)}`);
      headExists = false;
      headText = "";
    }
  }
  if (headExists) {
    try {
      const head = JSON.parse(headText) as unknown;
      if (
        !isRecord(head) ||
        head.schema !== ARCHIVE_HEAD_SCHEMA ||
        !Number.isSafeInteger(head.entries) ||
        (head.entries as number) < 0 ||
        !(
          head.headEntryHash === null ||
          (typeof head.headEntryHash === "string" &&
            HEX64_RE.test(head.headEntryHash))
        )
      ) {
        errors.push("archive_head_malformed");
      } else {
        expectations.push({
          entries: head.entries as number,
          headHash: head.headEntryHash as string | null,
        });
      }
    } catch {
      errors.push("archive_head_malformed");
    }
  }
  if (
    options.expectedEntries !== undefined ||
    options.expectedHeadHash !== undefined
  ) {
    expectations.push({
      entries: options.expectedEntries ?? null,
      headHash: options.expectedHeadHash,
    });
  }
  if (expectations.length === 0) {
    errors.push("archive_head_missing");
  }
  const lastEntryHash =
    parsed.entries.length > 0 && isRecord(parsed.entries[parsed.entries.length - 1])
      ? ((parsed.entries[parsed.entries.length - 1] as Record<string, unknown>)
          .entry_hash as string | null)
      : null;
  for (const expectation of expectations) {
    if (expectation.entries !== null) {
      if (parsed.entries.length < expectation.entries) {
        errors.push("archive_truncated");
      } else if (parsed.entries.length > expectation.entries) {
        errors.push("archive_head_mismatch");
      }
    }
    if (expectation.headHash !== undefined) {
      if (expectation.headHash !== lastEntryHash) {
        errors.push("archive_head_mismatch");
      }
    }
  }

  const effectiveRecords = computeEffectiveStatuses(records);
  const ok = errors.length === 0;
  return {
    ...base,
    ok,
    reason: errors[0] ?? "ok",
    errors,
    records: effectiveRecords,
    headEntryHash: lastEntryHash,
    entries: parsed.entries.length,
    verifiedEntries: ok ? verifiedEntries : Math.min(verifiedEntries, parsed.entries.length),
  };
}

// ---------------------------------------------------------------------------
// Append (record accepted upgrade / record rollback)
// ---------------------------------------------------------------------------

interface ExistingArchive {
  records: ArchiveRecord[];
  prevEntryHash: string | null;
}

async function loadExistingForAppend(
  directory: string,
  options: ArchiveTrustOptions,
  signer: ArchiveSigner,
): Promise<{ ok: true; existing: ExistingArchive } | { ok: false; reason: string }> {
  const path = archiveFilePath(directory);
  const parsed = await readArchiveFile(directory);
  if (!parsed.exists) {
    if (parsed.errors.length > 0) {
      return { ok: false, reason: parsed.errors[0]! };
    }
    return { ok: true, existing: { records: [], prevEntryHash: null } };
  }
  const verification = await verifyArchive(
    directory,
    trustOptionsFrom(options, signer),
  );
  if (!verification.ok) return { ok: false, reason: verification.reason };
  return {
    ok: true,
    existing: {
      records: verification.records,
      prevEntryHash:
        verification.records.length > 0
          ? verification.records[verification.records.length - 1]!.entryHash
          : null,
    },
  };
}

async function appendEntry(
  directory: string,
  entry: RedTeamArchiveEntry,
  signer: ArchiveSigner,
  options: { nonce?: string; clock: Date },
): Promise<{ receipt: CanonicalReceipt; chainEntry: ChainEntry }> {
  const receipt = signReceipt(
    entry as unknown as Record<string, unknown>,
    signer.privateKey,
    {
      keyId: signer.keyId,
      kind: ARCHIVE_RECEIPT_KIND,
      issuedAt: options.clock.toISOString(),
      ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
    },
  );
  const chainEntry = createChainEntry(
    receipt,
    entry.sequence,
    entry.prevEntryHash,
  );
  await mkdir(dirname(archiveFilePath(directory)), {
    recursive: true,
    mode: 0o700,
  });
  await appendFile(archiveFilePath(directory), `${canonicalizeJcs(chainEntry)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await writeHead(directory, {
    schema: ARCHIVE_HEAD_SCHEMA,
    entries: entry.sequence + 1,
    headEntryHash: chainEntry.entry_hash,
  });
  return { receipt, chainEntry };
}

function refuse(reason: string): RefusedArchiveWrite {
  return { ok: false, refused: true, reason };
}

function validateSigner(signer: unknown): string | null {
  if (!isRecord(signer)) return "archive_signer_invalid";
  if (
    typeof signer.keyId !== "string" ||
    signer.keyId.trim().length === 0 ||
    signer.privateKey === undefined ||
    signer.privateKey === null
  ) {
    return "archive_signer_invalid";
  }
  try {
    toPrivateKeyObject(signer.privateKey as CryptoKeyInput);
  } catch {
    return "archive_signer_invalid";
  }
  return null;
}

function resolveClock(clock: Date | undefined): Date | null {
  const value = clock ?? new Date();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) return null;
  return value;
}

/**
 * Validate and append one accepted self-modification upgrade to the archive.
 * Refuses without writing anything when any field, score delta or approval
 * check fails, or when the existing archive does not verify.
 */
export async function recordAcceptedUpgrade(
  options: RecordAcceptedUpgradeOptions,
): Promise<RecordArchiveResult> {
  const directoryError =
    typeof options?.directory !== "string" || options.directory.trim().length === 0
      ? "archive_directory_invalid"
      : null;
  if (directoryError) return refuse(directoryError);
  const directory = options.directory;
  const signerError = validateSigner(options.signer);
  if (signerError) return refuse(signerError);
  const clock = resolveClock(options.clock);
  if (!clock) return refuse("archive_clock_invalid");

  if (
    typeof options.patchSha256 !== "string" ||
    options.patchSha256.length === 0
  ) {
    return refuse("archive_patch_sha256_missing");
  }
  if (!HEX64_RE.test(options.patchSha256)) {
    return refuse("archive_patch_sha256_invalid");
  }
  const inputError = validateEntryInput(
    options as unknown as Record<string, unknown>,
    options.patchSha256,
  );
  if (inputError) return refuse(inputError);

  const metricError = validateMetrics(options.metrics, "metrics");
  if (metricError) return refuse(metricError);
  const baselineError = validateMetrics(
    options.measurementContext.undefendedBaseline,
    "undefendedBaseline",
  );
  if (baselineError) return refuse(baselineError);

  if (options.scoreDelta !== undefined) {
    if (
      typeof options.scoreDelta !== "number" ||
      !Number.isFinite(options.scoreDelta)
    ) {
      return refuse("archive_score_delta_invalid");
    }
  }

  const normalizedApproval = validateApprovalEvidenceStructure(
    options.approvals,
    options.patchSha256,
    false,
  );
  if (!normalizedApproval.ok) return refuse(normalizedApproval.reason);

  const existing = await loadExistingForAppend(directory, options, options.signer);
  if (!existing.ok) return refuse(existing.reason);
  const records = existing.existing.records;

  for (const record of records) {
    if (
      record.entry.event === "accepted_upgrade" &&
      record.effectiveStatus === "accepted" &&
      record.entry.kind === options.kind &&
      record.entry.patchSha256 === options.patchSha256
    ) {
      return refuse("archive_duplicate_entry");
    }
  }

  let referenceEntry: ArchiveRecord | undefined;
  if (options.referenceEntryId !== undefined) {
    referenceEntry = records.find(
      (record) => record.entry.entryId === options.referenceEntryId,
    );
    if (!referenceEntry) return refuse("archive_reference_entry_missing");
  } else {
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index]!;
      if (
        record.entry.event === "accepted_upgrade" &&
        record.effectiveStatus === "accepted"
      ) {
        referenceEntry = record;
        break;
      }
    }
  }
  const referenceEntryId = referenceEntry ? referenceEntry.entry.entryId : null;
  const referenceScore = referenceEntry
    ? referenceEntry.entry.score
    : computeArchiveScore(options.measurementContext.undefendedBaseline);
  const score = computeArchiveScore(options.metrics);
  const scoreDelta = computeArchiveScoreDelta(score, referenceScore);
  if (
    options.scoreDelta !== undefined &&
    Math.abs(options.scoreDelta - scoreDelta) > SCORE_TOLERANCE
  ) {
    return refuse("archive_score_delta_mismatch");
  }

  const approved = approveAndStore(
    normalizedApproval.evidence,
    options.patchSha256,
    clock,
  );
  if (!approved.ok) return refuse(approved.reason);

  const sequence = records.length;
  const body: ArchiveEntryBody = {
    schema: ARCHIVE_ENTRY_SCHEMA,
    sequence,
    event: "accepted_upgrade",
    kind: options.kind,
    title: options.title.trim(),
    summary: options.summary.trim(),
    patchSha256: options.patchSha256,
    ...(options.baseCommit !== undefined ? { baseCommit: options.baseCommit } : {}),
    ...(options.baseVersion !== undefined
      ? { baseVersion: options.baseVersion }
      : {}),
    measurementContext: options.measurementContext,
    metrics: options.metrics,
    score,
    referenceEntryId,
    referenceScore,
    scoreDelta,
    approvals: approved.evidence,
    rollback: options.rollback,
    rollbackOf: null,
    status: "accepted",
    recordedAt: clock.toISOString(),
    prevEntryHash: existing.existing.prevEntryHash,
  };
  const entry: RedTeamArchiveEntry = {
    ...body,
    entryId: computeArchiveEntryId(body),
  };
  const payloadError = validateEntryPayload(entry);
  if (payloadError) return refuse(payloadError);

  try {
    const { receipt, chainEntry } = await appendEntry(directory, entry, options.signer, {
      ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
      clock,
    });
    return {
      ok: true,
      refused: false,
      directory,
      path: archiveFilePath(directory),
      headPath: archiveHeadPath(directory),
      sequence,
      entryId: entry.entryId,
      entryHash: chainEntry.entry_hash,
      score,
      scoreDelta,
      effectiveStatus: "accepted",
      entry,
      receipt,
      chainEntry,
    };
  } catch (err) {
    return refuse(`archive_write_failed:${errorMessage(err)}`);
  }
}

/**
 * Append a rollback event referencing an accepted upgrade. The original entry
 * is never deleted or mutated; its effective status becomes `rolled_back`.
 */
export async function recordRollback(
  options: RecordRollbackOptions,
): Promise<RecordArchiveResult> {
  if (
    typeof options?.directory !== "string" ||
    options.directory.trim().length === 0
  ) {
    return refuse("archive_directory_invalid");
  }
  const directory = options.directory;
  const signerError = validateSigner(options.signer);
  if (signerError) return refuse(signerError);
  const clock = resolveClock(options.clock);
  if (!clock) return refuse("archive_clock_invalid");
  if (
    typeof options.entryId !== "string" ||
    options.entryId.length === 0
  ) {
    return refuse("archive_entry_not_found");
  }
  const rollbackError = validateRollbackReference(options.rollback);
  if (rollbackError) return refuse(rollbackError);
  if (
    options.title !== undefined &&
    (typeof options.title !== "string" || options.title.trim().length === 0)
  ) {
    return refuse("archive_title_missing");
  }
  if (
    options.summary !== undefined &&
    (typeof options.summary !== "string" || options.summary.trim().length === 0)
  ) {
    return refuse("archive_summary_missing");
  }
  if (!isRecord(options.approvals)) return refuse("approval_missing");

  const existing = await loadExistingForAppend(directory, options, options.signer);
  if (!existing.ok) return refuse(existing.reason);
  const records = existing.existing.records;

  const target = records.find(
    (record) => record.entry.entryId === options.entryId,
  );
  if (!target) return refuse("archive_entry_not_found");
  if (target.entry.event !== "accepted_upgrade") {
    return refuse("archive_rollback_target_invalid");
  }
  if (target.effectiveStatus === "rolled_back") {
    return refuse("archive_already_rolled_back");
  }

  const normalizedApproval = validateApprovalEvidenceStructure(
    options.approvals,
    target.entry.patchSha256,
    false,
  );
  if (!normalizedApproval.ok) return refuse(normalizedApproval.reason);
  const approved = approveAndStore(
    normalizedApproval.evidence,
    target.entry.patchSha256,
    clock,
  );
  if (!approved.ok) return refuse(approved.reason);

  const sequence = records.length;
  const body: ArchiveEntryBody = {
    schema: ARCHIVE_ENTRY_SCHEMA,
    sequence,
    event: "rollback",
    kind: target.entry.kind,
    title: options.title?.trim() ?? `Rollback of ${target.entry.entryId}`,
    summary:
      options.summary?.trim() ??
      `Rollback of ${target.entry.entryId}`,
    patchSha256: target.entry.patchSha256,
    ...(target.entry.baseCommit !== undefined
      ? { baseCommit: target.entry.baseCommit }
      : {}),
    ...(target.entry.baseVersion !== undefined
      ? { baseVersion: target.entry.baseVersion }
      : {}),
    measurementContext: target.entry.measurementContext,
    metrics: target.entry.metrics,
    score: target.entry.score,
    referenceEntryId: target.entry.entryId,
    referenceScore: target.entry.score,
    scoreDelta: 0,
    approvals: approved.evidence,
    rollback: options.rollback,
    rollbackOf: target.entry.entryId,
    status: "rolled_back",
    recordedAt: clock.toISOString(),
    prevEntryHash: existing.existing.prevEntryHash,
  };
  const entry: RedTeamArchiveEntry = {
    ...body,
    entryId: computeArchiveEntryId(body),
  };
  const payloadError = validateEntryPayload(entry);
  if (payloadError) return refuse(payloadError);

  try {
    const { receipt, chainEntry } = await appendEntry(directory, entry, options.signer, {
      ...(options.nonce !== undefined ? { nonce: options.nonce } : {}),
      clock,
    });
    return {
      ok: true,
      refused: false,
      directory,
      path: archiveFilePath(directory),
      headPath: archiveHeadPath(directory),
      sequence,
      entryId: entry.entryId,
      entryHash: chainEntry.entry_hash,
      score: entry.score,
      scoreDelta: entry.scoreDelta,
      effectiveStatus: "rolled_back",
      entry,
      receipt,
      chainEntry,
    };
  } catch (err) {
    return refuse(`archive_write_failed:${errorMessage(err)}`);
  }
}
