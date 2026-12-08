/**
 * Cross-package wire compatibility: a receipt signed by the canonical Dirgha
 * evidence implementation must verify in the Control Plane's package-local
 * verifier, and a tamper must fail in both.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  createDecisionReceipt,
  createEvidenceBundle,
  signReceipt,
} from "../decision-receipt.js";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";
import { verifyEvidenceBundle } from "../../../packages/control-plane/src/evidence/verify.ts";

describe("Control Plane evidence wire compatibility", () => {
  it("verifies a canonical Dirgha-signed bundle", () => {
    const keys = generateEd25519Keypair();
    const receipt = createDecisionReceipt({
      actionId: "action-1",
      actionDigest: `sha256:${"a".repeat(64)}`,
      decision: "ALLOW",
      reasonCode: "test_allow",
      policy: { pack: "test/1" },
      issuedAt: "2026-12-08T00:00:00.000Z",
    });
    const bundle = createEvidenceBundle([signReceipt(receipt, keys.privateKeyPem, "evidence-key")]);
    expect(verifyEvidenceBundle(bundle, keys.publicKeyPem)).toMatchObject({ ok: true, verified: 1, errors: [] });
  });

  it("rejects a tampered canonical receipt", () => {
    const keys = generateEd25519Keypair();
    const receipt = createDecisionReceipt({
      actionId: "action-1",
      actionDigest: `sha256:${"a".repeat(64)}`,
      decision: "ALLOW",
      reasonCode: "test_allow",
      policy: { pack: "test/1" },
      issuedAt: "2026-12-08T00:00:00.000Z",
    });
    const bundle = createEvidenceBundle([signReceipt(receipt, keys.privateKeyPem, "evidence-key")]);
    bundle.receipts[0]!.decision = "DENY";
    expect(verifyEvidenceBundle(bundle, keys.publicKeyPem).ok).toBe(false);
  });
});
