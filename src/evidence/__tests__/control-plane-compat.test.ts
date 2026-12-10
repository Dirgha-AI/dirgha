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
    ["non-object receipt", (bundle: Record<string, unknown>) => {
      (bundle.receipts as unknown[])[0] = null;
    }],
    ["blank key id", (bundle: Record<string, unknown>) => {
      ((bundle.receipts as Array<Record<string, unknown>>)[0]!.signature as Record<string, unknown>).kid = " ";
    }],
    ["missing signature", (bundle: Record<string, unknown>) => {
      (bundle.receipts as Array<Record<string, unknown>>)[0]!.signature = null;
    }],
  ])("returns identical errors for %s", (_label, mutate) => {
    const { keys, bundle } = signedBundle();
    mutate(bundle as unknown as Record<string, unknown>);
    const controlPlane = verifyEvidenceBundle(bundle, keys.publicKeyPem);
    expect(controlPlane.ok).toBe(false);
    expect(controlPlane).toEqual(verifyBundle(bundle, keys.publicKeyPem));
  });

  it.each([
    ["tampered decision", "decision", (receipt: Record<string, unknown>) => { receipt.decision = "DENY"; }],
    ["wrong receipt schema", "schema", (receipt: Record<string, unknown>) => { receipt.schema = "other/1"; }],
    ["missing issuer", "issuer", (receipt: Record<string, unknown>) => { delete receipt.issuer; }],
  ] as const)("agrees on the verdict for %s, with field naming on the canonical side only", (_label, field, mutate) => {
    // Wire compatibility is about accepting/rejecting the same bytes: a
    // receipt signed by the canonical implementation (fieldDigests included
    // in the signed payload) still verifies/fails identically as a verdict
    // in the Control Plane verifier, which ignores the extra field. The
    // canonical verifier additionally names the tampered field; the
    // Control Plane mirror does not (yet) — L6 owns that surface. See
    // src/evidence/SURFACES.md.
    const { keys, bundle } = signedBundle();
    mutate((bundle.receipts as Array<Record<string, unknown>>)[0]!);

    const controlPlane = verifyEvidenceBundle(bundle, keys.publicKeyPem);
    const canonical = verifyBundle(bundle, keys.publicKeyPem);
    expect(controlPlane.ok).toBe(false);
    expect(canonical.ok).toBe(false);
    expect(controlPlane.verified).toBe(canonical.verified);
    expect(JSON.stringify(canonical.errors)).toContain(`tampered field: ${field}`);
    // Every legacy error the Control Plane reports is still reported by the
    // canonical verifier (it only adds the field name).
    for (const failure of controlPlane.errors) {
      if (typeof failure === "string") {
        expect(JSON.stringify(canonical.errors)).toContain(failure);
      } else {
        for (const message of failure.errors) {
          expect(JSON.stringify(canonical.errors)).toContain(message);
        }
      }
    }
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
