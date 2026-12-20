import * as constants from "node:constants";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writePrivateFileSync } from "../../utils/fs.js";
import {
  AUDIT_APPEND_INTENT_FILE,
  AUDIT_HASH_VERSION,
  type AuditKeyPair,
  type S2LedgerEntry,
  assertAuditWorkspaceBinding,
  assertOpenedAuditFile,
  assertNoLinkedSegments,
  auditTrustDirectoryIdentity,
  auditTrustLocation,
  auditWorkspaceId,
  canonicalWorkspace,
  deleteVerifiedAuditFile,
  fileIdentity,
  filePermissionIdentity,
  hardenedAuditDataDirs,
  hardenedAuditFilePermissions,
  hardenedAuditTrustDirs,
  identityWithoutChangeTime,
  normalizeAuditPublicKey,
  pathEntryExists,
  persistAuditTrustAnchor,
  prepareAuditTrustDirectory,
  readVerifiedAuditFile,
  restrictAuditPathsSync,
  restrictedAuditFiles,
  restrictPrivateFileOnce,
  syncDirectory,
  workspaceAuditPath,
  writeAllSync,
} from "./audit-storage.js";
import { getOrCreateAuditKeyPair, getOrCreateAuditKeyPairUnlocked } from "./audit-keypair.js";
import { withWorkspaceAuditLockAsync } from "./audit-lock.js";
import {
  assertWindowsAuditHandleIdentity,
  windowsAuditAppend,
  windowsAuditTruncate,
} from "./audit-windows.js";

export interface AuditTip {
  hashVersion: 2;
  index: number;
  hash: string;
  ed25519_sig_hex: string;
}

export interface AuditAppendIntent {
  version: 1;
  workspaceId: string;
  workspace: string;
  publicKeyHex: string;
  baseTip: AuditTip | null;
  record: S2LedgerEntry;
  recordTip: AuditTip;
  ed25519_sig_hex: string;
}

export function auditTipMaterial(tip: Pick<AuditTip, "hashVersion" | "index" | "hash">): string {
  return JSON.stringify(["dirgha-gateway-audit-tip-v2", tip.hashVersion, tip.index, tip.hash]);
}

export function createAuditTip(index: number, hash: string, keyPair: AuditKeyPair): AuditTip {
  const tip: Pick<AuditTip, "hashVersion" | "index" | "hash"> = { hashVersion: 2, index, hash };
  return {
    ...tip,
    ed25519_sig_hex: crypto.sign(null, Buffer.from(auditTipMaterial(tip)), keyPair.privateKey).toString("hex"),
  };
}

export function validateAuditTip(value: unknown, trustedPubKeyHex: string, label: string): AuditTip {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const tip = value as Record<string, unknown>;
  if (
    Object.keys(tip).join(",") !== "hashVersion,index,hash,ed25519_sig_hex" ||
    tip.hashVersion !== AUDIT_HASH_VERSION ||
    !Number.isSafeInteger(tip.index) ||
    (tip.index as number) < 1 ||
    typeof tip.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(tip.hash) ||
    typeof tip.ed25519_sig_hex !== "string" ||
    !/^[a-f0-9]{128}$/.test(tip.ed25519_sig_hex)
  ) {
    throw new Error(`${label} is invalid`);
  }
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(trustedPubKeyHex, "hex"),
    ]),
    format: "der",
    type: "spki",
  });
  if (!crypto.verify(
    null,
    Buffer.from(auditTipMaterial({ hashVersion: AUDIT_HASH_VERSION, index: tip.index as number, hash: tip.hash })),
    publicKey,
    Buffer.from(tip.ed25519_sig_hex, "hex"),
  )) {
    throw new Error(`${label} signature is invalid`);
  }
  return tip as unknown as AuditTip;
}

export function parseAuditTip(raw: string, trustedPubKeyHex: string, label: string): AuditTip {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label} is invalid`, { cause: error });
  }
  const tip = validateAuditTip(parsed, trustedPubKeyHex, label);
  if (JSON.stringify(tip) !== raw) throw new Error(`${label} is not canonical JSON`);
  return tip;
}

export function readAuditTip(cwd: string, trustedPubKeyHex: string): AuditTip | undefined {
  assertAuditWorkspaceBinding(cwd);
  const { tipPath } = prepareAuditTrustDirectory(cwd);
  if (!fs.existsSync(tipPath)) return undefined;
  const { raw } = readVerifiedAuditFile(tipPath, "Audit tip", true);
  return parseAuditTip(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw),
    trustedPubKeyHex,
    "Audit tip",
  );
}

export function readAuditHighwater(cwd: string, trustedPubKeyHex: string): AuditTip | undefined {
  assertAuditWorkspaceBinding(cwd);
  const { highwaterPath } = prepareAuditTrustDirectory(cwd);
  if (!fs.existsSync(highwaterPath)) return undefined;
  const { raw } = readVerifiedAuditFile(highwaterPath, "Audit high-water tip", true);
  return parseAuditTip(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw),
    trustedPubKeyHex,
    "Audit high-water tip",
  );
}

export function commitAuditTip(cwd: string, tip: AuditTip): void {
  assertAuditWorkspaceBinding(cwd);
  const trust = prepareAuditTrustDirectory(cwd);
  writePrivateFileSync(trust.tipPath, JSON.stringify(tip));
  const tipIdentity = restrictPrivateFileOnce(trust.tipPath);
  restrictedAuditFiles.set(trust.tipPath, tipIdentity);
  writePrivateFileSync(trust.highwaterPath, JSON.stringify(tip));
  const highwaterIdentity = restrictPrivateFileOnce(trust.highwaterPath);
  restrictedAuditFiles.set(trust.highwaterPath, highwaterIdentity);
  syncDirectory(trust.dir);
  const home = fs.realpathSync.native(os.homedir());
  for (const published of [trust.tipPath, trust.highwaterPath]) {
    assertNoLinkedSegments(home, [".dirgha", "audit-trust", path.basename(published)]);
  }
  hardenedAuditTrustDirs.set(trust.dir, auditTrustDirectoryIdentity(trust.dir));
}

export function auditAppendIntentPath(cwd: string): string {
  return workspaceAuditPath(cwd, ["data", AUDIT_APPEND_INTENT_FILE]);
}

export function auditAppendIntentMaterial(intent: Omit<AuditAppendIntent, "ed25519_sig_hex">): string {
  return JSON.stringify([
    "dirgha-gateway-audit-append-intent-v1",
    intent.version,
    intent.workspaceId,
    intent.workspace,
    intent.publicKeyHex,
    intent.baseTip,
    intent.record,
    intent.recordTip,
  ]);
}

export function persistAuditAppendIntent(cwd: string, intent: AuditAppendIntent): string {
  const intentPath = auditAppendIntentPath(cwd);
  if (pathEntryExists(intentPath)) throw new Error("Audit append intent already exists");
  writePrivateFileSync(intentPath, JSON.stringify(intent));
  const identity = restrictPrivateFileOnce(intentPath);
  restrictedAuditFiles.set(intentPath, identity);
  syncDirectory(path.dirname(intentPath));
  if (fileIdentity(intentPath) !== identity) throw new Error("Audit append intent changed during durable publication");
  return identity;
}

export function cleanupAuditAppendIntent(cwd: string, expectedIdentity: string): void {
  const intentPath = auditAppendIntentPath(cwd);
  if (fileIdentity(intentPath) !== expectedIdentity) throw new Error("Audit append intent changed before cleanup");
  deleteVerifiedAuditFile(intentPath, "Audit append intent");
  restrictedAuditFiles.delete(intentPath);
  hardenedAuditFilePermissions.delete(intentPath);
}

export interface LedgerHashFields {
  index: number;
  timestamp: string;
  tool: string;
  action: string;
  target: string;
  verdict: string;
  reason: string;
  prevHash: string;
}

export function computeLedgerHash(fields: LedgerHashFields): string {
  const material = JSON.stringify([
    "dirgha-gateway-audit-v2",
    AUDIT_HASH_VERSION,
    fields.index,
    fields.timestamp,
    fields.tool,
    fields.action,
    fields.target,
    fields.verdict,
    fields.reason,
    fields.prevHash,
  ]);
  return crypto.createHash("sha256").update(material).digest("hex");
}

/**
 * Derives or loads the workspace Ed25519 signing keypair and binds it to an external trust anchor.
 */

export const GENESIS_HASH = "0000000000000000000000000000000000000000000000000000000000000000";

export interface LedgerState {
  index: number;
  lastBlockHash: string;
  identity?: string;
}

export interface LedgerInspection {
  valid: boolean;
  entriesVerified: number;
  error?: string;
  hashes: string[];
  state: LedgerState;
  missing?: boolean;
  raw?: Buffer;
}

export const LEDGER_FIELDS = [
  "hashVersion", "index", "timestamp", "tool", "action", "target", "verdict",
  "reason", "prevHash", "hash", "ed25519_pubkey_hex", "ed25519_sig_hex",
];

export function validateLedgerRecord(
  value: unknown,
  expectedIndex: number,
  expectedPrev: string,
  trustedKey: string,
  publicKey: crypto.KeyObject,
): S2LedgerEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  const entry = value as Record<string, unknown>;
  if (
    Object.keys(entry).join(",") !== LEDGER_FIELDS.join(",") ||
    entry.hashVersion !== AUDIT_HASH_VERSION ||
    !Number.isSafeInteger(entry.index) ||
    entry.index !== expectedIndex ||
    !["ALLOW", "ESCALATE", "REFUSE"].includes(entry.verdict as string) ||
    ["timestamp", "tool", "action", "target", "verdict", "reason", "prevHash", "hash"]
      .some((field) => typeof entry[field] !== "string") ||
    !/^[a-f0-9]{64}$/.test(entry.hash as string) ||
    !/^[a-f0-9]{64}$/.test(entry.prevHash as string) ||
    entry.prevHash !== expectedPrev ||
    entry.ed25519_pubkey_hex !== trustedKey ||
    typeof entry.ed25519_sig_hex !== "string" ||
    !/^[a-f0-9]{128}$/.test(entry.ed25519_sig_hex)
  ) {
    throw new Error("invalid record");
  }
  const computedHash = computeLedgerHash({
    index: entry.index as number,
    timestamp: entry.timestamp as string,
    tool: entry.tool as string,
    action: entry.action as string,
    target: entry.target as string,
    verdict: entry.verdict as string,
    reason: entry.reason as string,
    prevHash: entry.prevHash as string,
  });
  if (computedHash !== entry.hash) throw new Error("Hash mismatch");
  if (!crypto.verify(null, Buffer.from(entry.hash), publicKey, Buffer.from(entry.ed25519_sig_hex, "hex"))) {
    throw new Error("Ed25519 signature invalid");
  }
  return entry as unknown as S2LedgerEntry;
}

export function inspectAuditLedgerBytes(
  bytes: Buffer,
  trustedPubKeyHex?: string,
  identity?: string,
): LedgerInspection {
  const state: LedgerState = { index: 0, lastBlockHash: GENESIS_HASH };
  if (identity !== undefined) state.identity = identity;
  const result: LedgerInspection = { valid: true, entriesVerified: 0, hashes: [], state, raw: bytes };
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    result.valid = false;
    result.error = `Cannot read audit ledger: ${error instanceof Error ? error.message : "read error"}`;
    return result;
  }
  if (raw.length === 0) return result;
  if (!raw.endsWith("\n")) {
    result.valid = false;
    result.error = "Audit ledger must end with a newline";
    return result;
  }
  const lines = raw.slice(0, -1).split("\n");
  if (lines.length > 0 && !trustedPubKeyHex) {
    result.valid = false;
    result.error = "A trusted Ed25519 public key is required";
    return result;
  }
  const trustedKey = trustedPubKeyHex?.toLowerCase();
  const publicKey = trustedKey
    ? crypto.createPublicKey({
        key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(trustedKey, "hex")]),
        format: "der",
        type: "spki",
      })
    : undefined;
  let expectedPrev = GENESIS_HASH;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    try {
      if (!line) throw new Error("empty line");
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      if (JSON.stringify(parsed) !== line) throw new Error("invalid record: not canonical JSON");
      if (!publicKey) throw new Error("Ed25519 signature invalid");
      const entry = validateLedgerRecord(parsed, i + 1, expectedPrev, trustedKey as string, publicKey);
      expectedPrev = entry.hash;
      result.hashes.push(expectedPrev);
      result.entriesVerified = i + 1;
    } catch (error) {
      result.valid = false;
      result.error = `Invalid audit ledger record at line ${i + 1}: ${error instanceof Error ? error.message : "invalid record"}`;
      return result;
    }
  }
  state.index = result.entriesVerified;
  state.lastBlockHash = expectedPrev;
  return result;
}

export function inspectGatewayAuditLedger(filePath: string, trustedPubKeyHex?: string): LedgerInspection {
  try {
    const { raw, identity } = readVerifiedAuditFile(filePath, "Audit ledger", false);
    return inspectAuditLedgerBytes(raw, trustedPubKeyHex, identity);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { valid: true, entriesVerified: 0, hashes: [], state: { index: 0, lastBlockHash: GENESIS_HASH }, missing: true, raw: Buffer.alloc(0) };
    }
    return {
      valid: false,
      entriesVerified: 0,
      hashes: [],
      state: { index: 0, lastBlockHash: GENESIS_HASH },
      error: `Cannot read audit ledger: ${error instanceof Error ? error.message : "read error"}`,
    };
  }
}

export function ledgerRollbackError(
  inspection: LedgerInspection,
  tip: AuditTip | undefined,
  highwater?: AuditTip,
): string | undefined {
  if (!tip && inspection.entriesVerified > 0) {
    return "Audit ledger is missing its committed signed tip";
  }
  if (
    tip &&
    (inspection.entriesVerified !== tip.index || inspection.hashes[tip.index - 1] !== tip.hash)
  ) {
    return "Audit ledger was deleted, rolled back, or advanced without a committed tip";
  }
  if (highwater && (!tip || tip.index < highwater.index ||
      (tip.index === highwater.index && tip.hash !== highwater.hash))) {
    return "Audit ledger is rolled back behind its signed high-water tip";
  }
  return undefined;
}

export function auditTipsEqual(left: AuditTip | undefined, right: AuditTip | null | undefined): boolean {
  if (right === null || right === undefined) return left === undefined;
  return left !== undefined && JSON.stringify(left) === JSON.stringify(right);
}

export function ledgerEndsAt(inspection: LedgerInspection, index: number, hash: string): boolean {
  if (index === 0) return inspection.entriesVerified === 0 && inspection.hashes.length === 0;
  return inspection.entriesVerified === index && inspection.hashes[index - 1] === hash;
}

export function readAuditAppendIntent(
  cwd: string,
  keyPair: Pick<AuditKeyPair, "publicKey" | "pubKeyHex">,
): { intent: AuditAppendIntent; identity: string } | undefined {
  const intentPath = auditAppendIntentPath(cwd);
  if (!pathEntryExists(intentPath)) return undefined;
  const { raw, identity } = readVerifiedAuditFile(intentPath, "Audit append intent", true);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw));
  } catch (error) {
    throw new Error("Audit append intent is malformed", { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Audit append intent is malformed");
  }
  const value = parsed as Record<string, unknown>;
  if (
    Object.keys(value).join(",") !== "version,workspaceId,workspace,publicKeyHex,baseTip,record,recordTip,ed25519_sig_hex" ||
    value.version !== 1 ||
    typeof value.workspaceId !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.workspaceId) ||
    typeof value.workspace !== "string" ||
    typeof value.publicKeyHex !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.publicKeyHex) ||
    typeof value.ed25519_sig_hex !== "string" ||
    !/^[a-f0-9]{128}$/.test(value.ed25519_sig_hex) ||
    JSON.stringify(value) !== new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw)
  ) {
    throw new Error("Audit append intent has an invalid schema or noncanonical bytes");
  }
  const { ed25519_sig_hex: _signature, ...unsigned } = value;
  const trustedKey = normalizeAuditPublicKey(keyPair.pubKeyHex, "Audit signing key");
  if (value.publicKeyHex !== trustedKey) throw new Error("Audit append intent signing key is not trusted");
  if (!crypto.verify(
    null,
    Buffer.from(auditAppendIntentMaterial(unsigned as unknown as Omit<AuditAppendIntent, "ed25519_sig_hex">)),
    keyPair.publicKey,
    Buffer.from(value.ed25519_sig_hex, "hex"),
  )) {
    throw new Error("Audit append intent signature is invalid");
  }

  assertAuditWorkspaceBinding(cwd);
  if (value.workspaceId !== auditWorkspaceId(cwd) || value.workspace !== canonicalWorkspace(cwd)) {
    throw new Error("Audit append intent workspace identity or binding does not match");
  }
  const baseTip = value.baseTip === null
    ? null
    : validateAuditTip(value.baseTip, trustedKey, "Audit append intent base tip");
  if (baseTip === null && (typeof value.record !== "object" || value.record === null ||
      (value.record as Record<string, unknown>).index !== 1)) {
    throw new Error("Audit append intent has an invalid genesis base");
  }
  const recordTip = validateAuditTip(value.recordTip, trustedKey, "Audit append intent record tip");
  const record = validateLedgerRecord(
    value.record,
    (baseTip?.index ?? 0) + 1,
    baseTip?.hash ?? GENESIS_HASH,
    trustedKey,
    keyPair.publicKey,
  );
  if (recordTip.index !== record.index || recordTip.hash !== record.hash) {
    throw new Error("Audit append intent record tip does not match its record");
  }
  return { intent: value as unknown as AuditAppendIntent, identity };
}

export function truncateAuditLedger(file: string, identity: string, length: number): string {
  if (process.platform === "win32") return windowsAuditTruncate(file, identity, length);
  const fd = fs.openSync(file, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  try {
    const openedIdentity = assertOpenedAuditFile(fd, file);
    if (openedIdentity !== identity) throw new Error("Audit ledger changed before partial-write recovery");
    fs.ftruncateSync(fd, length);
    fs.fsyncSync(fd);
    const truncatedIdentity = fileIdentity(fd);
    if (fileIdentity(file) !== truncatedIdentity) throw new Error("Audit ledger changed while truncating a partial append");
    return truncatedIdentity;
  } finally {
    fs.closeSync(fd);
  }
}

export function appendAuditRecord(
  auditFile: string,
  inspection: LedgerInspection,
  record: S2LedgerEntry,
): void {
  const createLedger = !inspection.state.identity;
  const contents = Buffer.from(`${JSON.stringify(record)}\n`);
  let appendedIdentity: string;
  if (process.platform === "win32") {
    let expectedIdentity = inspection.state.identity;
    if (createLedger) {
      const fd = fs.openSync(auditFile, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        expectedIdentity = fileIdentity(fd);
        if (fs.fstatSync(fd).size !== 0) throw new Error("Audit ledger changed after intent validation");
      } finally {
        fs.closeSync(fd);
      }
    }
    if (!expectedIdentity) throw new Error("Audit ledger changed after intent validation");
    const restrict = createLedger ||
      hardenedAuditFilePermissions.get(auditFile) !== filePermissionIdentity(expectedIdentity);
    appendedIdentity = windowsAuditAppend(auditFile, expectedIdentity, contents, restrict);
  } else {
    let fd: number | undefined;
    try {
      fd = fs.openSync(
        auditFile,
        constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0) |
          (createLedger ? constants.O_CREAT | constants.O_EXCL : 0),
        0o600,
      );
      const openedIdentity = assertOpenedAuditFile(fd, auditFile);
      if (createLedger ? fs.fstatSync(fd).size !== 0 : openedIdentity !== inspection.state.identity) {
        throw new Error("Audit ledger changed after intent validation");
      }
      let identity = openedIdentity;
      if (hardenedAuditFilePermissions.get(auditFile) !== filePermissionIdentity(identity)) {
        fs.fchmodSync(fd, 0o600);
        identity = fileIdentity(fd);
        if (fileIdentity(auditFile) !== identity) throw new Error("Audit ledger changed while restricting permissions");
      }
      writeAllSync(fd, contents);
      fs.fsyncSync(fd);
      appendedIdentity = fileIdentity(fd);
      if (fileIdentity(auditFile) !== appendedIdentity) throw new Error("Audit ledger changed while appending");
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  restrictedAuditFiles.set(auditFile, appendedIdentity);
  hardenedAuditFilePermissions.set(auditFile, filePermissionIdentity(appendedIdentity));
  inspection.state.identity = appendedIdentity;
  inspection.hashes.push(record.hash);
  inspection.entriesVerified = record.index;
  inspection.state.index = record.index;
  inspection.state.lastBlockHash = record.hash;
  delete inspection.missing;
  if (createLedger) {
    syncDirectory(path.dirname(auditFile));
    hardenedAuditDataDirs.set(path.dirname(auditFile), auditTrustDirectoryIdentity(path.dirname(auditFile)));
  }
}

export function appendExactAuditRecord(
  cwd: string,
  inspection: LedgerInspection,
  record: S2LedgerEntry,
): void {
  appendAuditRecord(workspaceAuditPath(cwd, ["data", "gateway_audit.jsonl"]), inspection, record);
}

export function recoverPartialAuditAppend(
  cwd: string,
  keyPair: Pick<AuditKeyPair, "publicKey" | "pubKeyHex">,
  inspection: LedgerInspection,
  tip: AuditTip | undefined,
  intent: AuditAppendIntent,
): boolean {
  if (inspection.valid || !auditTipsEqual(tip, intent.baseTip) ||
      !inspection.raw || !inspection.state.identity) {
    return false;
  }
  const baseIndex = intent.baseTip?.index ?? 0;
  let baseLength = 0;
  if (baseIndex > 0) {
    let newline = -1;
    for (let i = 0; i < baseIndex; i++) {
      newline = inspection.raw.indexOf(0x0a, newline + 1);
      if (newline < 0) return false;
    }
    baseLength = newline + 1;
  }
  const suffix = inspection.raw.subarray(baseLength);
  const recordBytes = Buffer.from(`${JSON.stringify(intent.record)}\n`);
  if (suffix.length === 0 || suffix.length >= recordBytes.length ||
      !suffix.equals(recordBytes.subarray(0, suffix.length))) {
    return false;
  }
  const base = inspectAuditLedgerBytes(
    inspection.raw.subarray(0, baseLength),
    keyPair.pubKeyHex,
  );
  if (!base.valid || !ledgerEndsAt(base, baseIndex, intent.baseTip?.hash ?? GENESIS_HASH)) return false;
  const auditFile = workspaceAuditPath(cwd, ["data", "gateway_audit.jsonl"]);
  const truncatedIdentity = truncateAuditLedger(auditFile, inspection.state.identity, baseLength);
  base.state.identity = truncatedIdentity;
  base.raw = inspection.raw.subarray(0, baseLength);
  Object.assign(inspection, base);
  delete inspection.error;
  delete inspection.missing;
  appendExactAuditRecord(cwd, inspection, intent.record);
  return true;
}

export function recoverAuditAppendIntent(
  cwd: string,
  keyPair: Pick<AuditKeyPair, "publicKey" | "pubKeyHex">,
  inspection: LedgerInspection,
  tip: AuditTip | undefined,
  highwater?: AuditTip,
): AuditTip | undefined {
  const journal = readAuditAppendIntent(cwd, keyPair);
  if (!journal) {
    if (!inspection.valid) throw new Error(inspection.error || "Audit ledger verification failed");
    const rollbackError = ledgerRollbackError(inspection, tip, highwater);
    if (rollbackError) throw new Error(rollbackError);
    return tip;
  }
  const { intent } = journal;
  if (highwater && (intent.recordTip.index < highwater.index ||
      (intent.recordTip.index === highwater.index && intent.recordTip.hash !== highwater.hash) ||
      (intent.baseTip?.index ?? 0) > highwater.index)) {
    throw new Error("Audit append intent is stale behind the signed high-water tip");
  }
  if (!inspection.valid) {
    if (recoverPartialAuditAppend(cwd, keyPair, inspection, tip, intent)) {
      commitAuditTip(cwd, intent.recordTip);
      cleanupAuditAppendIntent(cwd, journal.identity);
      return intent.recordTip;
    }
    throw new Error(inspection.error || "Audit ledger verification failed");
  }
  const atBase = ledgerEndsAt(inspection, intent.baseTip?.index ?? 0, intent.baseTip?.hash ?? GENESIS_HASH);
  const atRecord = ledgerEndsAt(inspection, intent.record.index, intent.record.hash);

  if (auditTipsEqual(tip, intent.recordTip)) {
    if (!atRecord) throw new Error("Audit append intent tip is committed but its exact ledger record is missing");
    commitAuditTip(cwd, intent.recordTip);
    cleanupAuditAppendIntent(cwd, journal.identity);
    return intent.recordTip;
  }
  if (!auditTipsEqual(tip, intent.baseTip)) {
    throw new Error("Audit append intent does not match the current committed tip");
  }
  if (atBase) {
    appendExactAuditRecord(cwd, inspection, intent.record);
  } else if (!atRecord) {
    throw new Error("Audit append intent does not match the current ledger state");
  }
  commitAuditTip(cwd, intent.recordTip);
  cleanupAuditAppendIntent(cwd, journal.identity);
  return intent.recordTip;
}

export function ensureLedgerInitialized(cwd: string): { auditFile: string; state: LedgerState; tip: AuditTip | undefined; keyPair: AuditKeyPair } {
  const auditFile = workspaceAuditPath(cwd, ["data", "gateway_audit.jsonl"]);
  try {
    if (fs.existsSync(auditFile)) restrictPrivateFileOnce(auditFile);
    const keyPair = getOrCreateAuditKeyPairUnlocked(cwd);
    const inspection = inspectGatewayAuditLedger(auditFile, keyPair.pubKeyHex);
    const tip = readAuditTip(cwd, keyPair.pubKeyHex);
    const highwater = readAuditHighwater(cwd, keyPair.pubKeyHex);
    const committedTip = recoverAuditAppendIntent(cwd, keyPair, inspection, tip, highwater);
    if (inspection.state.identity) {
      const identity = restrictPrivateFileOnce(auditFile);
      if (identityWithoutChangeTime(identity) !== identityWithoutChangeTime(inspection.state.identity)) {
        throw new Error("Audit ledger changed after verification");
      }
      inspection.state.identity = identity;
    }
    return { auditFile, state: inspection.state, tip: committedTip, keyPair };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot resume gateway audit ledger at ${auditFile}: ${detail}`, { cause: error });
  }
}

