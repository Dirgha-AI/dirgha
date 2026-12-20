/**
 * Canonical signed Dirgha identity document (`dirgha.identity.document/v1`).
 *
 * Signing bytes are RFC 8785 JCS over the document without its `signature`
 * field; the signature is Ed25519 (`ed25519:<base64>`). Verification is fully
 * offline and fail-closed:
 *   - the `id`/`controller` must be the did:key derived from `public_key`;
 *   - the signature must verify over the canonical unsigned document;
 *   - when a TrustStore is supplied, the `key_id` must resolve to an active
 *     key in its validity window whose public key matches the document.
 * Without a trust store the result is `trust: "self-certifying"` (proof of
 * possession of the embedded did:key), never `"trusted"`.
 *
 * Node.js built-ins only. Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs } from "../evidence/canonical.js";
import {
  encodeEd25519DidKey,
  normalizeEd25519PublicKey,
  type RawPublicKeyInput,
} from "./did-key.js";
import {
  keyFingerprint,
  normalizeIdentityPublicKey,
  signEd25519,
  verifyEd25519,
  type IdentityKeyRecord,
  type RawKeyInput,
} from "./keys.js";
import { verifyAttestationEvidence, type HardwareAttestationEvidence } from "./attestation.js";
import type { TrustStore } from "./trust-store.js";

export const IDENTITY_DOCUMENT_SCHEMA = "dirgha.identity.document/v1";

export interface IdentityDocumentSignature {
  alg: "Ed25519";
  key_id: string;
  value: string;
}

export interface IdentityDocument {
  schema: typeof IDENTITY_DOCUMENT_SCHEMA;
  id: string;
  key_id: string;
  controller: string;
  algorithm: "Ed25519";
  public_key: string;
  created_at: string;
  not_before?: string;
  not_after?: string;
  claims?: Record<string, unknown>;
  attestation?: HardwareAttestationEvidence | null;
  signature: IdentityDocumentSignature;
}

export interface SignIdentityDocumentInput {
  claims?: Record<string, unknown>;
  createdAt?: string;
  notBefore?: string;
  notAfter?: string;
  controller?: string;
  attestation?: HardwareAttestationEvidence | null;
}

export interface IdentityDocumentVerification {
  ok: boolean;
  errors: string[];
  did?: string;
  keyId?: string;
  fingerprint?: string;
  trust: "trusted" | "self-certifying" | "untrusted";
  attestation: { present: boolean; provider?: string };
}

const DOCUMENT_FIELDS = new Set([
  "schema",
  "id",
  "key_id",
  "controller",
  "algorithm",
  "public_key",
  "created_at",
  "not_before",
  "not_after",
  "claims",
  "attestation",
  "signature",
]);
const SIGNATURE_FIELDS = new Set(["alg", "key_id", "value"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unsignedDocument(document: IdentityDocument): Record<string, unknown> {
  const { signature: _signature, ...unsigned } = document;
  return unsigned as Record<string, unknown>;
}

export function signIdentityDocument(
  input: SignIdentityDocumentInput,
  key: IdentityKeyRecord,
  options: { privateKey?: RawKeyInput } = {},
): IdentityDocument {
  const publicKey = normalizeIdentityPublicKey(key.publicKey);
  const did = encodeEd25519DidKey(publicKey);
  if (key.did !== did) {
    throw new Error("identity document: key record did does not match public key");
  }
  const seed = options.privateKey ?? key.privateKey;
  if (!seed) {
    throw new Error("identity document: private key is required to sign");
  }
  const createdAt = input.createdAt ?? new Date().toISOString();
  const body: Omit<IdentityDocument, "signature"> = {
    schema: IDENTITY_DOCUMENT_SCHEMA,
    id: did,
    key_id: key.keyId,
    controller: input.controller ?? did,
    algorithm: "Ed25519",
    public_key: publicKey.toString("base64"),
    created_at: createdAt,
    ...(input.notBefore !== undefined ? { not_before: input.notBefore } : {}),
    ...(input.notAfter !== undefined ? { not_after: input.notAfter } : {}),
    ...(input.claims !== undefined ? { claims: input.claims } : {}),
    ...(input.attestation !== undefined ? { attestation: input.attestation } : {}),
  };
  const canonical = canonicalizeJcs(body as unknown as Record<string, unknown>);
  const signature = signEd25519(canonical, seed);
  return {
    ...body,
    signature: {
      alg: "Ed25519",
      key_id: key.keyId,
      value: `ed25519:${signature.toString("base64")}`,
    },
  };
}

export function verifyIdentityDocument(
  input: unknown,
  options: {
    trustStore?: TrustStore;
    at?: string;
    allowRetired?: boolean;
  } = {},
): IdentityDocumentVerification {
  const errors: string[] = [];
  const result: IdentityDocumentVerification = {
    ok: false,
    errors,
    trust: "untrusted",
    attestation: { present: false },
  };

  if (!isRecord(input)) {
    errors.push("document_not_object");
    return result;
  }
  for (const field of Object.keys(input)) {
    if (!DOCUMENT_FIELDS.has(field)) errors.push(`unknown_field:${field}`);
  }
  if (input.schema !== IDENTITY_DOCUMENT_SCHEMA) {
    errors.push("unsupported_schema");
  }
  if (input.algorithm !== "Ed25519") {
    errors.push("unsupported_algorithm");
  }
  if (typeof input.id !== "string" || !input.id.startsWith("did:key:")) {
    errors.push("invalid_id");
  }
  if (typeof input.controller !== "string") {
    errors.push("invalid_controller");
  }
  if (typeof input.key_id !== "string" || input.key_id.trim().length === 0) {
    errors.push("invalid_key_id");
  }
  if (typeof input.created_at !== "string" || !Number.isFinite(Date.parse(input.created_at))) {
    errors.push("invalid_created_at");
  }
  for (const field of ["not_before", "not_after"] as const) {
    const value = input[field];
    if (value !== undefined && (typeof value !== "string" || !Number.isFinite(Date.parse(value)))) {
      errors.push(`invalid_${field}`);
    }
  }
  if (input.claims !== undefined && !isRecord(input.claims)) {
    errors.push("invalid_claims");
  }

  let publicKey: Buffer | undefined;
  try {
    publicKey = normalizeEd25519PublicKey(input.public_key as RawPublicKeyInput);
  } catch {
    errors.push("invalid_public_key");
  }

  if (publicKey) {
    result.fingerprint = keyFingerprint(publicKey);
    const derivedDid = encodeEd25519DidKey(publicKey);
    if (typeof input.id === "string" && input.id !== derivedDid) {
      errors.push("did_key_mismatch");
    }
    if (typeof input.controller === "string" && input.controller !== derivedDid) {
      errors.push("controller_mismatch");
    }
    result.did = derivedDid;
  }
  if (typeof input.key_id === "string") result.keyId = input.key_id;

  // Signature shape + cryptographic verification.
  const signature = input.signature;
  if (!isRecord(signature)) {
    errors.push("signature_missing");
  } else {
    for (const field of Object.keys(signature)) {
      if (!SIGNATURE_FIELDS.has(field)) errors.push(`unknown_signature_field:${field}`);
    }
    if (signature.alg !== "Ed25519") errors.push("unsupported_signature_algorithm");
    if (typeof signature.key_id !== "string" || signature.key_id !== input.key_id) {
      errors.push("signature_key_id_mismatch");
    }
    if (typeof signature.value !== "string" || !signature.value.startsWith("ed25519:")) {
      errors.push("signature_format_invalid");
    } else if (publicKey) {
      const unsigned = unsignedDocument(input as unknown as IdentityDocument);
      let canonical: string;
      try {
        canonical = canonicalizeJcs(unsigned);
      } catch {
        canonical = "";
        errors.push("canonicalization_failed");
      }
      if (canonical && !verifyEd25519(canonical, signature.value, publicKey)) {
        errors.push("signature_invalid");
      }
    }
  }

  // Document validity window.
  if (input.not_before !== undefined && typeof input.not_before === "string") {
    const at = options.at ?? new Date().toISOString();
    if (Date.parse(at) < Date.parse(input.not_before)) {
      errors.push("document_not_yet_valid");
    }
  }
  if (input.not_after !== undefined && typeof input.not_after === "string") {
    const at = options.at ?? new Date().toISOString();
    if (Date.parse(at) > Date.parse(input.not_after)) {
      errors.push("document_expired");
    }
  }

  // Optional embedded attestation evidence: checked for shape/binding only.
  if (input.attestation !== undefined && input.attestation !== null) {
    if (!isRecord(input.attestation)) {
      errors.push("attestation_invalid");
    } else {
      const attestation = input.attestation as unknown as HardwareAttestationEvidence;
      const challenge = typeof attestation.challenge === "string" ? attestation.challenge : "";
      const checked = verifyAttestationEvidence(
        attestation,
        {
          challenge,
          publicKey: publicKey ?? Buffer.alloc(0),
          keyId: typeof input.key_id === "string" ? input.key_id : undefined,
        },
        typeof attestation.provider === "string" ? attestation.provider : undefined,
      );
      if (!checked.ok) {
        errors.push(...checked.errors.map((reason) => `attestation_${reason}`));
      } else {
        result.attestation = {
          present: true,
          provider: typeof attestation.provider === "string" ? attestation.provider : undefined,
        };
      }
    }
  }

  // Trust store resolution (optional). Fail closed on unknown/revoked/retired
  // keys, validity window, or key material mismatch.
  if (options.trustStore) {
    if (typeof input.key_id !== "string") {
      errors.push("trust_store_key_unknown");
    } else {
      const resolved = options.trustStore.resolveForVerification(input.key_id, {
        at: options.at,
        allowRetired: options.allowRetired,
      });
      if (!resolved.ok) {
        errors.push(`trust_store_${resolved.reason ?? "unknown_key"}`);
      } else if (
        resolved.key &&
        publicKey &&
        !resolved.key.publicKey.equals(publicKey)
      ) {
        errors.push("trust_store_key_mismatch");
      }
    }
  }

  result.ok = errors.length === 0;
  if (result.ok) {
    result.trust = options.trustStore ? "trusted" : "self-certifying";
  } else {
    result.trust = "untrusted";
  }
  return result;
}
