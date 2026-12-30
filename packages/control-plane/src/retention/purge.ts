/**
 * Workspace TTL purge engine.
 *
 * A purge removes tenant rows whose `created_at` is at or before the policy
 * cutoff for their table: traces, evidence bundles, run records, scans and
 * desktop evidence. It never runs while a legal hold is active, deletes in
 * bounded batches, journals every batch in `retention_journal`, and writes a
 * signed `deletion_receipt` (digest + Ed25519 signature when a workspace key
 * is available) that an admin can list and verify afterwards.
 *
 * Restore-expiry handling: a receipt records `restoreExpiryAt` — the date the
 * deployment's backups that predate the purge are expected to have expired.
 * Running the same engine against a restored copy (`source: "restored_backup"`)
 * removes the resurrected rows and records a second receipt, so the deletion
 * is provable on both primary storage and a restored backup.
 */

import type { AppConfig } from "../config.ts";
import type { Repository, WorkspacePurgeTable } from "../db/repository.ts";
import { ApiError } from "../http/errors.ts";
import { canonicalizeJcs, newId, sha256Hex, signCanonical, verifyCanonical } from "../lib/crypto.ts";
import { loadPrivateKey } from "../policies/keys.ts";
import type { DeletionReceiptRow } from "../types.ts";
import {
  RETENTION_POLICY_DAY_MS,
  resolveWorkspaceRetentionPolicy,
  type WorkspaceRetentionPolicy,
} from "./policy.ts";

export const DELETION_RECEIPT_SCHEMA = "dirgha.deletion-receipt.v1" as const;

const MAX_BATCHES_PER_TABLE = 10_000;

interface PurgeTableSpec {
  table: WorkspacePurgeTable;
  field: keyof Pick<
    WorkspaceRetentionPolicy,
    | "traceRetentionDays"
    | "evidenceRetentionDays"
    | "runRetentionDays"
    | "scanRetentionDays"
    | "desktopRetentionDays"
  >;
}

const PURGE_TABLES: PurgeTableSpec[] = [
  { table: "traces", field: "traceRetentionDays" },
  { table: "evidence_bundles", field: "evidenceRetentionDays" },
  { table: "run_records", field: "runRetentionDays" },
  { table: "scans", field: "scanRetentionDays" },
  { table: "desktop_evidence", field: "desktopRetentionDays" },
];

export type PurgeCutoffs = Record<WorkspacePurgeTable, string | null>;

/**
 * Tables whose deleted-row counts appear in a receipt. `run_shares` and
 * `run_comments` are removed with their run record and counted explicitly so
 * the receipt never understates a cascade.
 */
export type PurgeCountTable = WorkspacePurgeTable | "run_shares" | "run_comments";

export function computePurgeCutoffs(policy: WorkspaceRetentionPolicy, now: Date): PurgeCutoffs {
  const cutoffs = {} as PurgeCutoffs;
  for (const spec of PURGE_TABLES) {
    const days = policy[spec.field];
    cutoffs[spec.table] = days > 0 ? new Date(now.getTime() - days * RETENTION_POLICY_DAY_MS).toISOString() : null;
  }
  return cutoffs;
}

export interface WorkspacePurgePreview {
  workspaceId: string;
  policy: WorkspaceRetentionPolicy;
  cutoffs: PurgeCutoffs;
  counts: Record<WorkspacePurgeTable, number>;
  totalEligible: number;
  legalHold: boolean;
  legalHoldReason: string | null;
  now: string;
}

export function previewWorkspacePurge(
  repo: Repository,
  workspaceId: string,
  now: Date,
  policyOverride?: WorkspaceRetentionPolicy,
): WorkspacePurgePreview {
  const policy = policyOverride ?? resolveWorkspaceRetentionPolicy(repo, workspaceId);
  const cutoffs = computePurgeCutoffs(policy, now);
  const counts = {} as Record<WorkspacePurgeTable, number>;
  let totalEligible = 0;
  for (const spec of PURGE_TABLES) {
    const cutoff = cutoffs[spec.table];
    const count = cutoff ? repo.countWorkspaceRowsOlderThan(spec.table, workspaceId, cutoff) : 0;
    counts[spec.table] = count;
    totalEligible += count;
  }
  return {
    workspaceId,
    policy,
    cutoffs,
    counts,
    totalEligible,
    legalHold: policy.legalHold,
    legalHoldReason: policy.legalHoldReason,
    now: now.toISOString(),
  };
}

export interface DeletionReceiptCore {
  schema: typeof DELETION_RECEIPT_SCHEMA;
  id: string;
  workspaceId: string;
  policy: {
    traceRetentionDays: number;
    evidenceRetentionDays: number;
    runRetentionDays: number;
    scanRetentionDays: number;
    desktopRetentionDays: number;
    backupRetentionDays: number;
  };
  cutoffs: PurgeCutoffs;
  deletedByTable: Partial<Record<PurgeCountTable, number>>;
  totalDeleted: number;
  purgedAt: string;
  purgedBy: string;
  source: "primary" | "restored_backup";
  restoreExpiryAt: string;
  /** Digest of the workspace's previous deletion receipt; null for the first. */
  previousReceiptDigest: string | null;
}

export interface DeletionReceiptDto extends DeletionReceiptCore {
  digest: string;
  signature: string | null;
  signerFingerprint: string | null;
  signatureStatus: "signed" | "unsigned-digest-only";
  createdAt: string;
}

function policySnapshot(policy: WorkspaceRetentionPolicy): DeletionReceiptCore["policy"] {
  return {
    traceRetentionDays: policy.traceRetentionDays,
    evidenceRetentionDays: policy.evidenceRetentionDays,
    runRetentionDays: policy.runRetentionDays,
    scanRetentionDays: policy.scanRetentionDays,
    desktopRetentionDays: policy.desktopRetentionDays,
    backupRetentionDays: policy.backupRetentionDays,
  };
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function deletionReceiptDto(row: DeletionReceiptRow): DeletionReceiptDto {
  const core: DeletionReceiptCore = {
    schema: DELETION_RECEIPT_SCHEMA,
    id: row.id,
    workspaceId: row.workspaceId,
    policy: parseJson(row.policyJson, policySnapshot(resolveWorkspaceRetentionPolicyFallback())),
    cutoffs: parseJson(row.cutoffsJson, {} as PurgeCutoffs),
    deletedByTable: parseJson(row.deletedJson, {}),
    totalDeleted: row.totalDeleted,
    purgedAt: row.purgedAt,
    purgedBy: row.purgedBy,
    source: row.source,
    restoreExpiryAt: row.restoreExpiryAt,
    previousReceiptDigest: row.previousReceiptDigest,
  };
  return {
    ...core,
    digest: row.digest,
    signature: row.signature,
    signerFingerprint: row.signerFingerprint,
    signatureStatus: row.signature ? "signed" : "unsigned-digest-only",
    createdAt: row.createdAt,
  };
}

function resolveWorkspaceRetentionPolicyFallback(): WorkspaceRetentionPolicy {
  return {
    workspaceId: "",
    traceRetentionDays: 0,
    evidenceRetentionDays: 0,
    runRetentionDays: 0,
    scanRetentionDays: 0,
    desktopRetentionDays: 0,
    backupRetentionDays: 1,
    legalHold: false,
    legalHoldReason: null,
    legalHoldSetBy: null,
    legalHoldSetAt: null,
    updatedBy: "default",
    updatedAt: "",
  };
}

export interface DeletionReceiptVerification {
  valid: boolean;
  digestValid: boolean;
  signatureValid: boolean | null;
  signatureStatus: "signed" | "unsigned-digest-only";
  reason?: string;
  signerFingerprint?: string | null;
  keyStatus?: string;
}

/** Recompute the receipt digest and, when signed, verify the signature against the workspace key. */
export function verifyDeletionReceipt(
  repo: Repository,
  row: DeletionReceiptRow,
): DeletionReceiptVerification {
  const dto = deletionReceiptDto(row);
  const { digest, signature, signerFingerprint, signatureStatus, createdAt: _createdAt, ...core } = dto;
  const recomputed = sha256Hex(canonicalizeJcs(core));
  if (recomputed !== digest) {
    return {
      valid: false,
      digestValid: false,
      signatureValid: signature ? false : null,
      signatureStatus,
      reason: "digest_mismatch",
    };
  }
  if (!signature) {
    // A key that existed when the purge ran should have signed the receipt.
    // An unsigned row in that workspace is a rewritten receipt, not a
    // legitimate digest-only one (a key minted after the purge does not
    // retroactively invalidate it).
    const keyRow = repo.workspaceKey(row.workspaceId);
    if (keyRow && keyRow.createdAt <= row.purgedAt) {
      return {
        valid: false,
        digestValid: true,
        signatureValid: false,
        signatureStatus,
        reason: "signature_missing",
        signerFingerprint,
      };
    }
    return { valid: true, digestValid: true, signatureValid: null, signatureStatus, reason: "unsigned_digest_only" };
  }
  const keyRow = repo.workspaceKey(row.workspaceId);
  if (!keyRow) {
    return {
      valid: false,
      digestValid: true,
      signatureValid: false,
      signatureStatus,
      reason: "workspace_key_missing",
      signerFingerprint,
    };
  }
  if (signerFingerprint && signerFingerprint !== keyRow.keyFingerprint) {
    return {
      valid: false,
      digestValid: true,
      signatureValid: false,
      signatureStatus,
      reason: "signer_fingerprint_mismatch",
      signerFingerprint,
    };
  }
  const verified = verifyCanonical({ ...core, digest }, signature, keyRow.publicKeyPem);
  return {
    valid: verified,
    digestValid: true,
    signatureValid: verified,
    signatureStatus,
    ...(verified ? {} : { reason: "signature_invalid" }),
    signerFingerprint,
    keyStatus: "active",
  };
}

export interface DeletionReceiptChainVerification {
  valid: boolean;
  checked: number;
  /** Digest of the newest receipt in the chain; null when there are none. */
  head: string | null;
  reason?: string;
  brokenReceiptId?: string;
}

/**
 * Verify the workspace's deletion receipts as one hash chain, oldest first:
 * every receipt's digest and signature must verify, and its
 * `previousReceiptDigest` must equal the digest of the receipt before it.
 * Removing or rewriting a receipt in the middle breaks the chain at the next
 * link, so pruning old rows cannot silently drop the evidence that they were
 * deleted.
 */
export function verifyDeletionReceiptChain(
  repo: Repository,
  workspaceId: string,
): DeletionReceiptChainVerification {
  const rows = repo.listDeletionReceiptsAsc(workspaceId);
  let previousDigest: string | null = null;
  let checked = 0;
  for (const row of rows) {
    checked += 1;
    const verification = verifyDeletionReceipt(repo, row);
    if (!verification.valid) {
      return {
        valid: false,
        checked,
        head: previousDigest,
        reason: `receipt_invalid:${verification.reason ?? "unknown"}`,
        brokenReceiptId: row.id,
      };
    }
    if (row.previousReceiptDigest !== previousDigest) {
      return {
        valid: false,
        checked,
        head: previousDigest,
        reason: "chain_break",
        brokenReceiptId: row.id,
      };
    }
    previousDigest = row.digest;
  }
  return { valid: true, checked, head: previousDigest };
}

export interface RunWorkspacePurgeOptions {
  now?: Date;
  actor: string;
  dryRun?: boolean;
  source?: "primary" | "restored_backup";
  policyOverride?: WorkspaceRetentionPolicy;
  /** Run SQLite VACUUM after the purge commits to reclaim free pages. */
  vacuum?: boolean;
  /** Optional live event-bus publisher; the DB event stream is always written. */
  publish?: (event: { id: string; workspaceId: string; type: string; payload: unknown; createdAt: string }) => void;
}

export interface PurgeMaintenance {
  vacuumed: boolean;
  walCheckpoint: { busy: number; log: number; checkpointed: number };
}

export interface RunWorkspacePurgeResult {
  dryRun: boolean;
  preview: WorkspacePurgePreview;
  receipt: DeletionReceiptDto | null;
  verification: DeletionReceiptVerification | null;
  chain: DeletionReceiptChainVerification | null;
  maintenance: PurgeMaintenance | null;
}

function emitPurgeEvent(
  repo: Repository,
  workspaceId: string,
  receipt: DeletionReceiptDto,
  actor: string,
  nowIso: string,
): { id: string; workspaceId: string; type: string; payload: unknown; createdAt: string } {
  const payload = {
    workspaceId,
    receiptId: receipt.id,
    digest: receipt.digest,
    previousReceiptDigest: receipt.previousReceiptDigest,
    totalDeleted: receipt.totalDeleted,
    deletedByTable: receipt.deletedByTable,
    source: receipt.source,
    restoreExpiryAt: receipt.restoreExpiryAt,
    actorUserId: actor,
  };
  const event = {
    id: newId("evt"),
    workspaceId,
    type: "retention.purged",
    payload,
    createdAt: nowIso,
  };
  repo.appendEvent({ ...event, payloadJson: JSON.stringify(payload) });
  return event;
}

/**
 * Run one workspace purge. With `dryRun` nothing is deleted and no receipt is
 * written. A legal hold refuses with 409 `legal_hold_active`.
 */
export function runWorkspacePurge(
  repo: Repository,
  config: Pick<AppConfig, "masterKey">,
  workspaceId: string,
  options: RunWorkspacePurgeOptions,
): RunWorkspacePurgeResult {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const policy = options.policyOverride ?? resolveWorkspaceRetentionPolicy(repo, workspaceId);
  const preview = previewWorkspacePurge(repo, workspaceId, now, policy);
  if (options.dryRun) {
    return { dryRun: true, preview, receipt: null, verification: null, chain: null, maintenance: null };
  }
  if (policy.legalHold) {
    throw new ApiError(
      409,
      "legal_hold_active",
      `Workspace is on legal hold${policy.legalHoldReason ? `: ${policy.legalHoldReason}` : ""}; purge refused`,
      { workspaceId, legalHoldReason: policy.legalHoldReason },
    );
  }

  // The deletes, their journal rows, the signed receipt and the audit event
  // commit as one transaction: a crash can never leave rows deleted without
  // the receipt that proves what was removed.
  const committed = repo.transaction(() => {
    const deletedByTable: Partial<Record<PurgeCountTable, number>> = {};
    for (const spec of PURGE_TABLES) {
      const cutoff = preview.cutoffs[spec.table];
      if (!cutoff) continue;
      if (spec.table === "run_records") {
        let deletedForTable = 0;
        for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
          const removed = repo.purgeWorkspaceRunRecords(workspaceId, cutoff, 500);
          if (removed.runRecords <= 0) break;
          repo.journalRetention({ table: "run_records", cutoffIso: cutoff, deleted: removed.runRecords, ranAt: nowIso });
          if (removed.runShares > 0) {
            repo.journalRetention({ table: "run_shares", cutoffIso: cutoff, deleted: removed.runShares, ranAt: nowIso });
            deletedByTable.run_shares = (deletedByTable.run_shares ?? 0) + removed.runShares;
          }
          if (removed.runComments > 0) {
            repo.journalRetention({ table: "run_comments", cutoffIso: cutoff, deleted: removed.runComments, ranAt: nowIso });
            deletedByTable.run_comments = (deletedByTable.run_comments ?? 0) + removed.runComments;
          }
          deletedForTable += removed.runRecords;
          if (removed.runRecords < 500) break;
        }
        if (deletedForTable > 0) deletedByTable.run_records = deletedForTable;
        continue;
      }
      let deletedForTable = 0;
      for (let batch = 0; batch < MAX_BATCHES_PER_TABLE; batch += 1) {
        const count = repo.purgeWorkspaceRowsOlderThan(spec.table, workspaceId, cutoff, 500);
        if (count <= 0) break;
        repo.journalRetention({ table: spec.table, cutoffIso: cutoff, deleted: count, ranAt: nowIso });
        deletedForTable += count;
        if (count < 500) break;
      }
      if (deletedForTable > 0) deletedByTable[spec.table] = deletedForTable;
    }
    const totalDeleted = Object.values(deletedByTable).reduce((sum, value) => sum + (value ?? 0), 0);

    const source = options.source ?? "primary";
    const restoreExpiryAt = new Date(
      now.getTime() + policy.backupRetentionDays * RETENTION_POLICY_DAY_MS,
    ).toISOString();
    const previousReceiptDigest = repo.latestDeletionReceipt(workspaceId)?.digest ?? null;
    const core: DeletionReceiptCore = {
      schema: DELETION_RECEIPT_SCHEMA,
      id: newId("dlr"),
      workspaceId,
      policy: policySnapshot(policy),
      cutoffs: preview.cutoffs,
      deletedByTable,
      totalDeleted,
      purgedAt: nowIso,
      purgedBy: options.actor,
      source,
      restoreExpiryAt,
      previousReceiptDigest,
    };
    const digest = sha256Hex(canonicalizeJcs(core));

    // A workspace that has a signing key must never commit an unsigned
    // receipt: verification treats an unsigned receipt in a keyed workspace
    // as tampering, so a signing failure rolls the whole purge back instead.
    const keyRow = repo.workspaceKey(workspaceId);
    let signature: string | null = null;
    let signerFingerprint: string | null = null;
    if (keyRow) {
      if (!config.masterKey) {
        throw new ApiError(
          503,
          "master_key_unconfigured",
          "A workspace signing key exists but DIRGHA_MASTER_KEY is not configured; refusing to write an unsigned deletion receipt",
        );
      }
      const privateKeyPem = loadPrivateKey(repo, config as AppConfig, workspaceId);
      if (!privateKeyPem) {
        throw new ApiError(500, "receipt_signing_failed", "Workspace signing key is missing; purge refused");
      }
      try {
        signature = signCanonical({ ...core, digest }, privateKeyPem);
      } catch {
        throw new ApiError(500, "receipt_signing_failed", "Deletion receipt signing failed; purge refused");
      }
      signerFingerprint = keyRow.keyFingerprint;
    }

    const row = repo.insertDeletionReceipt({
      id: core.id,
      workspaceId,
      policyJson: JSON.stringify(core.policy),
      cutoffsJson: JSON.stringify(core.cutoffs),
      deletedJson: JSON.stringify(core.deletedByTable),
      totalDeleted: core.totalDeleted,
      digest,
      signature,
      signerFingerprint,
      previousReceiptDigest,
      restoreExpiryAt,
      purgedAt: nowIso,
      purgedBy: options.actor,
      source,
      createdAt: nowIso,
    });
    const receipt = deletionReceiptDto(row);
    const verification = verifyDeletionReceipt(repo, row);
    const event = emitPurgeEvent(repo, workspaceId, receipt, options.actor, nowIso);
    return { receipt, verification, event };
  });

  // VACUUM cannot run inside a transaction, so it runs after the receipt
  // commits; the WAL is truncated afterwards so deleted pages do not linger.
  if (options.vacuum === true) repo.vacuum();
  const walCheckpoint = repo.checkpointWal();
  const chain = verifyDeletionReceiptChain(repo, workspaceId);
  options.publish?.(committed.event);
  return {
    dryRun: false,
    preview,
    receipt: committed.receipt,
    verification: committed.verification,
    chain,
    maintenance: { vacuumed: options.vacuum === true, walCheckpoint },
  };
}

export interface ScheduledPurgeOutcome {
  workspaceId: string;
  skipped: "legal_hold" | "error" | null;
  totalDeleted: number;
  receiptId: string | null;
  error?: string;
}

export interface PurgeLogger {
  error?(message: string, fields?: Record<string, unknown>): void;
}

/**
 * Run the TTL purge for every workspace that has a stored policy. Legal holds
 * are skipped (not an error); a failure in one workspace is logged and never
 * stops the others.
 */
export function runScheduledWorkspacePurges(
  repo: Repository,
  config: Pick<AppConfig, "masterKey">,
  now: Date,
  logger?: PurgeLogger,
): ScheduledPurgeOutcome[] {
  const outcomes: ScheduledPurgeOutcome[] = [];
  for (const row of repo.listWorkspacesWithRetentionPolicy()) {
    if (row.legalHold) {
      outcomes.push({ workspaceId: row.workspaceId, skipped: "legal_hold", totalDeleted: 0, receiptId: null });
      continue;
    }
    try {
      const result = runWorkspacePurge(repo, config, row.workspaceId, {
        now,
        actor: "system:scheduler",
        source: "primary",
      });
      outcomes.push({
        workspaceId: row.workspaceId,
        skipped: null,
        totalDeleted: result.receipt?.totalDeleted ?? 0,
        receiptId: result.receipt?.id ?? null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger?.error?.("workspace purge failed", { workspaceId: row.workspaceId, error: message });
      outcomes.push({
        workspaceId: row.workspaceId,
        skipped: "error",
        totalDeleted: 0,
        receiptId: null,
        error: message,
      });
    }
  }
  return outcomes;
}
