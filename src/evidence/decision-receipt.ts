/**
 * Standalone, offline-verifiable decision evidence for Dirgha.
 *
 * A decision receipt records what the core decided about an exact action. It
 * links evaluation evidence and outcome attestations by reference; it does not
 * turn either of them into permission to act. A valid signature proves
 * integrity and authorship, not truth, safety, or successful execution.
 *
 * Canonicalization and SHA-256 use the dependency-free evidence helper.
 * Ed25519 uses the same Node.js primitive as the policy module directly because its
 * manifest helper injects extra signed envelope fields that are not part of
 * the frozen `dirgha.decision-receipt/1` schema.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import type { EvidenceReference } from "../modules/contracts.js";
import { isDecision, type Decision } from "../modules/decisions.js";
import { canonicalizeJcs, publicKeyFingerprint, sha256Hex } from "./canonical.js";
import {
  checkpointReceiptErrors,
  type EvidenceCheckpoint,
} from "./checkpoint.js";

export const DECISION_RECEIPT_SCHEMA = "dirgha.decision-receipt/1" as const;
export const EVIDENCE_BUNDLE_SCHEMA = "dirgha.evidence-bundle/1" as const;

export interface DecisionReceiptSignature {
  alg: "Ed25519";
  kid: string;
  value: string;
}

export interface DecisionReceipt {
  schema: typeof DECISION_RECEIPT_SCHEMA;
  receiptId?: string;
  actionId: string;
  actionDigest: string;
  decision: Decision;
  reasonCode: string;
  policy: Record<string, unknown>;
  approvals: unknown[];
  obligations: unknown[];
  evidenceRefs: EvidenceReference[];
  outcomeRef: EvidenceReference | null;
  issuedAt: string;
  issuer: string | null;
  /**
   * Per-field SHA-256 digests (`sha256:<hex>`) over each signed field,
   * computed at creation/signing time and covered by the receipt signature.
   * They let the verifier name the exact field a tamper changed
   * (`tampered field: decision`) instead of only reporting that the
   * signature failed. Optional for legacy receipts signed before this
   * field existed; legacy receipts still verify by signature alone, and
   * verifiers that predate the field ignore it (the signature covers the
   * whole payload either way).
   */
  fieldDigests?: Record<string, string>;
  signature: DecisionReceiptSignature | null;
}

export interface DecisionReceiptInput {
  receiptId?: string;
  actionId: string;
  actionDigest: string;
  decision: Decision;
  reasonCode: string;
  policy: Record<string, unknown>;
  approvals?: readonly unknown[];
  obligations?: readonly unknown[];
  evidenceRefs?: readonly EvidenceReference[];
  outcomeRef?: EvidenceReference | null;
  issuedAt?: string;
  issuer?: string | null;
}

export interface ReceiptVerificationResult {
  ok: boolean;
  errors: string[];
}

export interface EvidenceBundleMetadata {
  bundleId?: string;
  createdAt?: string;
  scope?: string | null;
  limitations?: readonly unknown[];
  /**
   * Signed ledger checkpoint covering `receipts` (see `checkpoint.ts`).
   * Attached by `EvidenceLedger.export()` when a checkpoint file exists, so
   * an exported JSON bundle carries its own truncation evidence. JSONL
   * export carries receipts only and therefore no checkpoint.
   */
  checkpoint?: EvidenceCheckpoint | null;
}

export interface EvidenceBundle {
  schema: typeof EVIDENCE_BUNDLE_SCHEMA;
  bundleId?: string;
  createdAt: string;
  scope: string | null;
  limitations: unknown[];
  receipts: DecisionReceipt[];
  checkpoint?: EvidenceCheckpoint | null;
}

export interface BundleReceiptFailure {
  /** Zero-based index in `EvidenceBundle.receipts`. */
  index: number;
  errors: string[];
}

export interface BundleVerificationResult {
  ok: boolean;
  errors: Array<string | BundleReceiptFailure>;
  verified: number;
}

type CryptoKey = string | KeyObject;

const SHA256_DIGEST_RE = /^sha256:[A-Za-z0-9_-]{16,}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isIssuedAt(value: unknown): value is string {
  return isNonEmptyString(value) && Number.isFinite(Date.parse(value));
}

function asPublicKey(publicKey: CryptoKey): KeyObject {
  return typeof publicKey === "string" || publicKey.type !== "public"
    ? createPublicKey(publicKey)
    : publicKey;
}

/**
 * Signed payload fields covered by `fieldDigests`. Everything in the
 * payload except `signature` and `fieldDigests` itself.
 */
const SIGNED_RECEIPT_FIELDS = [
  "schema",
  "receiptId",
  "actionId",
  "actionDigest",
  "decision",
  "reasonCode",
  "policy",
  "approvals",
  "obligations",
  "evidenceRefs",
  "outcomeRef",
  "issuedAt",
  "issuer",
] as const;

const FIELD_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

function fieldDigest(value: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJcs({ v: value === undefined ? null : value }))}`;
}

function computeFieldDigests(payload: Record<string, unknown>): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const field of SIGNED_RECEIPT_FIELDS) {
    digests[field] = fieldDigest(payload[field]);
  }
  return digests;
}

/**
 * Fields whose current value disagrees with their signed digest. A mismatch
 * means the field value or its digest was changed after signing; either way
 * the pair is inconsistent and verification fails. This is what lets a
 * tamper error name the field instead of only the signature.
 */
function tamperedFieldErrors(receipt: Record<string, unknown>): string[] {
  const digests = receipt.fieldDigests;
  if (!isRecord(digests)) return [];
  const errors: string[] = [];
  for (const field of SIGNED_RECEIPT_FIELDS) {
    const expected = digests[field];
    if (typeof expected !== "string" || !FIELD_DIGEST_RE.test(expected)) continue;
    let actual: string;
    try {
      actual = fieldDigest(receipt[field]);
    } catch {
      continue;
    }
    if (actual !== expected) errors.push(`tampered field: ${field}`);
  }
  return errors;
}

function receiptErrors(receipt: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (receipt.schema !== DECISION_RECEIPT_SCHEMA) errors.push("unsupported receipt schema");
  if (!isDecision(receipt.decision)) errors.push("invalid decision");
  if (typeof receipt.actionDigest !== "string" || !SHA256_DIGEST_RE.test(receipt.actionDigest)) {
    errors.push("invalid action digest");
  }
  if (!isNonEmptyString(receipt.actionId)) errors.push("invalid actionId");
  if (!isNonEmptyString(receipt.reasonCode)) errors.push("invalid reasonCode");
  if (!isRecord(receipt.policy)) errors.push("invalid policy");
  for (const key of ["approvals", "obligations", "evidenceRefs"] as const) {
    if (!Array.isArray(receipt[key])) errors.push(`invalid ${key}: expected an array`);
  }
  if (!isIssuedAt(receipt.issuedAt)) errors.push("invalid issuedAt");
  if (receipt.fieldDigests !== undefined) {
    const digests = receipt.fieldDigests;
    if (
      !isRecord(digests) ||
      Object.entries(digests).some(
        ([field, digest]) =>
          !(SIGNED_RECEIPT_FIELDS as readonly string[]).includes(field) ||
          typeof digest !== "string" ||
          !FIELD_DIGEST_RE.test(digest),
      )
    ) {
      errors.push("invalid fieldDigests");
    }
  }
  return errors;
}

function unsignedPayload(receipt: Record<string, unknown>): Record<string, unknown> {
  const { signature: _signature, ...payload } = receipt;
  return payload;
}

function assertReceiptForSigning(receipt: unknown): asserts receipt is DecisionReceipt {
  if (!isRecord(receipt) || receipt.schema !== DECISION_RECEIPT_SCHEMA) {
    throw new Error("unsupported receipt schema");
  }
  const errors = receiptErrors(receipt);
  if (errors.length > 0) throw new Error(errors.join("; "));
}

/** Create an unsigned canonical decision receipt. No execution is authorized. */
export function createDecisionReceipt(input: DecisionReceiptInput): DecisionReceipt {
  if (!isRecord(input)) throw new Error("receipt input must be an object");
  if (!isDecision(input.decision)) {
    throw new Error("decision must be one of ALLOW, DENY, INDETERMINATE, ESCALATE");
  }
  if (typeof input.actionDigest !== "string" || !SHA256_DIGEST_RE.test(input.actionDigest)) {
    throw new Error("actionDigest must be a sha256 digest");
  }
  for (const key of ["approvals", "obligations", "evidenceRefs"] as const) {
    if (input[key] !== undefined && !Array.isArray(input[key])) {
      throw new Error(`${key} must be an array`);
    }
  }
  if (input.issuer !== undefined && input.issuer !== null && !isNonEmptyString(input.issuer)) {
    throw new Error("issuer must be a non-empty string or null");
  }

  const receipt: DecisionReceipt = {
    schema: DECISION_RECEIPT_SCHEMA,
    receiptId: input.receiptId,
    actionId: input.actionId,
    actionDigest: input.actionDigest,
    decision: input.decision,
    reasonCode: input.reasonCode,
    policy: input.policy,
    approvals: [...(input.approvals ?? [])],
    obligations: [...(input.obligations ?? [])],
    evidenceRefs: [...(input.evidenceRefs ?? [])],
    outcomeRef: input.outcomeRef ?? null,
    issuedAt: input.issuedAt ?? new Date().toISOString(),
    issuer: input.issuer ?? null,
    signature: null,
  };
  const errors = receiptErrors(receipt as unknown as Record<string, unknown>);
  if (errors.length > 0) throw new Error(errors.join("; "));
  receipt.fieldDigests = computeFieldDigests(
    receipt as unknown as Record<string, unknown>,
  );
  return receipt;
}

/**
 * Sign the exact returned unsigned payload, including its issuer. An explicit
 * issuer is preserved so verification can reject a receipt signed under a
 * mismatched identity instead of silently rewriting it.
 */
export function signReceipt(
  receipt: DecisionReceipt,
  privateKey: CryptoKey,
  keyId: string,
): DecisionReceipt {
  assertReceiptForSigning(receipt);
  const issuer = receipt.issuer ?? publicKeyFingerprint(privateKey);
  // Digests are (re)computed over the exact payload being signed, after the
  // issuer is resolved, so a receipt created with `issuer: null` still
  // carries digests that match its signed form.
  const base = { ...receipt, issuer };
  const fieldDigests = computeFieldDigests(base as unknown as Record<string, unknown>);
  const payload = unsignedPayload({ ...base, fieldDigests });
  const privateKeyObject = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const signature = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKeyObject,
  ).toString("base64url");

  return {
    ...base,
    fieldDigests,
    signature: { alg: "Ed25519", kid: keyId, value: signature },
  };
}

function verifyReceiptWithIssuer(
  receipt: unknown,
  publicKey: CryptoKey,
  expectedIssuer: string,
): ReceiptVerificationResult {
  if (!isRecord(receipt)) return { ok: false, errors: ["unsupported receipt schema"] };

  const errors = receiptErrors(receipt);
  errors.push(...tamperedFieldErrors(receipt));
  const signature = receipt.signature;
  if (!isRecord(signature) || signature.alg !== "Ed25519") {
    return { ok: false, errors: [...errors, "missing or unsupported signature"] };
  }
  if (!isNonEmptyString(signature.kid) || typeof signature.value !== "string") {
    return { ok: false, errors: [...errors, "incomplete signature envelope"] };
  }
  if (!isNonEmptyString(receipt.issuer)) {
    errors.push("invalid issuer");
  } else if (receipt.issuer !== expectedIssuer) {
    errors.push("issuer does not match verification key");
  }

  if (!BASE64URL_RE.test(signature.value)) {
    errors.push("signature encoding invalid");
    return { ok: false, errors };
  }
  const signatureBytes = Buffer.from(signature.value, "base64url");
  if (signatureBytes.length !== 64 || signatureBytes.toString("base64url") !== signature.value) {
    errors.push("signature encoding invalid");
    return { ok: false, errors };
  }

  try {
    const payloadBytes = Buffer.from(canonicalizeJcs(unsignedPayload(receipt)), "utf8");
    if (!cryptoVerify(null, payloadBytes, asPublicKey(publicKey), signatureBytes)) {
      errors.push("signature verification failed");
    }
  } catch (error) {
    errors.push(`signature verification failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  return { ok: errors.length === 0, errors };
}

/** Verify a receipt offline against a trusted Ed25519 public key. Fails closed. */
export function verifyReceipt(
  receipt: unknown,
  publicKey: CryptoKey,
): ReceiptVerificationResult {
  if (!isRecord(receipt)) return { ok: false, errors: ["unsupported receipt schema"] };
  let expectedIssuer: string;
  try {
    expectedIssuer = publicKeyFingerprint(publicKey);
  } catch (error) {
    return {
      ok: false,
      errors: [`invalid verification key: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  return verifyReceiptWithIssuer(receipt, publicKey, expectedIssuer);
}

/** Group receipts for transport. Bundle creation does not grant permission. */
export function createEvidenceBundle(
  receipts: readonly DecisionReceipt[],
  metadata: EvidenceBundleMetadata = {},
): EvidenceBundle {
  if (!Array.isArray(receipts)) throw new Error("receipts must be an array");
  return {
    schema: EVIDENCE_BUNDLE_SCHEMA,
    bundleId: metadata.bundleId,
    createdAt: metadata.createdAt ?? new Date().toISOString(),
    scope: metadata.scope ?? null,
    limitations: [...(metadata.limitations ?? [])],
    receipts: [...receipts],
    // Only present when a checkpoint is supplied, so bundles created
    // without one keep their exact legacy JSON shape.
    ...(metadata.checkpoint !== undefined ? { checkpoint: metadata.checkpoint } : {}),
  };
}

/** Export one canonical receipt per line, with a trailing newline. */
export function exportJsonl(bundle: unknown): string {
  if (!isRecord(bundle) || bundle.schema !== EVIDENCE_BUNDLE_SCHEMA || !Array.isArray(bundle.receipts)) {
    throw new Error("unsupported evidence bundle");
  }
  return `${bundle.receipts.map((receipt) => canonicalizeJcs(receipt)).join("\n")}\n`;
}

/** Parse JSONL receipts. Blank lines are ignored; malformed JSON throws. */
export function parseJsonl(text: string): DecisionReceipt[] {
  if (typeof text !== "string") throw new Error("JSONL input must be a string");
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as DecisionReceipt);
}

/** Parse a JSON bundle without hiding malformed input behind an empty result. */
export function parseEvidenceBundle(text: string): unknown {
  if (typeof text !== "string") throw new Error("evidence input must be a string");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("malformed evidence JSON");
  }
}

/** Verify every receipt and report each failure by its zero-based index. */
export function verifyBundle(
  bundle: unknown,
  publicKey: CryptoKey,
): BundleVerificationResult {
  if (!isRecord(bundle) || bundle.schema !== EVIDENCE_BUNDLE_SCHEMA || !Array.isArray(bundle.receipts)) {
    return { ok: false, errors: ["unsupported evidence bundle"], verified: 0 };
  }

  let expectedIssuer: string;
  try {
    expectedIssuer = publicKeyFingerprint(publicKey);
  } catch (error) {
    return {
      ok: false,
      errors: [`invalid verification key: ${error instanceof Error ? error.message : String(error)}`],
      verified: 0,
    };
  }

  // A bundle may carry a signed checkpoint (JSON bundles exported from a
  // ledger do). Its failures are bundle-level strings, reported before the
  // per-receipt failures; a truncated bundle names `truncated` here even
  // though every remaining receipt verifies individually.
  const checkpointErrors: string[] =
    bundle.checkpoint !== undefined && bundle.checkpoint !== null
      ? checkpointReceiptErrors(bundle.checkpoint, bundle.receipts, publicKey)
      : [];

  if (bundle.receipts.length === 0) {
    return checkpointErrors.length > 0
      ? { ok: false, errors: checkpointErrors, verified: 0 }
      : { ok: false, errors: ["evidence bundle has no receipts"], verified: 0 };
  }

  const failures: BundleReceiptFailure[] = [];
  let verified = 0;
  for (let index = 0; index < bundle.receipts.length; index += 1) {
    const result = verifyReceiptWithIssuer(bundle.receipts[index], publicKey, expectedIssuer);
    if (result.ok) verified += 1;
    else failures.push({ index, errors: result.errors });
  }
  return {
    ok: failures.length === 0 && checkpointErrors.length === 0,
    errors: [...checkpointErrors, ...failures],
    verified,
  };
}

// -- DSSE export (SCITT-decision slice, 2026-12-10) ---------------------------
// Offline DSSE envelope around a canonical signed receipt: payload is the
// canonical receipt JSON (base64), signature is Ed25519 over the DSSE PAE.
// Verification re-checks BOTH the inner receipt signature/issuer binding and
// the outer DSSE signature, against the same pinned public key. A valid
// envelope proves integrity/authorship only — never permission or truth.

export const DSSE_RECEIPT_PAYLOAD_TYPE = "application/vnd.dirgha.decision-receipt.v1+json" as const;

export interface DsseSignature {
  keyid: string;
  sig: string;
}

export interface DsseEnvelope {
  payloadType: string;
  payload: string;
  signatures: DsseSignature[];
}

export interface DsseVerificationResult {
  ok: boolean;
  errors: string[];
}

/** DSSE pre-auth encoding: `DSSEv1 SP LEN(type) SP type SP LEN(payload) SP payload`. */
export function dssePae(payloadType: string, payload: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from("DSSEv1 ", "utf8"),
    Buffer.from(String(Buffer.byteLength(payloadType, "utf8")), "utf8"),
    Buffer.from(" ", "utf8"),
    Buffer.from(payloadType, "utf8"),
    Buffer.from(" ", "utf8"),
    Buffer.from(String(payload.length), "utf8"),
    Buffer.from(" ", "utf8"),
    payload,
  ]);
}

function decodeBase64Strict(value: string): Buffer | null {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
}

/** Wrap a signed receipt in a DSSE envelope. Throws if the receipt is unsigned. */
export function exportDsseReceipt(
  receipt: DecisionReceipt,
  privateKey: CryptoKey,
  keyId?: string,
): DsseEnvelope {
  assertReceiptForSigning(receipt);
  if (!isRecord(receipt.signature) || receipt.signature.alg !== "Ed25519") {
    throw new Error("DSSE export requires a signed receipt");
  }
  const payload = Buffer.from(canonicalizeJcs(receipt), "utf8");
  const privateKeyObject = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const sig = cryptoSign(null, dssePae(DSSE_RECEIPT_PAYLOAD_TYPE, payload), privateKeyObject).toString("base64");
  return {
    payloadType: DSSE_RECEIPT_PAYLOAD_TYPE,
    payload: payload.toString("base64"),
    signatures: [{ keyid: keyId ?? receipt.signature.kid, sig }],
  };
}

/** Verify a DSSE receipt envelope offline against a pinned public key. Fails closed. */
export function verifyDsseReceipt(
  envelope: unknown,
  publicKey: CryptoKey,
): DsseVerificationResult {
  if (!isRecord(envelope)) return { ok: false, errors: ["envelope must be an object"] };
  if (envelope.payloadType !== DSSE_RECEIPT_PAYLOAD_TYPE) {
    return { ok: false, errors: ["unsupported DSSE payloadType"] };
  }
  if (typeof envelope.payload !== "string" || !Array.isArray(envelope.signatures)) {
    return { ok: false, errors: ["incomplete DSSE envelope"] };
  }
  const payload = decodeBase64Strict(envelope.payload);
  if (payload === null) return { ok: false, errors: ["payload encoding invalid"] };

  let receipt: unknown;
  try {
    receipt = JSON.parse(payload.toString("utf8")) as unknown;
  } catch {
    return { ok: false, errors: ["payload is not JSON"] };
  }
  const inner = verifyReceipt(receipt, publicKey);
  if (!inner.ok) return { ok: false, errors: inner.errors };

  const kid = isRecord(receipt) && isRecord(receipt.signature) ? receipt.signature.kid : undefined;
  const pae = dssePae(DSSE_RECEIPT_PAYLOAD_TYPE, payload);
  let publicKeyObject: ReturnType<typeof createPublicKey>;
  try {
    publicKeyObject = createPublicKey(publicKey);
  } catch (error) {
    return { ok: false, errors: [`invalid verification key: ${error instanceof Error ? error.message : String(error)}`] };
  }
  let matched = false;
  for (const entry of envelope.signatures) {
    if (!isRecord(entry) || typeof entry.sig !== "string") continue;
    if (typeof kid === "string" && entry.keyid !== kid) continue;
    const sigBytes = decodeBase64Strict(entry.sig);
    if (sigBytes === null || sigBytes.length !== 64) continue;
    try {
      if (cryptoVerify(null, pae, publicKeyObject, sigBytes)) matched = true;
    } catch {
      // A malformed candidate never counts as a match.
    }
  }
  return matched
    ? { ok: true, errors: [] }
    : { ok: false, errors: ["DSSE signature verification failed"] };
}
