/**
 * Cross-format conformance vectors (canonical + legacy dialects + adapters).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TrustStore,
  detectFormat,
  signReceipt,
  toPrivateKeyObject,
  verifyForIngest,
  verifyReceipt,
  type CanonicalReceipt,
} from "../index.js";

interface Vectors {
  schema: string;
  hmac_key: string;
  trust_store: unknown;
  receipts: Record<string, unknown>;
  expected_ingest: Record<
    string,
    { ok: boolean; reason: string; format: string; key_id?: string }
  >;
  dirgha: {
    canonical_from_decision: CanonicalReceipt;
    canonical_from_audit: CanonicalReceipt;
  };
}

const vectors = JSON.parse(
  readFileSync(resolve(process.cwd(), "src/receipts/vectors/receipts-v1.json"), "utf8"),
) as Vectors;
const store = TrustStore.fromDict(vectors.trust_store);
const resolver = store.resolver();

describe("receipt conformance vectors", () => {
  it("matches the frozen ingest expectations for every dialect", () => {
    expect(Object.keys(vectors.expected_ingest).length).toBeGreaterThanOrEqual(13);
    for (const [name, expected] of Object.entries(vectors.expected_ingest)) {
      const result = verifyForIngest(vectors.receipts[name], resolver);
      expect(result.ok, `${name}: ${result.reason}`).toBe(expected.ok);
      expect(result.reason, name).toBe(expected.reason);
      expect(result.format, name).toBe(expected.format);
      if (expected.key_id !== undefined) {
        expect(result.key_id, name).toBe(expected.key_id);
      }
    }
  });

  it("keeps legacy default-profile allowances explicit", () => {
    for (const name of ["canonical_ok", "labs_ok", "contextdesk_ok", "core_ed25519_ok"]) {
      const result = verifyReceipt(vectors.receipts[name], { keyResolver: resolver });
      expect(result.ok, name).toBe(true);
      expect(result.trust, name).toBe("ed25519-verified");
      expect(result.state, name).toBe("verified");
      expect(result.receipt_sha256, name).toMatch(/^[a-f0-9]{64}$/);
    }
    const hmac = verifyReceipt(vectors.receipts.core_hmac_ok, {
      hmacKey: vectors.hmac_key,
    });
    expect(hmac).toMatchObject({
      ok: true,
      reason: "ok",
      format: "core",
      trust: "hmac-verified",
      state: "verified",
    });
    const unsigned = verifyReceipt(vectors.receipts.core_unsigned);
    expect(unsigned).toMatchObject({ ok: false, reason: "unsigned_dev_not_trusted" });
    const allowed = verifyReceipt(vectors.receipts.core_unsigned, {
      allowUnsigned: true,
    });
    expect(allowed).toMatchObject({
      ok: true,
      reason: "unsigned_allowed",
      trust: "chain-only",
      state: "legacy-unchecked",
      legacy_unchecked: true,
    });
  });

  it("rebuilds the frozen canonical vector byte-for-byte from the fixed key", () => {
    const stored = vectors.receipts.canonical_ok as CanonicalReceipt;
    const rebuilt = signReceipt(stored.payload, toPrivateKeyObject(Buffer.alloc(32, 0x11)), {
      keyId: stored.key_id,
      kind: stored.kind,
      nonce: stored.nonce,
      issuedAt: stored.issued_at,
    });
    expect(rebuilt).toEqual(stored);
    expect(stored.schema).toBe("dirgha.receipt/v1");
    expect("public_key" in stored).toBe(false);
    expect(detectFormat(stored)).toBe("canonical");
  });

  it("verifies the committed Dirgha-style canonical adapter vectors", () => {
    for (const key of ["canonical_from_decision", "canonical_from_audit"] as const) {
      const result = verifyReceipt(vectors.dirgha[key], { keyResolver: resolver });
      expect(result.ok, key).toBe(true);
      expect(result.key_id).toBe("canonical-2026-01");
      expect(result.state).toBe("verified");
    }
  });

  it("ships schema files matching the canonical constants", () => {
    const schemaDir = resolve(process.cwd(), "src/receipts/schema");
    const receiptSchema = JSON.parse(
      readFileSync(resolve(schemaDir, "dirgha.receipt.v1.schema.json"), "utf8"),
    ) as { properties: Record<string, { const?: string }>; required: string[] };
    expect(receiptSchema.properties.schema?.const).toBe("dirgha.receipt/v1");
    expect(receiptSchema.properties.algorithm?.const).toBe("Ed25519");
    expect(receiptSchema.required).toEqual([
      "schema",
      "kind",
      "key_id",
      "algorithm",
      "payload",
      "payload_sha256",
      "issued_at",
      "nonce",
      "signature",
    ]);
    const checkpointSchema = JSON.parse(
      readFileSync(resolve(schemaDir, "dirgha.receipt-checkpoint.v1.schema.json"), "utf8"),
    ) as { properties: Record<string, { const?: string }> };
    expect(checkpointSchema.properties.schema?.const).toBe("dirgha.receipt-checkpoint/v1");
    const trustSchema = JSON.parse(
      readFileSync(resolve(schemaDir, "dirgha.trust-store.v1.schema.json"), "utf8"),
    ) as { properties: Record<string, { const?: string }> };
    expect(trustSchema.properties.schema?.const).toBe("dirgha.trust-store/v1");
  });
});
