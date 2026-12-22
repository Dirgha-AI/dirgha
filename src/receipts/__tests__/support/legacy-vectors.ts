/**
 * Deterministic builder for the cross-language legacy-dialect receipt corpus
 * (`src/receipts/vectors/legacy-dialects-v1.json`).
 *
 * Every key is derived from a fixed test-only 32-byte seed and every timestamp
 * is frozen, so the corpus is reproducible byte-for-byte. The corpus is
 * consumed by both `legacy-dialects-vectors.test.ts` (TS) and
 * `crates/dirgha-core/tests/receipt_legacy.rs` (Rust): the same receipt, the
 * same options and the same expected verdict/reason in both engines.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHmac } from "node:crypto";
import {
  canonicalizeJcs,
  encodeBase64,
  payloadSha256,
  sha256Hex,
  signEd25519,
  toPrivateKeyObject,
} from "../../index.js";
import { publicKeyFor } from "./trust-vectors.js";

export const LEGACY_CORPUS_SCHEMA = "dirgha.receipt-legacy-vectors/v1";
export const LEGACY_CLOCK = "2026-12-22T00:00:00Z";
export const LEGACY_HMAC_KEY = "legacy-hmac-test-key-2026";
export const LEGACY_HEAD_HASH = sha256Hex("core-run:2026");

/** Fixed test-only seeds; no real key material. */
export const LEGACY_SEEDS = {
  labs: 0x51,
  contextdesk: 0x52,
  core: 0x53,
  revoked: 0x54,
  future: 0x55,
  untrusted: 0x56,
  other: 0x57,
} as const;

export interface LegacyCaseOptions {
  resolver?: boolean;
  public_key?: string;
  key_id?: string;
  allow_unsigned?: boolean;
  hmac_key?: string;
  profile?: "ingest";
  trust_embedded_key?: boolean;
  clock?: string;
}

export interface LegacyExpected {
  ok: boolean;
  reason: string;
  format: string;
  key_id?: string;
  trust?: string;
  state?: string;
  legacy_unchecked?: boolean;
  note?: string;
}

export interface LegacyCase {
  name: string;
  receipt: unknown;
  options: LegacyCaseOptions;
  expected: LegacyExpected;
}

export interface LegacyCorpus {
  schema: string;
  clock: string;
  hmac_key: string;
  trust_store: unknown;
  cases: LegacyCase[];
}

function privateKey(seed: number) {
  return toPrivateKeyObject(Buffer.alloc(32, seed));
}

function rawPublicKey(seed: number): string {
  return publicKeyFor(seed);
}

/** Body fields that the labs hash binds (everything but the reserved pair). */
const LABS_BODY = {
  run_id: "labs-run-2026",
  artifact_count: 3,
  note: "legacy embedded-key lab record",
};

/** A labs payload binding its own digest, like the historical emitter. */
function labsPayload(): Record<string, unknown> {
  return {
    ...LABS_BODY,
    algorithm: "Ed25519",
    payload_sha256: payloadSha256(LABS_BODY),
  };
}

function embeddedReceipt(
  payload: Record<string, unknown>,
  seed: number,
): Record<string, unknown> {
  const signature = signEd25519(
    Buffer.from(canonicalizeJcs(payload), "utf8"),
    privateKey(seed),
  );
  return {
    payload,
    signature: encodeBase64(signature),
    public_key: rawPublicKey(seed),
  };
}

const CONTEXTDESK_PAYLOAD = {
  run_id: "contextdesk-run-2026",
  evidence_map_sha256: sha256Hex("evidence-map:2026"),
  task_count: 4,
};

function coreBase(
  scheme: string,
  headHash: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    task_id: "legacy-core-task-2026",
    manifest_sha256: sha256Hex("manifest:2026"),
    head_hash: headHash,
    last_seq: 7,
    scheme,
    issued_at: LEGACY_CLOCK,
    ...extra,
  };
}

function coreEd25519(seed: number, headHash = LEGACY_HEAD_HASH): Record<string, unknown> {
  const signature = signEd25519(Buffer.from(headHash, "utf8"), privateKey(seed)).toString(
    "hex",
  );
  return coreBase("ed25519-v1", headHash, { signature });
}

function coreHmac(headHash = LEGACY_HEAD_HASH, key = LEGACY_HMAC_KEY): Record<string, unknown> {
  const signature = createHmac("sha256", key).update(headHash, "utf8").digest("hex");
  return coreBase("hmac-sha256-dev", headHash, { signature });
}

function coreUnsigned(headHash = LEGACY_HEAD_HASH): Record<string, unknown> {
  return coreBase("unsigned-dev", headHash, { signature: "" });
}

function flipSignatureBase64(receipt: Record<string, unknown>): Record<string, unknown> {
  const signature = String(receipt.signature);
  const last = signature.endsWith("==") ? "A=" : "AA";
  return { ...receipt, signature: `${signature.slice(0, -2)}${last}` };
}

function flipSignatureHex(receipt: Record<string, unknown>): Record<string, unknown> {
  const signature = String(receipt.signature);
  const first = signature[0] === "0" ? "1" : "0";
  return { ...receipt, signature: `${first}${signature.slice(1)}` };
}

function trustedDocument(): unknown {
  return {
    schema: "dirgha.trust-store/v1",
    keys: [
      {
        algorithm: "Ed25519",
        key_id: "legacy-labs-2026",
        public_key: rawPublicKey(LEGACY_SEEDS.labs),
        status: "active",
      },
      {
        algorithm: "Ed25519",
        key_id: "legacy-contextdesk-2026",
        public_key: rawPublicKey(LEGACY_SEEDS.contextdesk),
        status: "active",
      },
      {
        algorithm: "Ed25519",
        key_id: "legacy-core-2026",
        public_key: rawPublicKey(LEGACY_SEEDS.core),
        status: "active",
      },
      {
        algorithm: "Ed25519",
        key_id: "legacy-core-revoked",
        public_key: rawPublicKey(LEGACY_SEEDS.revoked),
        status: "revoked",
        revoked_at: "2026-12-18T00:00:00Z",
      },
      {
        algorithm: "Ed25519",
        key_id: "legacy-core-future",
        public_key: rawPublicKey(LEGACY_SEEDS.future),
        status: "active",
        not_before: "2027-01-01T00:00:00Z",
      },
    ],
  };
}

function ok(format: string, extra: Partial<LegacyExpected> = {}): LegacyExpected {
  return {
    ok: true,
    reason: "ok",
    format,
    trust: "ed25519-verified",
    state: "verified",
    ...extra,
  };
}

function refused(format: string, reason: string, extra: Partial<LegacyExpected> = {}) {
  return { ok: false, reason, format, trust: "untrusted", state: "failed", ...extra };
}

/** Deterministic rebuild of the committed corpus. */
export function buildLegacyCorpus(): LegacyCorpus {
  const labs = embeddedReceipt(labsPayload(), LEGACY_SEEDS.labs);
  const contextdesk = embeddedReceipt(
    { ...CONTEXTDESK_PAYLOAD },
    LEGACY_SEEDS.contextdesk,
  );
  const core = coreEd25519(LEGACY_SEEDS.core);
  const coreRevoked = coreEd25519(LEGACY_SEEDS.revoked);
  const coreFuture = coreEd25519(LEGACY_SEEDS.future);

  const rehashedLabs = (() => {
    const payload = { ...labsPayload(), run_id: "labs-run-2026-tampered" };
    const body: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload)) {
      if (key !== "payload_sha256" && key !== "algorithm") body[key] = value;
    }
    payload.payload_sha256 = payloadSha256(body);
    return { ...labs, payload };
  })();

  const cases: LegacyCase[] = [
    {
      name: "labs_pinned_key_ok",
      receipt: labs,
      options: { public_key: rawPublicKey(LEGACY_SEEDS.labs), key_id: "legacy-labs-2026" },
      expected: ok("labs", { key_id: "legacy-labs-2026" }),
    },
    {
      name: "labs_resolver_ok",
      receipt: labs,
      options: { resolver: true },
      expected: ok("labs", { key_id: "legacy-labs-2026" }),
    },
    {
      name: "labs_trust_embedded_ok",
      receipt: labs,
      options: { trust_embedded_key: true },
      expected: ok("labs"),
    },
    {
      name: "labs_no_trust",
      receipt: labs,
      options: {},
      expected: refused("labs", "trust_store_required"),
    },
    {
      name: "labs_untrusted_embedded_key",
      receipt: embeddedReceipt(labsPayload(), LEGACY_SEEDS.untrusted),
      options: { resolver: true },
      expected: refused("labs", "untrusted_key"),
    },
    {
      name: "labs_pinned_wrong_key",
      receipt: labs,
      options: { public_key: rawPublicKey(LEGACY_SEEDS.other) },
      expected: refused("labs", "labs_verification_failed"),
    },
    {
      name: "labs_tampered_hash_binding",
      receipt: { ...labs, payload: { ...labsPayload(), run_id: "labs-run-tampered" } },
      options: { resolver: true },
      expected: refused("labs", "labs_verification_failed", {
        note: "payload_sha256 no longer matches sha256(JCS(body))",
      }),
    },
    {
      name: "labs_tampered_payload_rehashed",
      receipt: rehashedLabs,
      options: { resolver: true },
      expected: refused("labs", "labs_verification_failed", {
        note: "hash binding holds but the signature is stale",
      }),
    },
    {
      name: "labs_tampered_signature",
      receipt: flipSignatureBase64(labs),
      options: { resolver: true },
      expected: refused("labs", "labs_verification_failed"),
    },
    {
      name: "labs_malformed_signature",
      receipt: { ...labs, signature: "not base64!" },
      options: { resolver: true },
      expected: refused("labs", "labs_verification_failed"),
    },
    {
      name: "labs_malformed_public_key",
      receipt: { ...labs, public_key: "AAAA" },
      options: { resolver: true },
      expected: refused("labs", "labs_verification_failed"),
    },
    {
      name: "labs_wrong_algorithm",
      receipt: { ...labs, algorithm: "ML-DSA-44" },
      options: { resolver: true },
      expected: refused("labs", "labs_verification_failed"),
    },
    {
      name: "labs_revoked_key",
      receipt: embeddedReceipt(labsPayload(), LEGACY_SEEDS.revoked),
      options: { resolver: true },
      expected: refused("labs", "key_revoked", { key_id: "legacy-core-revoked" }),
    },
    {
      name: "labs_key_id_mismatch",
      receipt: labs,
      options: { resolver: true, key_id: "legacy-contextdesk-2026" },
      expected: refused("labs", "key_id_mismatch", { key_id: "legacy-labs-2026" }),
    },
    {
      name: "labs_invalid_clock",
      receipt: labs,
      options: { resolver: true, clock: "not-a-clock" },
      expected: refused("labs", "invalid_clock", { key_id: "legacy-labs-2026" }),
    },
    {
      name: "contextdesk_pinned_key_ok",
      receipt: contextdesk,
      options: { public_key: rawPublicKey(LEGACY_SEEDS.contextdesk) },
      expected: ok("contextdesk"),
    },
    {
      name: "contextdesk_resolver_ok",
      receipt: contextdesk,
      options: { resolver: true },
      expected: ok("contextdesk", { key_id: "legacy-contextdesk-2026" }),
    },
    {
      name: "contextdesk_tampered_payload",
      receipt: {
        ...contextdesk,
        payload: { ...CONTEXTDESK_PAYLOAD, task_count: 5 },
      },
      options: { resolver: true },
      expected: refused("contextdesk", "contextdesk_verification_failed"),
    },
    {
      name: "contextdesk_tampered_signature",
      receipt: flipSignatureBase64(contextdesk),
      options: { resolver: true },
      expected: refused("contextdesk", "contextdesk_verification_failed"),
    },
    {
      name: "core_ed25519_pinned_ok",
      receipt: core,
      options: { public_key: rawPublicKey(LEGACY_SEEDS.core), key_id: "legacy-core-2026" },
      expected: ok("core", { key_id: "legacy-core-2026" }),
    },
    {
      name: "core_ed25519_pinned_missing",
      receipt: core,
      options: {},
      expected: refused("core", "core_public_key_missing"),
    },
    {
      name: "core_ed25519_pinned_wrong_key",
      receipt: core,
      options: { public_key: rawPublicKey(LEGACY_SEEDS.other) },
      expected: refused("core", "core_signature_invalid"),
    },
    {
      name: "core_ed25519_resolver_key_id_ok",
      receipt: core,
      options: { resolver: true, key_id: "legacy-core-2026" },
      expected: ok("core", { key_id: "legacy-core-2026" }),
    },
    {
      name: "core_ed25519_resolver_list_ok",
      receipt: core,
      options: { resolver: true },
      expected: ok("core", { key_id: "legacy-core-2026" }),
    },
    {
      name: "core_ed25519_unknown_key_id",
      receipt: core,
      options: { resolver: true, key_id: "legacy-core-absent" },
      expected: refused("core", "unknown_key_id"),
    },
    {
      name: "core_ed25519_revoked_key_id",
      receipt: coreRevoked,
      options: { resolver: true, key_id: "legacy-core-revoked" },
      expected: refused("core", "key_revoked", { key_id: "legacy-core-revoked" }),
    },
    {
      name: "core_ed25519_list_revoked",
      receipt: coreRevoked,
      options: { resolver: true },
      expected: refused("core", "key_revoked", { key_id: "legacy-core-revoked" }),
    },
    {
      name: "core_ed25519_list_not_yet_valid",
      receipt: coreFuture,
      options: { resolver: true },
      expected: refused("core", "key_not_yet_valid", { key_id: "legacy-core-future" }),
    },
    {
      name: "core_ed25519_key_not_yet_valid",
      receipt: coreFuture,
      options: { resolver: true, key_id: "legacy-core-future" },
      expected: refused("core", "key_not_yet_valid", { key_id: "legacy-core-future" }),
    },
    {
      name: "core_ed25519_tampered_signature",
      receipt: flipSignatureHex(core),
      options: { resolver: true },
      expected: refused("core", "core_signature_invalid"),
    },
    {
      name: "core_ed25519_tampered_head_hash",
      receipt: { ...core, head_hash: sha256Hex("core-run:tampered") },
      options: { resolver: true },
      expected: refused("core", "core_signature_invalid"),
    },
    {
      name: "core_ed25519_short_signature",
      receipt: { ...core, signature: "0011" },
      options: { resolver: true },
      expected: refused("core", "core_signature_invalid"),
    },
    {
      name: "core_ed25519_malformed_signature",
      receipt: { ...core, signature: "" },
      options: { resolver: true },
      expected: refused("core", "malformed_core_receipt"),
    },
    {
      name: "core_ed25519_empty_head_hash",
      receipt: { ...core, head_hash: "" },
      options: { resolver: true },
      expected: refused("core", "malformed_core_receipt"),
    },
    {
      name: "core_ed25519_invalid_clock",
      receipt: core,
      options: { resolver: true, key_id: "legacy-core-2026", clock: "not-a-clock" },
      expected: refused("core", "invalid_clock"),
    },
    {
      name: "core_hmac_ok",
      receipt: coreHmac(),
      options: { hmac_key: LEGACY_HMAC_KEY },
      expected: ok("core", { trust: "hmac-verified" }),
    },
    {
      name: "core_hmac_missing_key",
      receipt: coreHmac(),
      options: {},
      expected: refused("core", "core_hmac_key_missing"),
    },
    {
      name: "core_hmac_wrong_key",
      receipt: coreHmac(),
      options: { hmac_key: "legacy-hmac-wrong-key" },
      expected: refused("core", "core_signature_invalid"),
    },
    {
      name: "core_hmac_malformed_signature",
      receipt: { ...coreHmac(), signature: "" },
      options: { hmac_key: LEGACY_HMAC_KEY },
      expected: refused("core", "malformed_core_receipt"),
    },
    {
      name: "core_unsigned_refused",
      receipt: coreUnsigned(),
      options: {},
      expected: refused("core", "unsigned_dev_not_trusted"),
    },
    {
      name: "core_unsigned_allowed",
      receipt: coreUnsigned(),
      options: { allow_unsigned: true },
      expected: {
        ok: true,
        reason: "unsigned_allowed",
        format: "core",
        trust: "chain-only",
        state: "legacy-unchecked",
        legacy_unchecked: true,
      },
    },
    {
      name: "core_unsigned_with_signature",
      receipt: coreBase("unsigned-dev", LEGACY_HEAD_HASH, { signature: "0011" }),
      options: { allow_unsigned: true },
      expected: refused("core", "malformed_core_receipt", {
        note: "unsigned-dev must not carry a non-empty signature",
      }),
    },
    {
      name: "core_ingest_hmac_refused",
      receipt: coreHmac(),
      options: { resolver: true, profile: "ingest", hmac_key: LEGACY_HMAC_KEY },
      expected: refused("core", "hmac_not_allowed"),
    },
    {
      name: "core_ingest_unsigned_refused",
      receipt: coreUnsigned(),
      options: { resolver: true, profile: "ingest", allow_unsigned: true },
      expected: refused("core", "chain_only_not_allowed"),
    },
    {
      name: "core_ingest_requires_resolver",
      receipt: core,
      options: { profile: "ingest", public_key: rawPublicKey(LEGACY_SEEDS.core) },
      expected: refused("core", "trust_store_required"),
    },
    {
      name: "core_ingest_ed25519_list_ok",
      receipt: core,
      options: { resolver: true, profile: "ingest" },
      expected: ok("core", { key_id: "legacy-core-2026" }),
    },
    {
      name: "core_ingest_tampered_signature",
      receipt: flipSignatureHex(core),
      options: { resolver: true, profile: "ingest" },
      expected: refused("core", "core_signature_invalid"),
    },
    {
      name: "core_unsupported_scheme",
      receipt: { ...core, scheme: "rsa-v1" },
      options: { resolver: true },
      expected: refused("core", "unsupported_scheme"),
    },
    {
      name: "labs_core_overlap",
      receipt: { ...labs, scheme: "ed25519-v1", head_hash: LEGACY_HEAD_HASH },
      options: { resolver: true },
      expected: refused("unknown", "unknown_format"),
    },
    {
      name: "canonical_schema_with_legacy_fields",
      receipt: { schema: "dirgha.receipt/v1", head_hash: LEGACY_HEAD_HASH },
      options: { resolver: true },
      expected: refused("unknown", "unknown_format"),
    },
    {
      name: "unsupported_schema",
      receipt: { schema: "dirgha.receipt/v2" },
      options: { resolver: true },
      expected: refused("unknown", "unsupported_schema"),
    },
    {
      name: "unknown_scalar",
      receipt: "not a receipt",
      options: { resolver: true },
      expected: refused("unknown", "unknown_format"),
    },
  ];

  return {
    schema: LEGACY_CORPUS_SCHEMA,
    clock: LEGACY_CLOCK,
    hmac_key: LEGACY_HMAC_KEY,
    trust_store: trustedDocument(),
    cases,
  };
}
