/**
 * Cross-language trust-store conformance corpus.
 *
 * `src/receipts/vectors/receipt-trust-v1.json` is signed by this signer with
 * test-only seeds and consumed by both this suite and
 * `crates/dirgha-core/tests/receipt_trust_vectors.rs`. It pins the resolver
 * policy both engines must share: an active key verifies, a revoked key and an
 * unknown id fail closed with their named reasons, a tampered signature fails,
 * a `not_before` stamp in the future does *not* block verification (neither
 * engine has a clock policy), and every malformed `dirgha.trust-store/v1`
 * document fails with the same stable error code.
 *
 * Regenerate with:
 *   GEN_RECEIPT_TRUST_VECTORS=1 npx vitest run src/receipts/__tests__/trust-vectors.test.ts \
 *     --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TrustStore,
  TrustStoreError,
  signReceipt,
  toPrivateKeyObject,
  verifyForIngest,
  verifyReceipt,
  type CanonicalReceipt,
} from "../index.js";

const VECTOR_PATH = resolve(process.cwd(), "src/receipts/vectors/receipt-trust-v1.json");
const REGENERATE = process.env.GEN_RECEIPT_TRUST_VECTORS === "1";

interface TrustVectors {
  schema: string;
  trust_store: unknown;
  receipts: Record<string, CanonicalReceipt>;
  expected: Record<string, { ok: boolean; reason: string; key_id?: string; note?: string }>;
  malformed_stores: { name: string; error_code: string; document?: unknown; json_text?: string }[];
  rotation: {
    add_key: { key_id: string; public_key: string; not_before: string | null };
    revoke: { key_id: string; at: string; reason: string };
    fingerprints: Record<string, string>;
  };
}

/** Raw 32-byte Ed25519 public key for a test-only 32-byte seed. */
function publicKeyFor(seed: number): string {
  const der = createPublicKey(toPrivateKeyObject(Buffer.alloc(32, seed))).export({
    format: "der",
    type: "spki",
  });
  return Buffer.from(der.subarray(-32)).toString("base64");
}

function fingerprintFor(publicKeyBase64: string): string {
  const raw = Buffer.from(publicKeyBase64, "base64");
  return `key:sha256:${createHash("sha256").update(raw).digest("hex")}`;
}

const SEED_ACTIVE = 0x31;
const SEED_ROTATED = 0x32;
const SEED_FUTURE = 0x33;
const SEED_REVOKED = 0x34;
const SEED_ADDED = 0x39;

const RUN_PAYLOAD = { head_hash: "617e674cc83ca16f8251b87340670fd5eafa4d645a2c8075c1b5138fd82bcf7c" };

function sign(name: string, keyId: string, seed: number): CanonicalReceipt {
  return signReceipt(RUN_PAYLOAD, toPrivateKeyObject(Buffer.alloc(32, seed)), {
    keyId,
    kind: "run-record",
    nonce: createHash("sha256").update(`nonce:${name}`).digest("hex").slice(0, 32),
    issuedAt: "2026-12-22T00:00:00Z",
  });
}

function keyEntry(
  keyId: string,
  seed: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    algorithm: "Ed25519",
    key_id: keyId,
    public_key: publicKeyFor(seed),
    status: "active",
    ...extra,
  };
}

/** Deterministic rebuild of the committed corpus. */
function buildCorpus(): TrustVectors {
  const active = keyEntry("trust-2026-01", SEED_ACTIVE);
  const rotated = keyEntry("trust-2026-02", SEED_ROTATED);
  const future = keyEntry("trust-2026-03", SEED_FUTURE, {
    not_before: "2027-01-01T00:00:00Z",
  });
  const revoked = keyEntry("trust-2026-revoked", SEED_REVOKED, {
    revocation_reason: "compromised",
    revoked_at: "2026-12-18T00:00:00Z",
    status: "revoked",
  });

  const activeReceipt = sign("active_key_ok", "trust-2026-01", SEED_ACTIVE);
  const tampered: CanonicalReceipt = {
    ...activeReceipt,
    signature: `${activeReceipt.signature.slice(0, -2)}${activeReceipt.signature.endsWith("==") ? "A=" : "AA"}`,
  };

  const document = {
    schema: "dirgha.trust-store/v1",
    keys: [active, rotated, future, revoked],
  };

  const malformed: TrustVectors["malformed_stores"] = [
    { name: "not_an_object", error_code: "not_an_object", document: [] },
    {
      name: "unknown_document_field",
      error_code: "unknown_document_fields",
      document: { schema: "dirgha.trust-store/v1", keys: [], extra: 1 },
    },
    {
      name: "unsupported_schema",
      error_code: "unsupported_schema",
      document: { schema: "dirgha.trust-store/v2", keys: [] },
    },
    {
      name: "keys_not_a_list",
      error_code: "keys_not_a_list",
      document: { schema: "dirgha.trust-store/v1", keys: {} },
    },
    {
      name: "entry_not_an_object",
      error_code: "entry_not_an_object",
      document: { schema: "dirgha.trust-store/v1", keys: ["x"] },
    },
    {
      name: "unknown_key_field",
      error_code: "unknown_key_fields",
      document: { schema: "dirgha.trust-store/v1", keys: [{ ...active, scope: "all" }] },
    },
    {
      name: "missing_key_field",
      error_code: "missing_key_field",
      document: {
        schema: "dirgha.trust-store/v1",
        keys: [{ algorithm: "Ed25519", key_id: "k", public_key: publicKeyFor(SEED_ACTIVE) }],
      },
    },
    {
      name: "invalid_key_id",
      error_code: "invalid_key_id",
      document: { schema: "dirgha.trust-store/v1", keys: [{ ...active, key_id: "   " }] },
    },
    {
      name: "unsupported_algorithm",
      error_code: "unsupported_algorithm",
      document: { schema: "dirgha.trust-store/v1", keys: [{ ...active, algorithm: "ML-DSA-44" }] },
    },
    {
      name: "public_key_not_text",
      error_code: "public_key_not_text",
      document: { schema: "dirgha.trust-store/v1", keys: [{ ...active, public_key: 7 }] },
    },
    {
      name: "public_key_not_base64",
      error_code: "public_key_not_base64",
      document: { schema: "dirgha.trust-store/v1", keys: [{ ...active, public_key: "not base64!" }] },
    },
    {
      name: "public_key_wrong_length",
      error_code: "public_key_wrong_length",
      document: { schema: "dirgha.trust-store/v1", keys: [{ ...active, public_key: "AAAA" }] },
    },
    {
      name: "unsupported_status",
      error_code: "unsupported_status",
      document: { schema: "dirgha.trust-store/v1", keys: [{ ...active, status: "pending" }] },
    },
    {
      name: "optional_field_not_string",
      error_code: "optional_field_not_string",
      document: { schema: "dirgha.trust-store/v1", keys: [{ ...active, not_before: 5 }] },
    },
    {
      name: "duplicate_key_id",
      error_code: "duplicate_key_id",
      document: {
        schema: "dirgha.trust-store/v1",
        keys: [active, { ...rotated, key_id: "trust-2026-01" }],
      },
    },
    {
      name: "duplicate_public_key",
      error_code: "duplicate_public_key",
      document: {
        schema: "dirgha.trust-store/v1",
        keys: [active, { ...rotated, public_key: publicKeyFor(SEED_ACTIVE) }],
      },
    },
    { name: "invalid_json", error_code: "invalid_json", json_text: "not json" },
  ];

  const addedPublicKey = publicKeyFor(SEED_ADDED);
  return {
    schema: "dirgha.receipt-trust-vectors/v1",
    trust_store: document,
    receipts: {
      active_key_ok: activeReceipt,
      rotated_key_ok: sign("rotated_key_ok", "trust-2026-02", SEED_ROTATED),
      revoked_key: sign("revoked_key", "trust-2026-revoked", SEED_REVOKED),
      unknown_key_id: sign("unknown_key_id", "trust-2099-absent", SEED_ACTIVE),
      future_not_before_ok: sign("future_not_before_ok", "trust-2026-03", SEED_FUTURE),
      tampered_signature: tampered,
    },
    expected: {
      active_key_ok: { ok: true, reason: "ok", key_id: "trust-2026-01" },
      rotated_key_ok: { ok: true, reason: "ok", key_id: "trust-2026-02" },
      revoked_key: { ok: false, reason: "key_revoked", key_id: "trust-2026-revoked" },
      unknown_key_id: { ok: false, reason: "unknown_key_id", key_id: "trust-2099-absent" },
      future_not_before_ok: {
        ok: true,
        reason: "ok",
        key_id: "trust-2026-03",
        note: "neither engine compares not_before to a clock; callers own that policy",
      },
      tampered_signature: { ok: false, reason: "signature_invalid" },
    },
    malformed_stores: malformed,
    rotation: {
      add_key: { key_id: "trust-2026-09", public_key: addedPublicKey, not_before: null },
      revoke: {
        key_id: "trust-2026-02",
        at: "2026-12-22T00:00:00Z",
        reason: "scheduled-rotation",
      },
      fingerprints: Object.fromEntries(
        ["trust-2026-01", "trust-2026-02", "trust-2026-03", "trust-2026-revoked"].map(
          (keyId) => {
            const seed = {
              "trust-2026-01": SEED_ACTIVE,
              "trust-2026-02": SEED_ROTATED,
              "trust-2026-03": SEED_FUTURE,
              "trust-2026-revoked": SEED_REVOKED,
            }[keyId]!;
            return [keyId, fingerprintFor(publicKeyFor(seed))];
          },
        ),
      ),
    },
  };
}

const built = buildCorpus();
if (REGENERATE) {
  writeFileSync(VECTOR_PATH, `${JSON.stringify(built, null, 2)}\n`);
}

const vectors = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as TrustVectors;
const store = TrustStore.fromDict(vectors.trust_store);
const resolver = store.resolver();

describe("receipt trust-store conformance vectors", () => {
  it("is the deterministic output of this signer", () => {
    expect(vectors).toEqual(built);
  });

  it("matches the frozen verdict for every receipt", () => {
    expect(Object.keys(vectors.expected).length).toBe(
      Object.keys(vectors.receipts).length,
    );
    for (const [name, expected] of Object.entries(vectors.expected)) {
      for (const verify of [verifyReceipt, verifyForIngest]) {
        const result =
          verify === verifyForIngest
            ? verifyForIngest(vectors.receipts[name], resolver)
            : verifyReceipt(vectors.receipts[name], { keyResolver: resolver });
        expect(result.ok, `${name}: ${result.reason}`).toBe(expected.ok);
        expect(result.reason, name).toBe(expected.reason);
        if (expected.key_id !== undefined) expect(result.key_id, name).toBe(expected.key_id);
      }
    }
  });

  it("resolves records by id and by public key material", () => {
    expect(store.lookup("trust-2026-01")?.keyId).toBe("trust-2026-01");
    expect(store.lookup("trust-2099-absent")).toBeNull();
    expect(store.findByPublicKey(Buffer.from(publicKeyFor(SEED_ROTATED), "base64"))?.keyId).toBe(
      "trust-2026-02",
    );
    expect(store.findByPublicKey(Buffer.alloc(32, 0))).toBeNull();
    expect(store.activeKeys().map((entry) => entry.keyId)).toEqual([
      "trust-2026-01",
      "trust-2026-02",
      "trust-2026-03",
    ]);
    expect(store.revokedKeys().map((entry) => entry.keyId)).toEqual(["trust-2026-revoked"]);
    expect(store.fingerprint("trust-2026-01")).toBe(vectors.rotation.fingerprints["trust-2026-01"]);
    expect(store.fingerprint("trust-2099-absent")).toBeNull();
  });

  it("carries not_before without enforcing it (no clock policy)", () => {
    const future = store.lookup("trust-2026-03");
    expect(future?.notBefore).toBe("2027-01-01T00:00:00Z");
    expect(store.lookup("trust-2026-revoked")?.revokedAt).toBe("2026-12-18T00:00:00Z");
  });

  it("rejects every malformed trust store with its stable code", () => {
    expect(vectors.malformed_stores.length).toBeGreaterThanOrEqual(17);
    for (const entry of vectors.malformed_stores) {
      let caught: TrustStoreError | null = null;
      try {
        if ("json_text" in entry) TrustStore.fromJSON(entry.json_text!);
        else TrustStore.fromDict(entry.document);
      } catch (error) {
        caught = error as TrustStoreError;
      }
      expect(caught, entry.name).toBeInstanceOf(TrustStoreError);
      expect(caught!.code, entry.name).toBe(entry.error_code);
    }
  });

  it("rotates: add, revoke, and read back the document", () => {
    const rotated = TrustStore.fromDict(vectors.trust_store);
    const { add_key: added, revoke: revoked } = vectors.rotation;
    const record = rotated.addKey(added.key_id, Buffer.from(added.public_key, "base64"));
    expect(record.status).toBe("active");
    expect(rotated.fingerprint(added.key_id)).toBe(fingerprintFor(added.public_key));

    const revokedRecord = rotated.revoke(revoked.key_id, {
      at: revoked.at,
      reason: revoked.reason,
    });
    expect(revokedRecord).toMatchObject({
      keyId: revoked.key_id,
      status: "revoked",
      revokedAt: revoked.at,
    });
    expect(rotated.activeKeys().map((entry) => entry.keyId)).not.toContain(revoked.key_id);

    const result = verifyReceipt(vectors.receipts.rotated_key_ok, {
      keyResolver: rotated.resolver(),
    });
    expect(result).toMatchObject({ ok: false, reason: "key_revoked" });

    const roundTrip = TrustStore.fromDict(rotated.toDict());
    expect(roundTrip.toDict()).toEqual(rotated.toDict());
    expect(roundTrip.fingerprint(added.key_id)).toBe(rotated.fingerprint(added.key_id));
  });
});
