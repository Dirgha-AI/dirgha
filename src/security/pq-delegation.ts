/**
 * Post-quantum capability delegation and hybrid sealed handoff envelopes.
 *
 * Tokens are signed with a hybrid Ed25519 + ML-DSA-44 (FIPS 204) key and
 * attenuate monotonically: a child may only narrow allowedTools, maxBudgetUsd
 * or expiresAt (at least one strictly), never relax requirePq and never change
 * the parent token hash. Escalation, broken chains, tampered signatures,
 * expired/not-yet-valid tokens and classical downgrades all fail closed.
 *
 * Sealed handoff envelopes derive a 256-bit key from X25519 AND ML-KEM-768
 * (FIPS 203) via HKDF-SHA-256, then encrypt JSON with AES-256-GCM whose AAD
 * binds schema, alg, traceId, senderId, recipientId, ephemeral X25519 key and
 * ML-KEM ciphertext, so harvest-now-decrypt-later and tampering fail closed.
 * Real primitives only: node:crypto plus @noble/post-quantum (MIT).
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

export const HYBRID_SIGNATURE_ALG = "Ed25519+ML-DSA-44" as const;
export const HYBRID_KEM_ALG = "X25519+ML-KEM-768" as const;
export const SEALED_ENVELOPE_ALG = "X25519+ML-KEM-768+AES-256-GCM" as const;
export const CAPABILITY_SCHEMA = "dirgha.pq-capability.v1" as const;
export const SEALED_ENVELOPE_SCHEMA = "dirgha.pq-sealed-handoff.v1" as const;

const CAPABILITY_DOMAIN = "DIRGHA-PQ-CAPABILITY-V1\n";
const ENVELOPE_DOMAIN = "DIRGHA-PQ-SEALED-HANDOFF-V1\n";
const KDF_INFO = Buffer.from("dirgha.pq-handoff.kdf.v1", "utf8");
// RFC 8410 DER prefixes for raw 32-byte Ed25519 / X25519 keys.
const ED_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const ED_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const X_PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");
const X_SPKI = Buffer.from("302a300506032b656e032100", "hex");
const B64URL = /^[A-Za-z0-9_-]+$/;

export type DelegationCode =
  | "ok"
  | "invalid_token"
  | "invalid_envelope"
  | "signature_invalid"
  | "scope_escalation"
  | "attenuation_required"
  | "expired_token"
  | "not_yet_valid"
  | "chain_broken"
  | "depth_invalid"
  | "parent_hash_mismatch"
  | "key_mismatch"
  | "pq_downgrade"
  | "aad_mismatch"
  | "decrypt_failed";

type FailureCode = Exclude<DelegationCode, "ok">;

export class PqDelegationError extends Error {
  readonly code: FailureCode;

  constructor(code: FailureCode, message: string) {
    super(message);
    this.name = "PqDelegationError";
    this.code = code;
  }
}

export interface HybridPublicKey { alg: typeof HYBRID_SIGNATURE_ALG; ed25519: string; mlDsa44: string }
export interface HybridSecretKey { alg: typeof HYBRID_SIGNATURE_ALG; ed25519: string; mlDsa44: string }
export interface HybridSigner { publicKey: HybridPublicKey; secretKey: HybridSecretKey }
export interface CapabilityScope { allowedTools: string[]; maxBudgetUsd: number; expiresAt: string }

export interface CapabilityClaims extends CapabilityScope {
  tokenId: string;
  issuer: string;
  subject: string;
  issuedAt: string;
  depth: number;
  parentTokenHash: string | null;
  requirePq: boolean;
  issuerPublicKey: HybridPublicKey;
  subjectPublicKey: HybridPublicKey;
}

export interface CapabilityToken {
  schema: typeof CAPABILITY_SCHEMA;
  alg: typeof HYBRID_SIGNATURE_ALG;
  claims: CapabilityClaims;
  signature: { ed25519: string; mlDsa44: string };
}

export interface TokenVerificationOptions {
  now?: Date | string;
  requirePq?: boolean;
}

interface Failure {
  ok: false;
  code: FailureCode;
  reason: string;
}

export type TokenVerification =
  | { ok: true; code: "ok"; tokenHash: string; claims: CapabilityClaims }
  | Failure;

export interface ChainVerificationOptions extends TokenVerificationOptions {
  rootPublicKey: HybridPublicKey;
}

export type ChainVerification =
  | { ok: true; code: "ok"; count: number; leaf: CapabilityClaims; tokenHashes: string[] }
  | (Failure & { index?: number });

export interface IssueRootInput extends CapabilityScope {
  tokenId: string;
  issuer: string;
  subject: string;
  subjectPublicKey: HybridPublicKey;
  issuedAt?: string;
  requirePq?: boolean;
}

export interface AttenuationRequest extends CapabilityScope {
  tokenId: string;
  subject: string;
  subjectPublicKey: HybridPublicKey;
  issuedAt?: string;
  requirePq?: boolean;
}

export interface AttenuateOptions {
  now?: Date | string;
  requirePq?: boolean;
}

export type AttenuationResult = { ok: true; token: CapabilityToken } | Failure;

export interface HybridKemPublicKey { alg: typeof HYBRID_KEM_ALG; x25519: string; mlKem768: string }
export interface HybridKemSecretKey { alg: typeof HYBRID_KEM_ALG; x25519: string; mlKem768: string }
export interface HybridKemKeyPair { publicKey: HybridKemPublicKey; secretKey: HybridKemSecretKey }

export interface EnvelopeContext {
  traceId: string;
  senderId: string;
  recipientId: string;
}

export interface SealedHandoffEnvelope extends EnvelopeContext {
  schema: typeof SEALED_ENVELOPE_SCHEMA; alg: typeof SEALED_ENVELOPE_ALG;
  ephemeralX25519: string; mlKemCiphertext: string; nonce: string; ciphertext: string;
}

export type OpenEnvelopeResult =
  | { ok: true; code: "ok"; payload: unknown; context: EnvelopeContext }
  | Failure;

type EnvelopeHeader = Pick<
  SealedHandoffEnvelope,
  "schema" | "alg" | "traceId" | "senderId" | "recipientId" | "ephemeralX25519" | "mlKemCiphertext"
>;

function fail(code: FailureCode, reason: string): Failure {
  return { ok: false, code, reason };
}

function b64u(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function unb64u(text: string): Buffer {
  return Buffer.from(text, "base64url");
}

/** Strict, canonical unpadded base64url with an optional exact byte length. */
function bytes(value: unknown, length?: number): Buffer | null {
  if (typeof value !== "string" || !B64URL.test(value)) return null;
  const out = Buffer.from(value, "base64url");
  if (out.toString("base64url") !== value) return null;
  if (length !== undefined && out.length !== length) return null;
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isoMs(value: unknown): number | null {
  if (!nonEmpty(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function resolveNow(value: Date | string | undefined): number {
  if (value === undefined) return Date.now();
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new PqDelegationError("invalid_token", "now must be a valid Date or RFC 3339 timestamp");
  }
  return ms;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const text = JSON.stringify(value);
    if (text === undefined) throw new Error("value is not JSON-canonicalizable");
    return text;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

function spkiRaw(key: KeyObject): Buffer {
  return (key.export({ format: "der", type: "spki" }) as Buffer).subarray(-32);
}

function edPrivate(seed: Buffer): KeyObject {
  return createPrivateKey({ key: Buffer.concat([ED_PKCS8, seed]), format: "der", type: "pkcs8" });
}

function edPublic(raw: Buffer): KeyObject {
  return createPublicKey({ key: Buffer.concat([ED_SPKI, raw]), format: "der", type: "spki" });
}

function xPrivate(seed: Buffer): KeyObject {
  return createPrivateKey({ key: Buffer.concat([X_PKCS8, seed]), format: "der", type: "pkcs8" });
}

function xPublic(raw: Buffer): KeyObject {
  return createPublicKey({ key: Buffer.concat([X_SPKI, raw]), format: "der", type: "spki" });
}

function keysEqual(a: HybridPublicKey, b: HybridPublicKey): boolean {
  return a.alg === b.alg && a.ed25519 === b.ed25519 && a.mlDsa44 === b.mlDsa44;
}

function pqPublic(value: unknown): value is HybridPublicKey {
  return (
    isRecord(value) &&
    value.alg === HYBRID_SIGNATURE_ALG &&
    bytes(value.ed25519, 32) !== null &&
    bytes(value.mlDsa44, 1312) !== null
  );
}

function kemPublic(value: unknown): value is HybridKemPublicKey {
  return (
    isRecord(value) &&
    value.alg === HYBRID_KEM_ALG &&
    bytes(value.x25519, 32) !== null &&
    bytes(value.mlKem768, 1184) !== null
  );
}

function kemSecret(value: unknown): value is HybridKemSecretKey {
  return (
    isRecord(value) &&
    value.alg === HYBRID_KEM_ALG &&
    bytes(value.x25519, 32) !== null &&
    bytes(value.mlKem768, 2400) !== null
  );
}

function validContext(value: unknown): value is EnvelopeContext {
  return isRecord(value) && nonEmpty(value.traceId) && nonEmpty(value.senderId) && nonEmpty(value.recipientId);
}

export function generateHybridSigner(): HybridSigner {
  const seed = randomBytes(32);
  const edPub = spkiRaw(createPublicKey(edPrivate(seed)));
  const pq = ml_dsa44.keygen();
  return {
    publicKey: { alg: HYBRID_SIGNATURE_ALG, ed25519: b64u(edPub), mlDsa44: b64u(pq.publicKey) },
    secretKey: { alg: HYBRID_SIGNATURE_ALG, ed25519: b64u(seed), mlDsa44: b64u(pq.secretKey) },
  };
}

export function hybridPublicFromSecret(secret: HybridSecretKey): HybridPublicKey | null {
  if (!isRecord(secret) || secret.alg !== HYBRID_SIGNATURE_ALG) return null;
  const seed = bytes(secret.ed25519, 32);
  const pqSecret = bytes(secret.mlDsa44, 2560);
  if (!seed || !pqSecret) return null;
  try {
    const edPub = spkiRaw(createPublicKey(edPrivate(seed)));
    return {
      alg: HYBRID_SIGNATURE_ALG,
      ed25519: b64u(edPub),
      mlDsa44: b64u(ml_dsa44.getPublicKey(pqSecret)),
    };
  } catch {
    return null;
  }
}

function signHybrid(secret: HybridSecretKey, payload: Buffer): { ed25519: string; mlDsa44: string } {
  if (!isRecord(secret) || secret.alg !== HYBRID_SIGNATURE_ALG) {
    throw new PqDelegationError("key_mismatch", "hybrid secret key required");
  }
  const seed = bytes(secret.ed25519, 32);
  const pqSecret = bytes(secret.mlDsa44, 2560);
  if (!seed || !pqSecret) throw new PqDelegationError("key_mismatch", "malformed hybrid secret key");
  const edSig = cryptoSign(null, payload, edPrivate(seed));
  const pqSig = ml_dsa44.sign(payload, pqSecret);
  return { ed25519: b64u(edSig), mlDsa44: b64u(pqSig) };
}

/** Both signatures must verify; a classical-only or malformed signature fails closed. */
function verifyHybrid(
  publicKey: HybridPublicKey,
  payload: Buffer,
  signature: { ed25519: string; mlDsa44: string },
): boolean {
  const edPub = bytes(publicKey.ed25519, 32);
  const pqPub = bytes(publicKey.mlDsa44, 1312);
  const edSig = bytes(signature.ed25519, 64);
  const pqSig = bytes(signature.mlDsa44, 2420);
  if (!edPub || !pqPub || !edSig || !pqSig) return false;
  try {
    const edOk = cryptoVerify(null, payload, edPublic(edPub), edSig);
    const pqOk = ml_dsa44.verify(pqSig, payload, pqPub);
    return edOk && pqOk;
  } catch {
    return false;
  }
}

function signingPayload(claims: CapabilityClaims): Buffer {
  return Buffer.from(CAPABILITY_DOMAIN + canonical({ schema: CAPABILITY_SCHEMA, claims }), "utf8");
}

export function capabilityTokenHash(token: CapabilityToken): string {
  return b64u(createHash("sha256").update(signingPayload(token.claims)).digest());
}

function parseClaims(raw: unknown): { ok: true; claims: CapabilityClaims } | Failure {
  if (!isRecord(raw)) return fail("invalid_token", "claims must be an object");
  const {
    tokenId,
    issuer,
    subject,
    issuedAt,
    expiresAt,
    allowedTools,
    maxBudgetUsd,
    depth,
    parentTokenHash,
    requirePq,
    issuerPublicKey,
    subjectPublicKey,
  } = raw;
  if (!nonEmpty(tokenId) || !nonEmpty(issuer) || !nonEmpty(subject)) {
    return fail("invalid_token", "tokenId, issuer and subject must be non-empty strings");
  }
  if (
    !Array.isArray(allowedTools) ||
    !allowedTools.every((tool) => nonEmpty(tool)) ||
    new Set(allowedTools).size !== allowedTools.length
  ) {
    return fail("invalid_token", "allowedTools must be unique non-empty strings");
  }
  if (typeof maxBudgetUsd !== "number" || !Number.isFinite(maxBudgetUsd) || maxBudgetUsd < 0) {
    return fail("invalid_token", "maxBudgetUsd must be a finite non-negative number");
  }
  const issuedMs = isoMs(issuedAt);
  const expiresMs = isoMs(expiresAt);
  if (issuedMs === null || expiresMs === null || expiresMs <= issuedMs) {
    return fail("invalid_token", "issuedAt and expiresAt must be valid timestamps with expiresAt > issuedAt");
  }
  if (typeof depth !== "number" || !Number.isInteger(depth) || depth < 0) {
    return fail("invalid_token", "depth must be a non-negative integer");
  }
  if (parentTokenHash !== null && bytes(parentTokenHash, 32) === null) {
    return fail("invalid_token", "parentTokenHash must be null or a SHA-256 base64url digest");
  }
  if ((depth === 0) !== (parentTokenHash === null)) {
    return fail("invalid_token", "depth 0 must have no parentTokenHash and deeper tokens must have one");
  }
  if (typeof requirePq !== "boolean") return fail("invalid_token", "requirePq must be a boolean");
  if (!pqPublic(issuerPublicKey) || !pqPublic(subjectPublicKey)) {
    return fail("invalid_token", "issuerPublicKey and subjectPublicKey must be hybrid Ed25519+ML-DSA-44 keys");
  }
  return {
    ok: true,
    claims: {
      tokenId,
      issuer,
      subject,
      issuedAt: issuedAt as string,
      expiresAt: expiresAt as string,
      allowedTools: [...(allowedTools as string[])],
      maxBudgetUsd,
      depth,
      parentTokenHash: parentTokenHash as string | null,
      requirePq,
      issuerPublicKey,
      subjectPublicKey,
    },
  };
}

function parseToken(raw: unknown): { ok: true; token: CapabilityToken } | Failure {
  if (!isRecord(raw)) return fail("invalid_token", "token must be an object");
  if (raw.schema !== CAPABILITY_SCHEMA) return fail("invalid_token", "capability token schema mismatch");
  if (raw.alg !== HYBRID_SIGNATURE_ALG) {
    return fail("pq_downgrade", "hybrid Ed25519+ML-DSA-44 signature algorithm required");
  }
  const signature = raw.signature;
  if (!isRecord(signature) || typeof signature.ed25519 !== "string") {
    return fail("signature_invalid", "missing Ed25519 signature");
  }
  if (typeof signature.mlDsa44 !== "string") {
    return fail("pq_downgrade", "missing ML-DSA-44 signature (classical-only token refused)");
  }
  const parsed = parseClaims(raw.claims);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    token: {
      schema: CAPABILITY_SCHEMA,
      alg: HYBRID_SIGNATURE_ALG,
      claims: parsed.claims,
      signature: { ed25519: signature.ed25519, mlDsa44: signature.mlDsa44 },
    },
  };
}

export function verifyCapabilityToken(
  token: unknown,
  options: TokenVerificationOptions = {},
): TokenVerification {
  const parsed = parseToken(token);
  if (!parsed.ok) return parsed;
  const { claims, signature } = parsed.token;
  if (options.requirePq === true && !claims.requirePq) {
    return fail("pq_downgrade", "post-quantum delegation required by verifier but token opts out");
  }
  if (!verifyHybrid(claims.issuerPublicKey, signingPayload(claims), signature)) {
    return fail("signature_invalid", "hybrid Ed25519+ML-DSA-44 signature verification failed");
  }
  const nowMs = resolveNow(options.now);
  if (nowMs < Date.parse(claims.issuedAt)) return fail("not_yet_valid", "token is not valid yet");
  if (nowMs >= Date.parse(claims.expiresAt)) return fail("expired_token", "token has expired");
  return { ok: true, code: "ok", tokenHash: capabilityTokenHash(parsed.token), claims };
}

/** Shared monotonic-attenuation relation used at issuance and chain verification. */
function attenuationViolation(parent: CapabilityClaims, child: CapabilityClaims): Failure | null {
  if (parent.requirePq && !child.requirePq) {
    return fail("pq_downgrade", "child requirePq cannot be relaxed from parent");
  }
  const parentTools = new Set(parent.allowedTools);
  if (child.allowedTools.some((tool) => !parentTools.has(tool))) {
    return fail("scope_escalation", "child allowedTools exceed parent scope");
  }
  if (child.maxBudgetUsd > parent.maxBudgetUsd) {
    return fail("scope_escalation", "child maxBudgetUsd exceeds parent");
  }
  const parentExpires = Date.parse(parent.expiresAt);
  const childExpires = Date.parse(child.expiresAt);
  if (childExpires > parentExpires) {
    return fail("scope_escalation", "child expiresAt exceeds parent");
  }
  const strictlyNarrowed =
    child.allowedTools.length < parent.allowedTools.length ||
    child.maxBudgetUsd < parent.maxBudgetUsd ||
    childExpires < parentExpires;
  if (!strictlyNarrowed) {
    return fail("attenuation_required", "child must strictly narrow allowedTools, maxBudgetUsd or expiresAt");
  }
  return null;
}

export function issueRootCapabilityToken(
  signer: HybridSigner,
  input: IssueRootInput,
  options: { now?: Date | string } = {},
): CapabilityToken {
  if (!isRecord(signer) || !pqPublic(signer.publicKey)) {
    throw new PqDelegationError("key_mismatch", "signer must contain a valid hybrid publicKey");
  }
  const derived = hybridPublicFromSecret(signer.secretKey as HybridSecretKey);
  if (!derived || !keysEqual(derived, signer.publicKey)) {
    throw new PqDelegationError("key_mismatch", "signer secretKey does not match publicKey");
  }
  const nowMs = resolveNow(options.now);
  const parsed = parseClaims({
    tokenId: input.tokenId,
    issuer: input.issuer,
    subject: input.subject,
    issuedAt: input.issuedAt ?? new Date(nowMs).toISOString(),
    expiresAt: input.expiresAt,
    allowedTools: input.allowedTools,
    maxBudgetUsd: input.maxBudgetUsd,
    depth: 0,
    parentTokenHash: null,
    requirePq: input.requirePq ?? true,
    issuerPublicKey: signer.publicKey,
    subjectPublicKey: input.subjectPublicKey,
  });
  if (!parsed.ok) throw new PqDelegationError(parsed.code, parsed.reason);
  if (nowMs >= Date.parse(parsed.claims.expiresAt)) {
    throw new PqDelegationError("expired_token", "root token expiry must be in the future");
  }
  if (nowMs < Date.parse(parsed.claims.issuedAt)) {
    throw new PqDelegationError("not_yet_valid", "root token issuedAt must not be in the future");
  }
  return {
    schema: CAPABILITY_SCHEMA,
    alg: HYBRID_SIGNATURE_ALG,
    claims: parsed.claims,
    signature: signHybrid(signer.secretKey, signingPayload(parsed.claims)),
  };
}

export function attenuateCapabilityToken(
  parentToken: unknown,
  parentSecretKey: HybridSecretKey,
  request: AttenuationRequest,
  options: AttenuateOptions = {},
): AttenuationResult {
  const nowMs = resolveNow(options.now ?? new Date());
  const parentCheck = verifyCapabilityToken(parentToken, {
    now: new Date(nowMs),
    ...(options.requirePq !== undefined ? { requirePq: options.requirePq } : {}),
  });
  if (!parentCheck.ok) return parentCheck;
  const parent = parentCheck.claims;
  const signerPublic = hybridPublicFromSecret(parentSecretKey);
  if (!signerPublic || !keysEqual(signerPublic, parent.subjectPublicKey)) {
    return fail("key_mismatch", "parent secretKey does not match the parent token subjectPublicKey");
  }
  if (!isRecord(request)) return fail("invalid_token", "attenuation request must be an object");
  const issuedAt = request.issuedAt ?? new Date(nowMs).toISOString();
  const parsed = parseClaims({
    tokenId: request.tokenId,
    issuer: parent.subject,
    subject: request.subject,
    issuedAt,
    expiresAt: request.expiresAt,
    allowedTools: request.allowedTools,
    maxBudgetUsd: request.maxBudgetUsd,
    depth: parent.depth + 1,
    parentTokenHash: parentCheck.tokenHash,
    requirePq: request.requirePq ?? parent.requirePq,
    issuerPublicKey: parent.subjectPublicKey,
    subjectPublicKey: request.subjectPublicKey,
  });
  if (!parsed.ok) return parsed;
  const child = parsed.claims;
  if (nowMs >= Date.parse(child.expiresAt)) {
    return fail("expired_token", "child token would already be expired");
  }
  if (nowMs < Date.parse(child.issuedAt)) return fail("not_yet_valid", "child token is not valid yet");
  const violation = attenuationViolation(parent, child);
  if (violation) return violation;
  return {
    ok: true,
    token: {
      schema: CAPABILITY_SCHEMA,
      alg: HYBRID_SIGNATURE_ALG,
      claims: child,
      signature: signHybrid(parentSecretKey, signingPayload(child)),
    },
  };
}

export function verifyDelegationChain(
  tokens: unknown,
  options: ChainVerificationOptions,
): ChainVerification {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return fail("chain_broken", "delegation chain must be a non-empty array");
  }
  if (!pqPublic(options.rootPublicKey)) {
    return fail("key_mismatch", "rootPublicKey must be a hybrid Ed25519+ML-DSA-44 key");
  }
  const tokenHashes: string[] = [];
  let previous: CapabilityClaims | null = null;
  for (let index = 0; index < tokens.length; index += 1) {
    const checked = verifyCapabilityToken(tokens[index], options);
    if (!checked.ok) return { ...checked, index };
    const claims = checked.claims;
    if (previous === null) {
      if (claims.depth !== 0) return { ...fail("depth_invalid", "root token must have depth 0"), index };
      if (!keysEqual(claims.issuerPublicKey, options.rootPublicKey)) {
        return { ...fail("key_mismatch", "root token issuer key does not match pinned rootPublicKey"), index };
      }
    } else {
      if (claims.depth !== previous.depth + 1) {
        return { ...fail("depth_invalid", "token depth must increment by exactly one"), index };
      }
      if (claims.issuer !== previous.subject) {
        return { ...fail("chain_broken", "child issuer does not match parent subject"), index };
      }
      if (!keysEqual(claims.issuerPublicKey, previous.subjectPublicKey)) {
        return { ...fail("key_mismatch", "child issuer key does not match parent subject key"), index };
      }
      if (claims.parentTokenHash !== tokenHashes[index - 1]) {
        return { ...fail("parent_hash_mismatch", "parentTokenHash does not match the parent token"), index };
      }
      const violation = attenuationViolation(previous, claims);
      if (violation) return { ...violation, index };
    }
    tokenHashes.push(checked.tokenHash);
    previous = claims;
  }
  return { ok: true, code: "ok", count: tokens.length, leaf: previous as CapabilityClaims, tokenHashes };
}

export function generateHybridKemKeyPair(): HybridKemKeyPair {
  const xSeed = randomBytes(32);
  const xPub = spkiRaw(createPublicKey(xPrivate(xSeed)));
  const kem = ml_kem768.keygen();
  return {
    publicKey: { alg: HYBRID_KEM_ALG, x25519: b64u(xPub), mlKem768: b64u(kem.publicKey) },
    secretKey: { alg: HYBRID_KEM_ALG, x25519: b64u(xSeed), mlKem768: b64u(kem.secretKey) },
  };
}

function envelopeAad(header: EnvelopeHeader): Buffer {
  return Buffer.from(ENVELOPE_DOMAIN + canonical(header), "utf8");
}

function deriveHandoffKey(ssX: Buffer, ssK: Buffer, aad: Buffer): Buffer {
  const ikm = Buffer.concat([ssX, ssK]);
  try {
    const salt = createHash("sha256").update(aad).digest();
    return Buffer.from(hkdfSync("sha256", ikm, salt, KDF_INFO, 32));
  } finally {
    ikm.fill(0);
  }
}

export function sealHandoffEnvelope(
  recipientPublicKey: HybridKemPublicKey,
  payload: unknown,
  context: EnvelopeContext,
): SealedHandoffEnvelope {
  if (!kemPublic(recipientPublicKey)) {
    throw new PqDelegationError("key_mismatch", "recipientPublicKey must be an X25519+ML-KEM-768 key");
  }
  if (!validContext(context)) {
    throw new PqDelegationError("invalid_envelope", "traceId, senderId and recipientId must be non-empty");
  }
  const json = JSON.stringify(payload);
  if (typeof json !== "string") {
    throw new PqDelegationError("invalid_envelope", "payload must be JSON-serializable");
  }
  const ephSeed = randomBytes(32);
  const ephPriv = xPrivate(ephSeed);
  const ephemeralX25519 = b64u(spkiRaw(createPublicKey(ephPriv)));
  const ssX = diffieHellman({
    privateKey: ephPriv,
    publicKey: xPublic(unb64u(recipientPublicKey.x25519)),
  });
  const encapsulated = ml_kem768.encapsulate(unb64u(recipientPublicKey.mlKem768));
  const ssK = Buffer.from(encapsulated.sharedSecret);
  const mlKemCiphertext = b64u(encapsulated.cipherText);
  const header: EnvelopeHeader = {
    schema: SEALED_ENVELOPE_SCHEMA,
    alg: SEALED_ENVELOPE_ALG,
    traceId: context.traceId,
    senderId: context.senderId,
    recipientId: context.recipientId,
    ephemeralX25519,
    mlKemCiphertext,
  };
  const aad = envelopeAad(header);
  const key = deriveHandoffKey(ssX, ssK, aad);
  ssX.fill(0);
  ssK.fill(0);
  const nonce = randomBytes(12);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(json, "utf8")),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return { ...header, nonce: b64u(nonce), ciphertext: b64u(ciphertext) };
  } finally {
    key.fill(0);
  }
}

export function openHandoffEnvelope(
  envelope: unknown,
  recipientSecretKey: HybridKemSecretKey,
  expected: EnvelopeContext,
): OpenEnvelopeResult {
  if (!isRecord(envelope)) return fail("invalid_envelope", "envelope must be an object");
  if (envelope.schema !== SEALED_ENVELOPE_SCHEMA) return fail("invalid_envelope", "envelope schema mismatch");
  if (envelope.alg !== SEALED_ENVELOPE_ALG) {
    return fail("pq_downgrade", "sealed envelope requires hybrid X25519+ML-KEM-768+AES-256-GCM");
  }
  if (!validContext(expected)) {
    return fail("invalid_envelope", "expected traceId, senderId and recipientId are required");
  }
  const { traceId, senderId, recipientId, ephemeralX25519, mlKemCiphertext, nonce, ciphertext } = envelope;
  if (!nonEmpty(traceId) || !nonEmpty(senderId) || !nonEmpty(recipientId)) {
    return fail("invalid_envelope", "envelope traceId, senderId and recipientId must be non-empty strings");
  }
  const eph = bytes(ephemeralX25519, 32);
  const ctKem = bytes(mlKemCiphertext, 1088);
  const nonceBuf = bytes(nonce, 12);
  const ct = bytes(ciphertext);
  if (!eph || !ctKem || !nonceBuf || !ct || ct.length < 17) {
    return fail("invalid_envelope", "envelope cryptographic fields are malformed");
  }
  if (
    traceId !== expected.traceId ||
    senderId !== expected.senderId ||
    recipientId !== expected.recipientId
  ) {
    return fail("aad_mismatch", "envelope traceId/senderId/recipientId do not match the expected context");
  }
  if (!kemSecret(recipientSecretKey)) {
    return fail("invalid_envelope", "recipient secret key must be an X25519+ML-KEM-768 key");
  }
  const header: EnvelopeHeader = {
    schema: SEALED_ENVELOPE_SCHEMA,
    alg: SEALED_ENVELOPE_ALG,
    traceId,
    senderId,
    recipientId,
    ephemeralX25519: ephemeralX25519 as string,
    mlKemCiphertext: mlKemCiphertext as string,
  };
  const aad = envelopeAad(header);
  let key: Buffer | null = null;
  try {
    const ssX = diffieHellman({
      privateKey: xPrivate(bytes(recipientSecretKey.x25519, 32) as Buffer),
      publicKey: xPublic(eph),
    });
    const ssK = Buffer.from(
      ml_kem768.decapsulate(ctKem, bytes(recipientSecretKey.mlKem768, 2400) as Buffer),
    );
    key = deriveHandoffKey(ssX, ssK, aad);
    ssX.fill(0);
    ssK.fill(0);
    const decipher = createDecipheriv("aes-256-gcm", key, nonceBuf);
    decipher.setAAD(aad);
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
    const payload: unknown = JSON.parse(plain.toString("utf8"));
    return {
      ok: true,
      code: "ok",
      payload,
      context: {
        traceId: expected.traceId,
        senderId: expected.senderId,
        recipientId: expected.recipientId,
      },
    };
  } catch {
    return fail("decrypt_failed", "envelope decryption or authentication failed");
  } finally {
    key?.fill(0);
  }
}
