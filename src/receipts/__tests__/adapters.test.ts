/**
 * Adapter round-trip and legacy-unchecked state tests.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TrustStore,
  auditEntryFromCanonical,
  auditEntryHash,
  decisionReceiptFromCanonical,
  emitFromAuditEntry,
  emitFromDecisionReceipt,
  toPrivateKeyObject,
  toPublicKeyObject,
  verifyAnyReceipt,
  verifyLegacyAuditChain,
  verifyLegacyAuditEntry,
  verifyLegacyDecisionReceipt,
  verifyLegacyEvidenceBundle,
} from "../index.js";
import {
  createEvidenceBundle,
  type DecisionReceipt,
} from "../../evidence/decision-receipt.js";
import {
  createEvidenceCheckpoint,
  signEvidenceCheckpoint,
} from "../../evidence/checkpoint.js";

const KEY_SEED = Buffer.alloc(32, 0x11);
const privateKey = toPrivateKeyObject(KEY_SEED);
const publicKey = toPublicKeyObject(privateKey);

function loadVectors() {
  const path = resolve(process.cwd(), "src/receipts/vectors/receipts-v1.json");
  return JSON.parse(readFileSync(path, "utf8")) as {
    trust_store: unknown;
    dirgha: {
      decision_receipt: DecisionReceipt;
      canonical_from_decision: Record<string, unknown>;
      decision_emit: { key_id: string; kind: string; nonce: string; issued_at: string };
      audit_entry: Record<string, unknown>;
      canonical_from_audit: Record<string, unknown>;
      audit_emit: { key_id: string; kind: string; nonce: string; issued_at: string };
    };
  };
}

function store(): TrustStore {
  return TrustStore.fromDict(loadVectors().trust_store);
}

function legacyDecision(): DecisionReceipt {
  return loadVectors().dirgha.decision_receipt;
}

function legacyAudit(): Record<string, unknown> {
  return loadVectors().dirgha.audit_entry;
}

describe("Dirgha evidence/audit adapters", () => {
  it("emits canonical receipts deterministically and round-trips losslessly", () => {
    const vectors = loadVectors();
    const decision = legacyDecision();
    const emittedDecision = emitFromDecisionReceipt(decision, privateKey, {
      keyId: vectors.dirgha.decision_emit.key_id,
      kind: vectors.dirgha.decision_emit.kind,
      nonce: vectors.dirgha.decision_emit.nonce,
      issuedAt: vectors.dirgha.decision_emit.issued_at,
    });
    expect(emittedDecision).toEqual(vectors.dirgha.canonical_from_decision);
    expect(decisionReceiptFromCanonical(emittedDecision)).toEqual(decision);

    const audit = legacyAudit();
    const emittedAudit = emitFromAuditEntry(audit, privateKey, {
      keyId: vectors.dirgha.audit_emit.key_id,
      kind: vectors.dirgha.audit_emit.kind,
      nonce: vectors.dirgha.audit_emit.nonce,
      issuedAt: vectors.dirgha.audit_emit.issued_at,
    });
    expect(emittedAudit).toEqual(vectors.dirgha.canonical_from_audit);
    expect(auditEntryFromCanonical(emittedAudit)).toEqual(audit);

    const options = { keyResolver: store().resolver() };
    expect(verifyAnyReceipt(emittedDecision, options)).toMatchObject({
      ok: true,
      state: "verified",
      format: "canonical",
    });
    expect(verifyAnyReceipt(emittedAudit, options)).toMatchObject({
      ok: true,
      state: "verified",
      format: "canonical",
    });
  });

  it("verifies legacy decision receipts with a key and reports honest legacy-unchecked without one", () => {
    const record = legacyDecision();
    const withResolver = verifyLegacyDecisionReceipt(record, {
      keyResolver: store().resolver(),
    });
    expect(withResolver).toMatchObject({
      ok: true,
      reason: "ok",
      format: "legacy-decision",
      trust: "ed25519-verified",
      state: "verified",
      key_id: "canonical-2026-01",
    });
    expect(verifyLegacyDecisionReceipt(record, { publicKey }).ok).toBe(true);

    const unchecked = verifyLegacyDecisionReceipt(record);
    expect(unchecked).toMatchObject({
      ok: false,
      reason: "legacy_key_required",
      state: "legacy-unchecked",
      legacy_unchecked: true,
    });

    const tampered = {
      ...record,
      decision: "DENY",
    } as unknown as DecisionReceipt;
    expect(verifyLegacyDecisionReceipt(tampered, { publicKey })).toMatchObject({
      ok: false,
      reason: "legacy_signature_invalid",
      state: "failed",
    });

    const revoked = store();
    revoked.revoke("canonical-2026-01", { reason: "test" });
    expect(
      verifyLegacyDecisionReceipt(record, { keyResolver: revoked.resolver() }).reason,
    ).toBe("key_revoked");
  });

  it("verifies legacy audit entries and chains but keeps them legacy-unchecked", () => {
    const entry = legacyAudit();
    expect(verifyLegacyAuditEntry(entry)).toMatchObject({
      ok: false,
      reason: "unsigned_audit_record",
      state: "legacy-unchecked",
      legacy_unchecked: true,
    });
    expect(verifyLegacyAuditEntry({ ...entry, payload: { tampered: true } }).reason).toBe(
      "legacy_hash_mismatch",
    );

    const secondBase: Record<string, unknown> = {
      id: "audit-vector-2",
      ts: "2026-12-19T00:00:01.000Z",
      sessionId: "session-vector-1",
      kind: "tool_call",
      payload: { tool: "fs_read" },
      prevHash: entry.hash,
    };
    const second = { ...secondBase, hash: auditEntryHash(secondBase) };
    const chain = verifyLegacyAuditChain([entry, second]);
    expect(chain).toMatchObject({
      ok: false,
      state: "legacy-unchecked",
      legacy_unchecked: true,
      integrity_ok: true,
      verified: 2,
      total: 2,
    });
    expect(verifyLegacyAuditChain([second, entry])).toMatchObject({
      state: "failed",
      integrity_ok: false,
    });
    expect(verifyLegacyAuditChain([entry, { ...second, hash: "0".repeat(64) }]).state).toBe(
      "failed",
    );
  });

  it("verifies legacy evidence bundles with pinned key, resolver or honest unchecked state", () => {
    const decision = legacyDecision();
    const checkpoint = signEvidenceCheckpoint(
      createEvidenceCheckpoint([decision], "2026-12-19T00:00:00Z"),
      privateKey,
      "canonical-2026-01",
    );
    const bundle = createEvidenceBundle([decision], { checkpoint });

    expect(verifyLegacyEvidenceBundle(bundle, { publicKey })).toMatchObject({
      ok: true,
      state: "verified",
      format: "legacy-evidence-bundle",
      verified: 1,
      total: 1,
    });
    expect(
      verifyLegacyEvidenceBundle(bundle, { keyResolver: store().resolver() }),
    ).toMatchObject({ ok: true, state: "verified", verified: 1 });
    expect(verifyLegacyEvidenceBundle(bundle)).toMatchObject({
      ok: false,
      state: "legacy-unchecked",
      legacy_unchecked: true,
    });

    const tampered = {
      ...bundle,
      receipts: [{ ...decision, decision: "DENY" }],
    };
    expect(verifyLegacyEvidenceBundle(tampered, { publicKey })).toMatchObject({
      ok: false,
      state: "failed",
    });
  });

  it("dispatches canonical, legacy and unknown records", () => {
    const vectors = loadVectors();
    const options = { keyResolver: store().resolver() };
    expect(
      verifyAnyReceipt(vectors.dirgha.canonical_from_decision, options).state,
    ).toBe("verified");
    expect(verifyAnyReceipt(legacyDecision(), options).state).toBe("verified");
    expect(verifyAnyReceipt(legacyAudit()).state).toBe("legacy-unchecked");
    expect(verifyAnyReceipt({ hello: "world" })).toMatchObject({
      ok: false,
      reason: "unknown_format",
      state: "failed",
    });
    expect(verifyAnyReceipt(vectors.dirgha.canonical_from_audit, options).state).toBe(
      "verified",
    );

    // Emit rejects non-matching legacy records loudly.
    expect(() =>
      emitFromDecisionReceipt({ schema: "other/1" }, privateKey, { keyId: "k" }),
    ).toThrow(/decision receipt/);
    expect(() =>
      emitFromAuditEntry({ id: "only-id" }, privateKey, { keyId: "k" }),
    ).toThrow(/audit entry/);
  });
});
