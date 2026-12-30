/**
 * Append-only dirgha.receipt/v1 ledger, one chain per workspace + root DAG.
 *
 * dag_receipt_ledger is a slice-owned table: the control plane assigns the
 * chain-local sequence, signs the canonical envelope with the workspace key,
 * links the receipt hash to its predecessor and enforces idempotency on
 * event_id. A retry with the same event id and content returns the stored
 * receipt; the same event id with different content is a conflict, never a
 * second receipt.
 */

import type { Repository } from "../db/repository.ts";
import { canonicalizeJcs, sha256Hex } from "../lib/crypto.ts";
import { GENESIS_HASH, payloadSha256, signCanonicalReceipt, verifyCanonicalReceipt, type CanonicalReceipt } from "./canonical.ts";

export interface AppendReceiptInput {
  workspaceId: string; rootDagId: string; eventId: string; kind: string; payload: Record<string, unknown>;
  keyId: string; privateKeyPem: string; issuedAt?: string; nonce?: string; now: Date;
}
export interface AppendedReceipt {
  receipt: CanonicalReceipt; seq: number; prevHash: string; receiptHash: string; chainHead: string; idempotent: boolean;
}
export interface ReceiptLedgerError { seq: number; eventId: string; reason: string; }
export interface ReceiptLedgerVerification {
  ok: boolean; workspaceId: string; rootDagId: string; count: number; head: string | null; keyId: string;
  publicKeyPem: string; errors: ReceiptLedgerError[];
  receipts?: Array<{ seq: number; eventId: string; prevHash: string; receiptHash: string; receipt: CanonicalReceipt }>;
}
interface LedgerRow {
  seq: number; event_id: string; kind: string; payload_sha256: string; prev_hash: string; receipt_hash: string; receipt_json: string;
}

/** Same event_id with a different kind or payload; mapped to HTTP 409 by the route. */
export class ReceiptEventConflictError extends Error {
  readonly eventId: string;
  constructor(eventId: string) {
    super("event_id " + eventId + " already exists with different kind or payload");
    this.name = "ReceiptEventConflictError";
    this.eventId = eventId;
  }
}

const SELECT_COLUMNS =
  "SELECT seq, event_id, kind, payload_sha256, prev_hash, receipt_hash, receipt_json FROM dag_receipt_ledger";

export function appendReceipt(repo: Repository, input: AppendReceiptInput): AppendedReceipt {
  const payloadHash = payloadSha256(input.payload);
  return repo.transaction(() => {
    const existing = repo.db
      .prepare(SELECT_COLUMNS + " WHERE workspace_id = ? AND root_dag_id = ? AND event_id = ?")
      .get(input.workspaceId, input.rootDagId, input.eventId) as LedgerRow | undefined;
    if (existing) {
      if (existing.kind !== input.kind || existing.payload_sha256 !== payloadHash) {
        throw new ReceiptEventConflictError(input.eventId);
      }
      return {
        receipt: JSON.parse(existing.receipt_json) as CanonicalReceipt,
        seq: Number(existing.seq),
        prevHash: existing.prev_hash,
        receiptHash: existing.receipt_hash,
        chainHead: existing.receipt_hash,
        idempotent: true,
      };
    }
    const last = repo.db
      .prepare("SELECT seq, receipt_hash FROM dag_receipt_ledger WHERE workspace_id = ? AND root_dag_id = ? ORDER BY seq DESC LIMIT 1")
      .get(input.workspaceId, input.rootDagId) as { seq: number; receipt_hash: string } | undefined;
    const seq = last ? Number(last.seq) + 1 : 1;
    const prevHash = last ? last.receipt_hash : GENESIS_HASH;
    const receipt = signCanonicalReceipt({
      kind: input.kind,
      payload: input.payload,
      keyId: input.keyId,
      privateKeyPem: input.privateKeyPem,
      issuedAt: input.issuedAt ?? input.now.toISOString(),
      nonce: input.nonce,
    });
    const receiptJson = canonicalizeJcs(receipt);
    const receiptHash = sha256Hex(receiptJson);
    repo.db
      .prepare(
        "INSERT INTO dag_receipt_ledger (workspace_id, root_dag_id, seq, event_id, kind, payload_sha256, prev_hash, receipt_hash, receipt_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        input.workspaceId, input.rootDagId, seq, input.eventId, input.kind,
        receipt.payload_sha256, prevHash, receiptHash, receiptJson, input.now.toISOString(),
      );
    return { receipt, seq, prevHash, receiptHash, chainHead: receiptHash, idempotent: false };
  });
}

/** Re-verify the stored chain: sequence, hash link, envelope shape, payload digest and signature. */
export function verifyReceiptLedger(
  repo: Repository,
  input: { workspaceId: string; rootDagId: string; keyId: string; publicKeyPem: string; includeReceipts?: boolean },
): ReceiptLedgerVerification {
  const rows = repo.db
    .prepare(SELECT_COLUMNS + " WHERE workspace_id = ? AND root_dag_id = ? ORDER BY seq ASC")
    .all(input.workspaceId, input.rootDagId) as unknown as LedgerRow[];
  const errors: ReceiptLedgerError[] = [];
  const receipts: NonNullable<ReceiptLedgerVerification["receipts"]> = [];
  // A chain may span a key rotation: each receipt is checked against the key
  // version named by its key_id (active or retired), never against the current
  // active key alone. A revoked key fails closed.
  const versions = new Map(
    repo.listWorkspaceKeyVersions(input.workspaceId).map((version) => [version.keyFingerprint, version]),
  );
  if (!versions.has(input.keyId)) {
    versions.set(input.keyId, {
      keyFingerprint: input.keyId,
      publicKeyPem: input.publicKeyPem,
      status: "active",
    } as (typeof versions extends Map<string, infer V> ? V : never));
  }
  let head: string | null = null;
  let expectedSeq = 1;
  for (const row of rows) {
    const seq = Number(row.seq);
    const eventId = String(row.event_id);
    if (seq !== expectedSeq) errors.push({ seq, eventId, reason: "sequence_gap" });
    expectedSeq = seq + 1;
    if (row.prev_hash !== (head ?? GENESIS_HASH)) errors.push({ seq, eventId, reason: "prev_hash_mismatch" });
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(row.receipt_json);
    } catch {
      parsed = null;
    }
    const receiptKeyId =
      parsed && typeof parsed === "object" && typeof (parsed as { key_id?: unknown }).key_id === "string"
        ? (parsed as { key_id: string }).key_id
        : null;
    const version = receiptKeyId ? versions.get(receiptKeyId) : undefined;
    const check = version ? verifyCanonicalReceipt(parsed, version.publicKeyPem) : { ok: false, reason: "key_id_mismatch" };
    if (!check.ok || !check.receipt) {
      errors.push({ seq, eventId, reason: check.reason });
    } else if (version?.status === "revoked") {
      errors.push({ seq, eventId, reason: "signer_key_revoked" });
    } else {
      const receipt = check.receipt;
      if (receipt.key_id !== input.keyId && receipt.key_id !== receiptKeyId) errors.push({ seq, eventId, reason: "key_id_mismatch" });
      if (receipt.kind !== row.kind) errors.push({ seq, eventId, reason: "kind_mismatch" });
      if (receipt.payload_sha256 !== row.payload_sha256) errors.push({ seq, eventId, reason: "payload_hash_mismatch" });
      if (check.receiptHash !== row.receipt_hash) errors.push({ seq, eventId, reason: "receipt_hash_mismatch" });
      if (input.includeReceipts) receipts.push({ seq, eventId, prevHash: row.prev_hash, receiptHash: row.receipt_hash, receipt });
    }
    head = row.receipt_hash;
  }
  const result: ReceiptLedgerVerification = {
    ok: errors.length === 0, workspaceId: input.workspaceId, rootDagId: input.rootDagId, count: rows.length,
    head, keyId: input.keyId, publicKeyPem: input.publicKeyPem, errors,
  };
  if (input.includeReceipts) result.receipts = receipts;
  return result;
}
