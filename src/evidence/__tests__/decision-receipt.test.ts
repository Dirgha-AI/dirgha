/**
 * Offline contract tests for canonical decision receipts and evidence bundles.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canonicalizeJcs,
  generateEd25519Keypair,
} from "../../safety/lokahi-crypto.js";
import {
  DECISION_RECEIPT_SCHEMA,
  EVIDENCE_BUNDLE_SCHEMA,
  createDecisionReceipt,
  createEvidenceBundle,
  exportJsonl,
  parseJsonl,
  signReceipt,
  verifyBundle,
  verifyReceipt,
  type DecisionReceipt,
  type DecisionReceiptInput,
} from "../index.js";

const ISSUED_AT = "2026-12-08T12:00:00.000Z";
const ACTION_DIGEST = `sha256:${"a".repeat(64)}`;
const POLICY_DIGEST = `sha256:${"b".repeat(64)}`;
const signer = generateEd25519Keypair();
const otherSigner = generateEd25519Keypair();

function receiptInput(
  overrides: Partial<DecisionReceiptInput> = {},
): DecisionReceiptInput {
  return {
    receiptId: "dr_test_1",
    actionId: "act_test_1",
    actionDigest: ACTION_DIGEST,
    decision: "ALLOW",
    reasonCode: "POLICY_ALLOW",
    policy: { id: "test-policy/1", digest: POLICY_DIGEST },
    approvals: [],
    obligations: [],
    evidenceRefs: [
      { type: "arniko.findings/2", digest: POLICY_DIGEST, state: "present" },
    ],
    outcomeRef: null,
    issuedAt: ISSUED_AT,
    ...overrides,
  };
}

function signedReceipt(
  overrides: Partial<DecisionReceiptInput> = {},
): DecisionReceipt {
  return signReceipt(
    createDecisionReceipt(receiptInput(overrides)),
    signer.privateKeyPem,
    "test-key-1",
  );
}

describe("decision receipts", () => {
  it("creates the canonical unsigned schema without granting permission", () => {
    const receipt = createDecisionReceipt(receiptInput());

    expect(receipt).toMatchObject({
      schema: DECISION_RECEIPT_SCHEMA,
      actionId: "act_test_1",
      actionDigest: ACTION_DIGEST,
      decision: "ALLOW",
      reasonCode: "POLICY_ALLOW",
      approvals: [],
      obligations: [],
      outcomeRef: null,
      issuedAt: ISSUED_AT,
      issuer: null,
      signature: null,
    });
    // Signed per-field digests are derived at creation time.
    expect(receipt.fieldDigests).toMatchObject({
      decision: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      approvals: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      outcomeRef: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    });
  });

  it("signs and verifies the exact returned unsigned payload, including issuer", () => {
    const receipt = signedReceipt();
    const { signature, ...unsigned } = receipt;

    expect(signature?.alg).toBe("Ed25519");
    expect(signature?.kid).toBe("test-key-1");
    expect(receipt.issuer).toMatch(/^key:sha256:[a-f0-9]{64}$/);
    expect(verifyReceipt(receipt, signer.publicKeyPem)).toEqual({ ok: true, errors: [] });

    // Independent check: no helper-only fields were injected into the signed body.
    expect(
      cryptoVerify(
        null,
        Buffer.from(canonicalizeJcs(unsigned), "utf8"),
        createPublicKey(signer.publicKeyPem),
        Buffer.from(signature!.value, "base64url"),
      ),
    ).toBe(true);

    const reordered = Object.fromEntries(Object.entries(receipt).reverse());
    expect(verifyReceipt(reordered, signer.publicKeyPem).ok).toBe(true);
  });

  it.each([
    ["action", { actionId: "act_tampered" }],
    ["decision", { decision: "DENY" }],
    ["reason", { reasonCode: "POLICY_DENY" }],
    ["policy", { policy: { id: "other-policy/1", digest: POLICY_DIGEST } }],
    ["outcome reference", { outcomeRef: { type: "executor.outcome/1", state: "present" } }],
  ] as const)("rejects a tampered %s field", (_label, override) => {
    const receipt = signedReceipt();
    const tampered = { ...receipt, ...override } as DecisionReceipt;

    const result = verifyReceipt(tampered, signer.publicKeyPem);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("signature verification failed");
  });

  it.each([
    ["decision", { decision: "DENY" }],
    ["outcomeRef", { outcomeRef: { type: "executor.outcome/1", state: "present" } }],
    ["approvals", { approvals: [{ approver: "mallory", verdict: "APPROVED" }] }],
    ["policy", { policy: { id: "other-policy/1", digest: POLICY_DIGEST } }],
    ["actionDigest", { actionDigest: `sha256:${"f".repeat(64)}` }],
    ["obligations", { obligations: [{ kind: "injected" }] }],
    ["evidenceRefs", { evidenceRefs: [] }],
  ] as const)("names the tampered %s field", (field, override) => {
    const receipt = signedReceipt();
    const tampered = { ...receipt, ...override } as DecisionReceipt;

    const result = verifyReceipt(tampered, signer.publicKeyPem);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain(`tampered field: ${field}`);
    // The legacy signature error code is preserved alongside the field name.
    expect(result.errors).toContain("signature verification failed");
  });

  it("still verifies a legacy receipt signed without fieldDigests", () => {
    // A receipt in the pre-fieldDigests wire shape: same payload minus the
    // digests, re-signed over exactly that payload. Signature-only
    // verification must keep accepting it.
    const { fieldDigests: _digests, signature: _sig, ...unsigned } = signedReceipt();
    const value = cryptoSign(
      null,
      Buffer.from(canonicalizeJcs(unsigned), "utf8"),
      createPrivateKey(signer.privateKeyPem),
    ).toString("base64url");
    const legacy = {
      ...unsigned,
      signature: { alg: "Ed25519", kid: "test-key-1", value },
    } as DecisionReceipt;
    expect(legacy.fieldDigests).toBeUndefined();
    expect(verifyReceipt(legacy, signer.publicKeyPem)).toEqual({ ok: true, errors: [] });

    // Without digests a tamper cannot be attributed to a field; it still
    // fails closed on the signature.
    const tampered = { ...legacy, decision: "DENY" as const };
    const result = verifyReceipt(tampered, signer.publicKeyPem);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("signature verification failed");
    expect(result.errors.some((error) => error.startsWith("tampered field:"))).toBe(false);
  });

  it("rejects a receipt verified with the wrong key", () => {
    const result = verifyReceipt(signedReceipt(), otherSigner.publicKeyPem);

    expect(result.ok).toBe(false);
    expect(result.errors).toContain("issuer does not match verification key");
    expect(result.errors).toContain("signature verification failed");
  });

  it("rejects an issuer that does not match the verification key", () => {
    const receipt = signReceipt(
      createDecisionReceipt(receiptInput({ issuer: "did:key:wrong-issuer" })),
      signer.privateKeyPem,
      "test-key-1",
    );

    const result = verifyReceipt(receipt, signer.publicKeyPem);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("issuer does not match verification key");
  });

  it.each([
    ["missing", null],
    ["wrong algorithm", { alg: "RSA", kid: "test-key-1", value: "AAAA" }],
    ["missing key id", { alg: "Ed25519", value: "AAAA" }],
    ["invalid base64url", { alg: "Ed25519", kid: "test-key-1", value: "not!base64url" }],
    ["wrong length", { alg: "Ed25519", kid: "test-key-1", value: "AAAA" }],
  ])("fails closed on a %s signature", (_label, signature) => {
    const receipt = { ...signedReceipt(), signature } as DecisionReceipt;
    expect(verifyReceipt(receipt, signer.publicKeyPem).ok).toBe(false);
  });

  it("rejects invalid receipt input", () => {
    expect(() =>
      createDecisionReceipt(receiptInput({ decision: "ALLOWED" as never })),
    ).toThrow(/decision must be one of/);
    expect(() =>
      createDecisionReceipt(receiptInput({ actionDigest: "not-a-digest" })),
    ).toThrow(/actionDigest must be a sha256 digest/);
  });

  it.each([
    ["missing actionId", { actionId: undefined }, "invalid actionId"],
    ["blank reasonCode", { reasonCode: " " }, "invalid reasonCode"],
    ["null policy", { policy: null }, "invalid policy"],
    ["array policy", { policy: [] }, "invalid policy"],
    ["null approvals", { approvals: null }, "approvals must be an array"],
    ["object obligations", { obligations: {} }, "obligations must be an array"],
    ["string evidenceRefs", { evidenceRefs: "bad" }, "evidenceRefs must be an array"],
    ["invalid issuedAt", { issuedAt: "not-a-date" }, "invalid issuedAt"],
    ["blank issuer", { issuer: " " }, "issuer must be a non-empty string or null"],
  ])("rejects %s during receipt creation", (_label, override, message) => {
    expect(() =>
      createDecisionReceipt({
        ...receiptInput(),
        ...override,
      } as unknown as DecisionReceiptInput),
    ).toThrow(message);
  });

  it.each([
    ["actionId", undefined, "invalid actionId"],
    ["reasonCode", "", "invalid reasonCode"],
    ["policy", null, "invalid policy"],
    ["approvals", {}, "invalid approvals: expected an array"],
    ["obligations", null, "invalid obligations: expected an array"],
    ["evidenceRefs", "bad", "invalid evidenceRefs: expected an array"],
    ["issuedAt", "not-a-date", "invalid issuedAt"],
    ["issuer", null, "invalid issuer"],
  ])("rejects invalid signed %s during verification", (field, value, message) => {
    const receipt = { ...signedReceipt(), [field]: value };
    const result = verifyReceipt(receipt, signer.publicKeyPem);

    expect(result.ok).toBe(false);
    expect(result.errors).toContain(message);
  });

  it("refuses to sign a receipt with invalid required fields", () => {
    const receipt = { ...createDecisionReceipt(receiptInput()), actionId: "" };
    expect(() => signReceipt(receipt, signer.privateKeyPem, "test-key-1")).toThrow(
      "invalid actionId",
    );
  });
});

describe("evidence JSONL and bundles", () => {
  it("round-trips canonical JSONL and verifies every restored receipt", () => {
    const receipts = [
      signedReceipt(),
      signedReceipt({
        receiptId: "dr_test_2",
        actionId: "act_test_2",
        decision: "ESCALATE",
        reasonCode: "APPROVAL_REQUIRED",
        outcomeRef: { type: "executor.outcome/1", state: "missing" },
      }),
    ];
    const bundle = createEvidenceBundle(receipts, {
      bundleId: "bundle_test_1",
      createdAt: ISSUED_AT,
      scope: "test",
      limitations: ["offline fixture"],
    });

    const jsonl = exportJsonl(bundle);
    expect(jsonl.endsWith("\n")).toBe(true);
    expect(jsonl.split("\n").filter(Boolean)).toHaveLength(2);

    const restored = createEvidenceBundle(parseJsonl(`\n${jsonl}\n`), {
      bundleId: bundle.bundleId,
      createdAt: bundle.createdAt,
      scope: bundle.scope,
      limitations: bundle.limitations,
    });
    expect(restored.schema).toBe(EVIDENCE_BUNDLE_SCHEMA);
    expect(restored.receipts).toEqual(receipts);
    expect(verifyBundle(restored, signer.publicKeyPem)).toEqual({
      ok: true,
      errors: [],
      verified: 2,
    });
  });

  it("reports the zero-based index of a failing receipt in a bundle", () => {
    const receipts = [
      signedReceipt(),
      signedReceipt({ receiptId: "dr_test_2", actionId: "act_test_2" }),
      signedReceipt({ receiptId: "dr_test_3", actionId: "act_test_3" }),
    ];
    receipts[1] = { ...receipts[1]!, reasonCode: "TAMPERED" };
    const bundle = createEvidenceBundle(receipts, { createdAt: ISSUED_AT });

    const result = verifyBundle(bundle, signer.publicKeyPem);
    expect(result.ok).toBe(false);
    expect(result.verified).toBe(2);
    expect(result.errors).toEqual([
      {
        index: 1,
        errors: ["tampered field: reasonCode", "signature verification failed"],
      },
    ]);
  });

  it("fails closed for an empty evidence bundle", () => {
    const bundle = createEvidenceBundle([], { createdAt: ISSUED_AT });

    expect(verifyBundle(bundle, signer.publicKeyPem)).toEqual({
      ok: false,
      errors: ["evidence bundle has no receipts"],
      verified: 0,
    });
  });

  it("rejects malformed JSONL instead of silently dropping it", () => {
    expect(() => parseJsonl('{"schema":')).toThrow();
  });
});
