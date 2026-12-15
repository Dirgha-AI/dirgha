/**
 * Canonical `dirgha.evidence-bundle/1` file support for Desktop.
 *
 * The wire rules mirror packages/control-plane/src/evidence/verify.ts: every
 * receipt is schema-checked, its Ed25519 signature is checked over RFC 8785 JSON
 * without the signature member, and the issuer must equal the pinned key's
 * SPKI SHA-256 fingerprint. Bundle metadata is descriptive, not signed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const EVIDENCE_BUNDLE_SCHEMA = "dirgha.evidence-bundle/1";
export const DECISION_RECEIPT_SCHEMA = "dirgha.decision-receipt/1";
export const EVIDENCE_CHECKPOINT_SCHEMA = "dirgha.evidence-checkpoint/1";

const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const DECISIONS = new Set(["ALLOW", "DENY", "INDETERMINATE", "ESCALATE"]);
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

type JsonRecord = Record<string, unknown>;

export interface EvidenceReceipt extends JsonRecord {
  schema: typeof DECISION_RECEIPT_SCHEMA;
  actionId: string;
  decision: string;
  reasonCode: string;
  issuedAt: string;
  issuer: string | null;
  signature: {
    alg: "Ed25519";
    kid: string;
    value: string;
  } | null;
}

export interface EvidenceBundle extends JsonRecord {
  schema: typeof EVIDENCE_BUNDLE_SCHEMA;
  bundleId?: string;
  createdAt: string;
  scope: string | null;
  limitations: unknown[];
  receipts: EvidenceReceipt[];
}

export type EvidenceVerificationError =
  | string
  | { index: number; errors: string[] };

export interface EvidenceVerification {
  ok: boolean;
  errors: EvidenceVerificationError[];
  verified: number;
}

export interface EvidenceCrypto {
  subtle: {
    importKey(
      format: "spki",
      keyData: ArrayBuffer,
      algorithm: { name: "Ed25519" },
      extractable: boolean,
      keyUsages: ["verify"],
    ): Promise<unknown>;
    verify(
      algorithm: { name: "Ed25519" },
      key: unknown,
      signature: ArrayBuffer,
      data: ArrayBuffer,
    ): Promise<boolean>;
    digest(algorithm: { name: "SHA-256" }, data: ArrayBuffer): Promise<ArrayBuffer>;
  };
}

export type EvidenceVerifier = (
  bundle: EvidenceBundle,
  publicKeyPem: string,
) => Promise<EvidenceVerification>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasBundleShape(value: unknown): value is EvidenceBundle {
  return (
    isRecord(value) &&
    value.schema === EVIDENCE_BUNDLE_SCHEMA &&
    Array.isArray(value.receipts) &&
    isNonEmptyString(value.createdAt) &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    (value.scope === null || typeof value.scope === "string") &&
    Array.isArray(value.limitations) &&
    (value.bundleId === undefined || typeof value.bundleId === "string")
  );
}

/** Parse the file envelope. Receipt and checkpoint validation happen during verification. */
export function parseEvidenceBundle(text: string): EvidenceBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(
      `Malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!hasBundleShape(parsed)) {
    throw new Error(
      `Unsupported evidence bundle: incomplete or invalid envelope; expected schema "${EVIDENCE_BUNDLE_SCHEMA}", a receipts array, a valid createdAt, a string or null scope, and a limitations array.`,
    );
  }
  return parsed as EvidenceBundle;
}

/** RFC 8785 JSON Canonicalization Scheme for JSON values. */
export function canonicalizeEvidenceJson(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "number") {
    if (!Number.isFinite(value as number)) {
      throw new Error("RFC 8785 cannot serialize a non-finite number.");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (type === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value
      .map((item) =>
        item === undefined ? "null" : canonicalizeEvidenceJson(item),
      )
      .join(",")}]`;
  }
  if (type === "object") {
    const record = value as JsonRecord;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalizeEvidenceJson(record[key])}`,
      )
      .join(",")}}`;
  }
  throw new Error(`RFC 8785 cannot serialize a value of type "${type}".`);
}

/** Canonical bundle bytes with the same trailing newline convention as exports. */
export function exportEvidenceBundle(bundle: EvidenceBundle): string {
  if (!hasBundleShape(bundle)) {
    throw new Error("Unsupported evidence bundle.");
  }
  return `${canonicalizeEvidenceJson(bundle)}\n`;
}

/** A stable filename derived only from the loaded bundle, never the clock. */
export function evidenceBundleFilename(bundle: EvidenceBundle): string {
  const identity =
    (typeof bundle.bundleId === "string" && bundle.bundleId) ||
    (typeof bundle.createdAt === "string" && bundle.createdAt) ||
    "bundle";
  const safe = identity
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);
  return `dirgha-evidence-${safe || "bundle"}.json`;
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function decodeBase64(value: string, urlSafe: boolean): Uint8Array | null {
  const alphabet = urlSafe
    ? "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    : "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = value.replace(/=+$/g, "");
  if (clean.length % 4 === 1) return null;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of clean) {
    const digit = alphabet.indexOf(character);
    if (digit < 0) return null;
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(bytes);
}

function encodeBase64Url(bytes: Uint8Array): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let encoded = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const remaining = bytes.length - index;
    const chunk =
      (bytes[index]! << 16) |
      ((bytes[index + 1] ?? 0) << 8) |
      (bytes[index + 2] ?? 0);
    encoded += alphabet[(chunk >> 18) & 63];
    encoded += alphabet[(chunk >> 12) & 63];
    encoded += remaining > 1 ? alphabet[(chunk >> 6) & 63] : "";
    encoded += remaining > 2 ? alphabet[chunk & 63] : "";
  }
  return encoded;
}

function decodeSignature(value: string): Uint8Array | null {
  if (!BASE64URL_RE.test(value)) return null;
  const bytes = decodeBase64(value, true);
  return bytes?.length === 64 && encodeBase64Url(bytes) === value ? bytes : null;
}

function publicKeyBytes(publicKeyPem: string): ArrayBuffer {
  const match = publicKeyPem.match(
    /-----BEGIN PUBLIC KEY-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END PUBLIC KEY-----/,
  );
  if (!match) {
    throw new Error(
      "Invalid verification key: paste a PEM Ed25519 PUBLIC KEY block.",
    );
  }
  const bytes = decodeBase64(match[1]!.replace(/\s/g, ""), false);
  if (!bytes || bytes.length === 0) {
    throw new Error("Invalid verification key: malformed PUBLIC KEY block.");
  }
  return arrayBuffer(bytes);
}

function receiptErrors(receipt: JsonRecord): string[] {
  const errors: string[] = [];
  if (receipt.schema !== DECISION_RECEIPT_SCHEMA) {
    errors.push("unsupported receipt schema");
  }
  if (typeof receipt.decision !== "string" || !DECISIONS.has(receipt.decision)) {
    errors.push("invalid decision");
  }
  if (
    typeof receipt.actionDigest !== "string" ||
    !/^sha256:[A-Za-z0-9_-]{16,}$/.test(receipt.actionDigest)
  ) {
    errors.push("invalid action digest");
  }
  if (!isNonEmptyString(receipt.actionId)) errors.push("invalid actionId");
  if (!isNonEmptyString(receipt.reasonCode)) errors.push("invalid reasonCode");
  if (!isRecord(receipt.policy)) errors.push("invalid policy");
  for (const key of ["approvals", "obligations", "evidenceRefs"] as const) {
    if (!Array.isArray(receipt[key])) {
      errors.push(`invalid ${key}: expected an array`);
    }
  }
  if (
    !isNonEmptyString(receipt.issuedAt) ||
    !Number.isFinite(Date.parse(receipt.issuedAt))
  ) {
    errors.push("invalid issuedAt");
  }
  return errors;
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function checkpointErrors(checkpoint: unknown): string[] {
  if (!isRecord(checkpoint)) return ["unsupported checkpoint schema"];
  const errors: string[] = [];
  if (checkpoint.schema !== EVIDENCE_CHECKPOINT_SCHEMA) {
    errors.push("unsupported checkpoint schema");
  }
  if (
    typeof checkpoint.count !== "number" ||
    !Number.isSafeInteger(checkpoint.count) ||
    checkpoint.count < 0
  ) {
    errors.push("invalid checkpoint count");
  }
  if (
    typeof checkpoint.headDigest !== "string" ||
    !SHA256_DIGEST_RE.test(checkpoint.headDigest)
  ) {
    errors.push("invalid checkpoint headDigest");
  }
  if (
    typeof checkpoint.chainDigest !== "string" ||
    !SHA256_DIGEST_RE.test(checkpoint.chainDigest)
  ) {
    errors.push("invalid checkpoint chainDigest");
  }
  if (
    !isNonEmptyString(checkpoint.createdAt) ||
    !Number.isFinite(Date.parse(checkpoint.createdAt))
  ) {
    errors.push("invalid checkpoint createdAt");
  }
  return errors;
}

/** Verify the signed checkpoint that binds the covered receipt prefix. */
async function verifyCheckpoint(
  bundle: EvidenceBundle,
  expectedIssuer: string,
  key: unknown,
  cryptoApi: EvidenceCrypto,
): Promise<string[]> {
  if (bundle.checkpoint === undefined || bundle.checkpoint === null) return [];
  const checkpoint = bundle.checkpoint;
  const errors = checkpointErrors(checkpoint);
  if (!isRecord(checkpoint)) return errors;
  const signature = checkpoint.signature;
  if (!isRecord(signature) || signature.alg !== "Ed25519") {
    return [...errors, "missing or unsupported checkpoint signature"];
  }
  if (!isNonEmptyString(signature.kid) || typeof signature.value !== "string") {
    return [...errors, "incomplete checkpoint signature envelope"];
  }
  if (!isNonEmptyString(checkpoint.issuer)) errors.push("invalid checkpoint issuer");
  else if (checkpoint.issuer !== expectedIssuer) {
    errors.push("checkpoint issuer does not match verification key");
  }
  const signatureBytes = decodeSignature(signature.value);
  if (!signatureBytes) return [...errors, "checkpoint signature encoding invalid"];
  try {
    const { signature: _signature, ...payload } = checkpoint;
    const valid = await cryptoApi.subtle.verify(
      { name: "Ed25519" },
      key,
      arrayBuffer(signatureBytes),
      arrayBuffer(new TextEncoder().encode(canonicalizeEvidenceJson(payload))),
    );
    if (!valid) errors.push("checkpoint signature verification failed");
  } catch (error) {
    errors.push(
      `checkpoint signature verification failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (errors.length > 0) return errors;
  const count = checkpoint.count as number;
  if (bundle.receipts.length < count) {
    return [`truncated: checkpoint covers ${count} receipts but only ${bundle.receipts.length} are present`];
  }
  const prefix = bundle.receipts.slice(0, count);
  try {
    const headDigest = `sha256:${await sha256Hex(
      await cryptoApi.subtle.digest(
        { name: "SHA-256" },
        arrayBuffer(new TextEncoder().encode(canonicalizeEvidenceJson(prefix[prefix.length - 1] ?? null))),
      ),
    )}`;
    const chainDigest = `sha256:${await sha256Hex(
      await cryptoApi.subtle.digest(
        { name: "SHA-256" },
        arrayBuffer(new TextEncoder().encode(prefix.map(canonicalizeEvidenceJson).join("\n"))),
      ),
    )}`;
    if (checkpoint.headDigest !== headDigest) errors.push("checkpoint headDigest mismatch");
    if (checkpoint.chainDigest !== chainDigest) errors.push("checkpoint chainDigest mismatch");
  } catch (error) {
    errors.push(
      `checkpoint digest verification failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return errors;
}

/**
 * Verify a loaded bundle offline against an explicitly supplied pinned key.
 * Missing analysis is a failure result; it is never reported as verified.
 */
export async function verifyEvidenceBundle(
  bundle: unknown,
  publicKeyPem: string,
  cryptoApi: EvidenceCrypto = globalThis.crypto as unknown as EvidenceCrypto,
): Promise<EvidenceVerification> {
  if (!hasBundleShape(bundle)) {
    return {
      ok: false,
      errors: ["unsupported evidence bundle"],
      verified: 0,
    };
  }
  if (bundle.receipts.length === 0) {
    return {
      ok: false,
      errors: ["evidence bundle has no receipts"],
      verified: 0,
    };
  }
  if (!publicKeyPem.trim()) {
    return {
      ok: false,
      errors: ["missing verification key"],
      verified: 0,
    };
  }
  if (!cryptoApi?.subtle) {
    return {
      ok: false,
      errors: ["offline verification requires Web Crypto support"],
      verified: 0,
    };
  }

  let der: ArrayBuffer;
  let key: unknown;
  let expectedIssuer: string;
  try {
    der = publicKeyBytes(publicKeyPem);
    key = await cryptoApi.subtle.importKey(
      "spki",
      der,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    // Reuse the supplied implementation for digest as well as verify so tests
    // and hosts exercise one explicit crypto capability.
    const digest = await cryptoApi.subtle.digest({ name: "SHA-256" }, der);
    expectedIssuer = `key:sha256:${Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("")}`;
  } catch (error) {
    return {
      ok: false,
      errors: [
        `invalid verification key: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ],
      verified: 0,
    };
  }

  const errors: EvidenceVerificationError[] = [
    ...(await verifyCheckpoint(bundle, expectedIssuer, key, cryptoApi)),
  ];
  let verified = 0;
  for (const [index, receipt] of bundle.receipts.entries()) {
    if (!isRecord(receipt)) {
      errors.push({ index, errors: ["receipt must be an object"] });
      continue;
    }
    const failures = receiptErrors(receipt);
    const signature = receipt.signature;
    if (!isRecord(signature) || signature.alg !== "Ed25519") {
      failures.push("missing or unsupported signature");
      errors.push({ index, errors: failures });
      continue;
    }
    if (!isNonEmptyString(signature.kid) || typeof signature.value !== "string") {
      failures.push("incomplete signature envelope");
      errors.push({ index, errors: failures });
      continue;
    }
    if (receipt.issuer !== expectedIssuer) {
      failures.push("issuer does not match verification key");
    }
    const signatureBytes =
      typeof signature.value === "string"
        ? decodeSignature(signature.value)
        : null;
    if (!signatureBytes) {
      failures.push("signature encoding invalid");
      errors.push({ index, errors: failures });
      continue;
    }
    try {
      const { signature: _signature, ...payload } = receipt;
      const bytes = arrayBuffer(
        new TextEncoder().encode(canonicalizeEvidenceJson(payload)),
      );
      const valid = await cryptoApi.subtle.verify(
        { name: "Ed25519" },
        key,
        arrayBuffer(signatureBytes),
        bytes,
      );
      if (!valid) failures.push("signature verification failed");
    } catch (error) {
      failures.push(
        `signature verification failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (failures.length === 0) verified += 1;
    else errors.push({ index, errors: failures });
  }
  return { ok: errors.length === 0, errors, verified };
}
