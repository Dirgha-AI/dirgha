import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  AUDIT_HASH_VERSION,
  assertNoLinkedSegments,
  auditWorkspaceId,
  type S2LedgerEntry,
  canonicalWorkspace,
  comparablePath,
  fileIdentity,
  normalizeAuditPublicKey,
  pathEntryExists,
} from "./audit-storage.js";
import { withWorkspaceAuditLock, withWorkspaceAuditLockAsync } from "./audit-lock.js";
import {
  type AuditAppendIntent,
  appendAuditRecord,
  auditAppendIntentMaterial,
  cleanupAuditAppendIntent,
  commitAuditTip,
  computeLedgerHash,
  createAuditTip,
  ensureLedgerInitialized,
  inspectGatewayAuditLedger,
  persistAuditAppendIntent,
  readAuditHighwater,
  readAuditTip,
  recoverAuditAppendIntent,
} from "./audit-chain.js";
import { getOrCreateAuditKeyPair } from "./audit-keypair.js";
import { redactSecrets } from "../redaction.js";

export type ActivityEntry = {
  tool: string;
  action: string;
  target: string;
  verdict: "ALLOW" | "ESCALATE" | "REFUSE";
  reason: string;
};

export function logActivity(entry: ActivityEntry, cwd: string = process.cwd()): S2LedgerEntry {
  return withWorkspaceAuditLock(cwd, () => appendActivityLocked(entry, cwd));
}

export async function logActivityAsync(entry: ActivityEntry, cwd: string = process.cwd()): Promise<S2LedgerEntry> {
  return withWorkspaceAuditLockAsync(cwd, () => appendActivityLocked(entry, cwd));
}

export function appendActivityLocked(entry: ActivityEntry, cwd: string): S2LedgerEntry {
  const { auditFile, state, tip: baseTip, keyPair } = ensureLedgerInitialized(cwd);
  const index = state.index + 1;
  const timestamp = new Date().toISOString();
  // Durable audit records must never contain credentials or bearer tokens.
  const sanitizedEntry: ActivityEntry = {
    ...entry,
    tool: redactSecrets(entry.tool),
    action: redactSecrets(entry.action),
    target: redactSecrets(entry.target),
    reason: redactSecrets(entry.reason),
  };

  const currentHash = computeLedgerHash({
    index,
    timestamp,
    tool: sanitizedEntry.tool,
    action: sanitizedEntry.action,
    target: sanitizedEntry.target,
    verdict: sanitizedEntry.verdict,
    reason: sanitizedEntry.reason,
    prevHash: state.lastBlockHash,
  });

  const sig = crypto.sign(null, Buffer.from(currentHash, "utf-8"), keyPair.privateKey);
  const record: S2LedgerEntry = {
    hashVersion: AUDIT_HASH_VERSION,
    index,
    timestamp,
    tool: sanitizedEntry.tool,
    action: sanitizedEntry.action,
    target: sanitizedEntry.target,
    verdict: sanitizedEntry.verdict,
    reason: sanitizedEntry.reason,
    prevHash: state.lastBlockHash,
    hash: currentHash,
    ed25519_pubkey_hex: keyPair.pubKeyHex,
    ed25519_sig_hex: sig.toString("hex"),
  };
  const recordTip = createAuditTip(index, currentHash, keyPair);
  const unsigned = {
    version: 1 as const,
    workspaceId: auditWorkspaceId(cwd),
    workspace: canonicalWorkspace(cwd),
    publicKeyHex: keyPair.pubKeyHex,
    baseTip: baseTip ?? null,
    record,
    recordTip,
  };
  const intent: AuditAppendIntent = {
    ...unsigned,
    ed25519_sig_hex: crypto.sign(
      null,
      Buffer.from(auditAppendIntentMaterial(unsigned)),
      keyPair.privateKey,
    ).toString("hex"),
  };

  try {
    // The exact extension is durable before any ledger byte can be written.
    const intentIdentity = persistAuditAppendIntent(cwd, intent);
    appendAuditRecord(auditFile, { valid: true, entriesVerified: state.index, hashes: [], state }, record);
    commitAuditTip(cwd, recordTip);
    cleanupAuditAppendIntent(cwd, intentIdentity);
    return record;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot append to gateway audit ledger at ${auditFile}: ${detail}`, { cause: error });
  }
}

export function canonicalAuditWorkspace(filePath: string): string {
  const resolved = path.resolve(filePath);
  if (path.basename(resolved) !== "gateway_audit.jsonl" || path.basename(path.dirname(resolved)) !== "data") {
    throw new Error("Audit ledger path is not the canonical workspace ledger");
  }
  const workspace = path.dirname(path.dirname(resolved));
  if (!fs.existsSync(workspace)) throw new Error("Audit ledger path is not the canonical workspace ledger");
  const canonical = canonicalWorkspace(workspace);
  const dataDir = fs.existsSync(path.dirname(resolved))
    ? fs.realpathSync.native(path.dirname(resolved))
    : path.join(canonical, "data");
  const canonicalFile = path.join(canonical, "data", "gateway_audit.jsonl");
  if (comparablePath(path.join(dataDir, path.basename(resolved))) !== comparablePath(canonicalFile)) {
    throw new Error("Audit ledger path is not the canonical workspace ledger");
  }
  assertNoLinkedSegments(canonical, ["data", "gateway_audit.jsonl"]);
  return canonical;
}

/**
 * Validates the full cryptographic chain, Ed25519 signatures, and committed tip of the gateway audit ledger.
 */
export function verifyGatewayAuditLedger(
  filePath: string = path.join(process.cwd(), "data", "gateway_audit.jsonl"),
  trustedPubKeyHex?: string
): { valid: boolean; entriesVerified: number; error?: string } {
  if (trustedPubKeyHex !== undefined && !/^[a-f0-9]{64}$/i.test(trustedPubKeyHex)) {
    return { valid: false, entriesVerified: 0, error: "Trusted Ed25519 public key is invalid" };
  }
  trustedPubKeyHex = trustedPubKeyHex?.toLowerCase();
  try {
    const configured = process.env.DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY;
    if (configured !== undefined) {
      const pinned = normalizeAuditPublicKey(configured, "DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY");
      if (trustedPubKeyHex !== undefined && trustedPubKeyHex !== pinned) {
        return { valid: false, entriesVerified: 0, error: "Verification key does not match DIRGHA_AUDIT_TRUSTED_PUBLIC_KEY" };
      }
      trustedPubKeyHex = pinned;
    }
  } catch (error) {
    return { valid: false, entriesVerified: 0, error: `Cannot resolve audit trust key: ${error instanceof Error ? error.message : "invalid key"}` };
  }
  let cwd: string;
  try {
    cwd = canonicalAuditWorkspace(filePath);
  } catch (error) {
    return { valid: false, entriesVerified: 0, error: `Cannot verify audit ledger path: ${error instanceof Error ? error.message : "invalid path"}` };
  }
  if (!trustedPubKeyHex) {
    return { valid: false, entriesVerified: 0, error: "A trusted Ed25519 public key is required" };
  }
  const ledgerPath = path.join(cwd, "data", "gateway_audit.jsonl");
  try {
    return withWorkspaceAuditLock(cwd, () => verifyGatewayAuditLedgerUnlocked(ledgerPath, cwd, trustedPubKeyHex));
  } catch (error) {
    return { valid: false, entriesVerified: 0, error: `Cannot verify audit ledger: ${error instanceof Error ? error.message : "verification error"}` };
  }
}

export function verifyGatewayAuditLedgerUnlocked(
  filePath: string,
  cwd: string,
  trustedPubKeyHex: string,
): { valid: boolean; entriesVerified: number; error?: string } {
  const inspection = inspectGatewayAuditLedger(filePath, trustedPubKeyHex);
  try {
    const publicKey = crypto.createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(trustedPubKeyHex, "hex"),
      ]),
      format: "der",
      type: "spki",
    });
    recoverAuditAppendIntent(
      cwd,
      { publicKey, pubKeyHex: trustedPubKeyHex },
      inspection,
      readAuditTip(cwd, trustedPubKeyHex),
      readAuditHighwater(cwd, trustedPubKeyHex),
    );
    const ledgerChanged = inspection.missing
      ? pathEntryExists(filePath)
      : fileIdentity(filePath) !== inspection.state.identity;
    if (ledgerChanged) {
      return {
        valid: false,
        entriesVerified: inspection.entriesVerified,
        error: "Audit ledger changed while verifying its committed tip",
      };
    }
  } catch (error) {
    return {
      valid: false,
      entriesVerified: inspection.entriesVerified,
      error: `Cannot verify audit tip or ledger stability: ${error instanceof Error ? error.message : "verification error"}`,
    };
  }
  return {
    valid: inspection.valid,
    entriesVerified: inspection.entriesVerified,
    ...(inspection.error ? { error: inspection.error } : {}),
  };
}
