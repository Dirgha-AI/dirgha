/**
 * DSSE export slice (SCITT decision 2026-12-10): a signed receipt wrapped in
 * a DSSE envelope verifies offline only when BOTH the inner receipt and the
 * outer PAE signature check out under the pinned key.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  createDecisionReceipt,
  exportDsseReceipt,
  signReceipt,
  verifyDsseReceipt,
  type DecisionReceipt,
} from "../decision-receipt.js";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";

function signedReceipt(): { receipt: DecisionReceipt; keys: ReturnType<typeof generateEd25519Keypair> } {
  const keys = generateEd25519Keypair();
  const receipt = createDecisionReceipt({
    actionId: "action-dsse",
    actionDigest: `sha256:${"c".repeat(64)}`,
    decision: "ALLOW",
    reasonCode: "dsse_test_allow",
    policy: { pack: "test/1" },
    issuedAt: "2026-12-10T00:00:00.000Z",
  });
  return { receipt: signReceipt(receipt, keys.privateKeyPem, "dsse-key"), keys };
}

describe("DSSE receipt envelopes", () => {
  it("round-trips a signed receipt", () => {
    const { receipt, keys } = signedReceipt();
    const envelope = exportDsseReceipt(receipt, keys.privateKeyPem);
    expect(envelope.payloadType).toBe("application/vnd.dirgha.decision-receipt.v1+json");
    expect(envelope.signatures).toHaveLength(1);
    expect(envelope.signatures[0]?.keyid).toBe("dsse-key");
    expect(verifyDsseReceipt(envelope, keys.publicKeyPem)).toEqual({ ok: true, errors: [] });
  });

  it("rejects a tampered payload even when re-encoded consistently", () => {
    const { receipt, keys } = signedReceipt();
    const envelope = exportDsseReceipt(receipt, keys.privateKeyPem);
    const payload = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8")) as Record<string, unknown>;
    payload.decision = "DENY";
    const tampered = { ...envelope, payload: Buffer.from(JSON.stringify(payload), "utf8").toString("base64") };
    expect(verifyDsseReceipt(tampered, keys.publicKeyPem).ok).toBe(false);
  });

  it("rejects verification under the wrong key", () => {
    const { receipt, keys } = signedReceipt();
    const envelope = exportDsseReceipt(receipt, keys.privateKeyPem);
    const other = generateEd25519Keypair();
    expect(verifyDsseReceipt(envelope, other.publicKeyPem).ok).toBe(false);
  });

  it("rejects a wrong payloadType and malformed envelopes", () => {
    const { receipt, keys } = signedReceipt();
    const envelope = exportDsseReceipt(receipt, keys.privateKeyPem);
    expect(verifyDsseReceipt({ ...envelope, payloadType: "text/plain" }, keys.publicKeyPem).ok).toBe(false);
    expect(verifyDsseReceipt(null, keys.publicKeyPem).ok).toBe(false);
    expect(verifyDsseReceipt({ ...envelope, payload: "!!not-base64!!" }, keys.publicKeyPem).ok).toBe(false);
    expect(verifyDsseReceipt({ ...envelope, signatures: [] }, keys.publicKeyPem).ok).toBe(false);
  });

  it("refuses to export an unsigned receipt", () => {
    const keys = generateEd25519Keypair();
    const unsigned = createDecisionReceipt({
      actionId: "action-unsigned",
      actionDigest: `sha256:${"d".repeat(64)}`,
      decision: "DENY",
      reasonCode: "unsigned",
      policy: { pack: "test/1" },
    });
    expect(() => exportDsseReceipt(unsigned, keys.privateKeyPem)).toThrow(/signed receipt/);
  });
});
