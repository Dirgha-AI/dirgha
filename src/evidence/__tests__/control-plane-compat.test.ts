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
  parseEvidenceBundle,
  signReceipt,
  verifyBundle,
} from "../decision-receipt.js";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";
import {
  parseEvidenceBundle as parseControlPlaneBundle,
  verifyEvidenceBundle,
} from "../../../packages/control-plane/src/evidence/verify.ts";

describe("Control Plane evidence wire compatibility", () => {
  function signedBundle() {
    const keys = generateEd25519Keypair();
    const receipt = createDecisionReceipt({
      actionId: "action-1",
      actionDigest: `sha256:${"a".repeat(64)}`,
      decision: "ALLOW",
      reasonCode: "test_allow",
      policy: { pack: "test/1" },
      issuedAt: "2026-12-08T00:00:00.000Z",
    });
    return {
      keys,
      bundle: createEvidenceBundle([
        signReceipt(receipt, keys.privateKeyPem, "evidence-key"),
      ]),
    };
  }

  it("verifies a canonical Dirgha-signed bundle with identical results", () => {
    const { keys, bundle } = signedBundle();
    expect(verifyEvidenceBundle(bundle, keys.publicKeyPem)).toEqual(
      verifyBundle(bundle, keys.publicKeyPem),
    );
    expect(verifyEvidenceBundle(bundle, keys.publicKeyPem)).toMatchObject({
      ok: true,
      verified: 1,
      errors: [],
    });
  });

  it.each([
    ["wrong bundle schema", (bundle: Record<string, unknown>) => { bundle.schema = "other/1"; }],
    ["wrong receipt schema", (bundle: Record<string, unknown>) => {
      (bundle.receipts as Array<Record<string, unknown>>)[0]!.schema = "other/1";
    }],
    ["non-object receipt", (bundle: Record<string, unknown>) => {
      (bundle.receipts as unknown[])[0] = null;
    }],
    ["missing issuer", (bundle: Record<string, unknown>) => {
      delete (bundle.receipts as Array<Record<string, unknown>>)[0]!.issuer;
    }],
    ["blank key id", (bundle: Record<string, unknown>) => {
      ((bundle.receipts as Array<Record<string, unknown>>)[0]!.signature as Record<string, unknown>).kid = " ";
    }],
    ["missing signature", (bundle: Record<string, unknown>) => {
      (bundle.receipts as Array<Record<string, unknown>>)[0]!.signature = null;
    }],
    ["tampered receipt", (bundle: Record<string, unknown>) => {
      (bundle.receipts as Array<Record<string, unknown>>)[0]!.decision = "DENY";
    }],
  ])("returns identical errors for %s", (_label, mutate) => {
    const { keys, bundle } = signedBundle();
    mutate(bundle as unknown as Record<string, unknown>);
    const controlPlane = verifyEvidenceBundle(bundle, keys.publicKeyPem);
    expect(controlPlane.ok).toBe(false);
    expect(controlPlane).toEqual(verifyBundle(bundle, keys.publicKeyPem));
  });

  it("returns identical errors for a wrong trusted key", () => {
    const { bundle } = signedBundle();
    const wrongKey = generateEd25519Keypair().publicKeyPem;
    expect(verifyEvidenceBundle(bundle, wrongKey)).toEqual(verifyBundle(bundle, wrongKey));
  });

  it("returns identical errors for an invalid trusted key", () => {
    const { bundle } = signedBundle();
    expect(verifyEvidenceBundle(bundle, "not a public key")).toEqual(
      verifyBundle(bundle, "not a public key"),
    );
  });

  it("rejects malformed JSON with the same error on both sides", () => {
    expect(() => parseEvidenceBundle('{"schema":')).toThrow("malformed evidence JSON");
    expect(() => parseControlPlaneBundle('{"schema":')).toThrow("malformed evidence JSON");
  });
});
