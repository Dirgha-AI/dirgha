/**
 * Offline tests for canonical dirgha.receipt/v1 emit/verify and trust hooks.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  ReplayGuard,
  TrustStore,
  canonicalizeJcs,
  detectFormat,
  publicKeyRawBytes,
  signReceipt,
  toPrivateKeyObject,
  toPublicKeyObject,
  verifyForIngest,
  verifyReceipt,
  type CanonicalReceipt,
} from "../index.js";

const SEED = Buffer.alloc(32, 0x11);
const OTHER_SEED = Buffer.alloc(32, 0x77);
const privateKey = toPrivateKeyObject(SEED);
const publicKey = toPublicKeyObject(privateKey);
const issuedAt = "2026-12-19T00:00:00Z";
const nonce = "00112233445566778899aabbccddeeff";

function store(revoked = false): TrustStore {
  const trust = new TrustStore();
  trust.addKey("canonical-2026-01", publicKeyRawBytes(publicKey));
  if (revoked) trust.revoke("canonical-2026-01", { reason: "test" });
  return trust;
}

function receipt(overrides: Partial<Record<string, unknown>> = {}): CanonicalReceipt {
  return signReceipt(
    { action_id: "act-1", decision: "ALLOW", ...(overrides.payload as object | undefined) },
    privateKey,
    {
      keyId: "canonical-2026-01",
      kind: "decision",
      nonce,
      issuedAt,
      ...(overrides.kind ? { kind: overrides.kind as string } : {}),
    },
  );
}

describe("canonical dirgha.receipt/v1", () => {
  it("emits a versioned canonical receipt with JCS payload binding", () => {
    const emitted = receipt();
    expect(emitted.schema).toBe("dirgha.receipt/v1");
    expect(emitted.algorithm).toBe("Ed25519");
    expect(emitted.key_id).toBe("canonical-2026-01");
    expect(emitted.payload_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(emitted.signature).toMatch(/^[A-Za-z0-9+/]{86}==$/);
    expect(detectFormat(emitted)).toBe("canonical");
    expect(canonicalizeJcs(emitted.payload)).toBe(
      '{"action_id":"act-1","decision":"ALLOW"}',
    );
  });

  it("verifies offline with a resolver callback, pinned key or custom verifier", () => {
    const emitted = receipt();
    const trust = store();
    const byResolver = verifyReceipt(emitted, { keyResolver: trust.resolver() });
    expect(byResolver).toMatchObject({
      ok: true,
      reason: "ok",
      format: "canonical",
      key_id: "canonical-2026-01",
      algorithm: "Ed25519",
      trust: "ed25519-verified",
      state: "verified",
      payload: { action_id: "act-1", decision: "ALLOW" },
    });
    expect(byResolver.receipt_sha256).toMatch(/^[a-f0-9]{64}$/);

    expect(verifyReceipt(emitted, { publicKey }).ok).toBe(true);

    // Clean UN2-style lookup function returning a record.
    const lookup = (keyId: string) =>
      keyId === "canonical-2026-01"
        ? { keyId, publicKey: publicKeyRawBytes(publicKey), status: "active" as const }
        : null;
    expect(verifyReceipt(emitted, { keyResolver: lookup }).ok).toBe(true);

    let calls = 0;
    const byCallback = verifyReceipt(emitted, {
      keyResolver: trust.resolver(),
      signatureVerifier: ({ keyId, signature }) => {
        calls += 1;
        expect(keyId).toBe("canonical-2026-01");
        expect(signature.length).toBe(64);
        return true;
      },
    });
    expect(byCallback.ok).toBe(true);
    expect(calls).toBe(1);
  });

  it("rejects tampering, malformed envelopes and wrong keys", () => {
    const emitted = receipt();
    const trust = store();
    const options = { keyResolver: trust.resolver() };

    const tamperedPayload = { ...emitted, payload: { ...emitted.payload, decision: "DENY" } };
    expect(verifyReceipt(tamperedPayload, options)).toMatchObject({
      ok: false,
      reason: "payload_hash_mismatch",
      state: "failed",
    });

    const flipped = emitted.signature[0] === "A" ? "B" : "A";
    const tamperedSignature = { ...emitted, signature: flipped + emitted.signature.slice(1) };
    expect(verifyReceipt(tamperedSignature, options).reason).toBe("signature_invalid");

    const tamperedKind = { ...emitted, kind: "other" };
    expect(verifyReceipt(tamperedKind, options).reason).toBe("signature_invalid");

    const withEmbeddedKey = { ...emitted, public_key: publicKeyRawBytes(publicKey).toString("base64") };
    expect(verifyReceipt(withEmbeddedKey, options).reason).toBe("unknown_format");

    const badAlgorithm = { ...emitted, algorithm: "RSA" };
    expect(verifyReceipt(badAlgorithm, options).reason).toBe("unsupported_algorithm");

    expect(verifyReceipt({ ...emitted, key_id: "missing" }, options).reason).toBe("unknown_key_id");
    expect(verifyReceipt(emitted, { ...options, keyId: "other-key" }).reason).toBe("key_id_mismatch");

    const otherKey = toPrivateKeyObject(OTHER_SEED);
    const forged = signReceipt(emitted.payload, otherKey, {
      keyId: "canonical-2026-01",
      kind: "decision",
      nonce,
      issuedAt,
    });
    expect(verifyReceipt(forged, options).reason).toBe("signature_invalid");
  });

  it("fails closed on revoked keys and missing trust anchors", () => {
    const emitted = receipt();
    expect(verifyReceipt(emitted)).toMatchObject({
      ok: false,
      reason: "trust_store_required",
    });
    expect(
      verifyReceipt(emitted, { keyResolver: store(true).resolver() }),
    ).toMatchObject({
      ok: false,
      reason: "key_revoked",
      key_id: "canonical-2026-01",
    });
    expect(verifyForIngest(emitted, null).reason).toBe("trust_store_required");
    expect(verifyForIngest(emitted, store().resolver()).ok).toBe(true);
  });

  it("binds expected payload fields and detects replays", () => {
    const emitted = receipt();
    const options = { keyResolver: store().resolver() };
    expect(verifyReceipt(emitted, { ...options, expected: { decision: "ALLOW" } }).ok).toBe(true);
    expect(
      verifyReceipt(emitted, { ...options, expected: { decision: "DENY" } }),
    ).toMatchObject({ ok: false, reason: "expected_mismatch" });

    const guard = new ReplayGuard();
    expect(verifyReceipt(emitted, { ...options, replayGuard: guard }).ok).toBe(true);
    expect(
      verifyReceipt(emitted, { ...options, replayGuard: guard }),
    ).toMatchObject({ ok: false, reason: "replay_detected" });
    expect(guard.size).toBe(1);
  });

  it("validates emit options", () => {
    expect(() =>
      signReceipt({}, privateKey, { keyId: "", kind: "decision" }),
    ).toThrow(/keyId/);
    expect(() =>
      signReceipt({}, privateKey, { keyId: "k", kind: "Bad Kind" }),
    ).toThrow(/kind/);
    expect(() =>
      signReceipt({}, privateKey, { keyId: "k", kind: "decision", nonce: "short" }),
    ).toThrow(/nonce/);
  });
});
