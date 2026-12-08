import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  canonicalizeEvidenceJson,
  evidenceBundleFilename,
  exportEvidenceBundle,
  parseEvidenceBundle,
  verifyEvidenceBundle,
  type EvidenceBundle,
  type EvidenceCrypto,
} from "./evidenceBundle";

const cryptoApi = webcrypto as unknown as EvidenceCrypto;
const issuedAt = "2026-12-08T00:00:00.000Z";

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  const der = publicKey.export({ type: "spki", format: "der" });
  const issuer = `key:sha256:${createHash("sha256").update(der).digest("hex")}`;
  return { publicKeyPem, privateKey, issuer };
}

function signedBundle() {
  const keys = keypair();
  const receipt = {
    schema: "dirgha.decision-receipt/1" as const,
    receiptId: "receipt-1",
    actionId: "action-1",
    actionDigest: `sha256:${"a".repeat(64)}`,
    decision: "ALLOW",
    reasonCode: "test_allow",
    policy: { pack: "test/1" },
    approvals: [],
    obligations: [],
    evidenceRefs: [],
    outcomeRef: null,
    issuedAt,
    issuer: keys.issuer,
    signature: null as { alg: "Ed25519"; kid: string; value: string } | null,
  };
  const { signature: _signature, ...payload } = receipt;
  receipt.signature = {
    alg: "Ed25519",
    kid: "evidence-key",
    value: sign(
      null,
      Buffer.from(canonicalizeEvidenceJson(payload)),
      keys.privateKey,
    ).toString("base64url"),
  };
  const bundle: EvidenceBundle = {
    schema: "dirgha.evidence-bundle/1",
    bundleId: "bundle-1",
    createdAt: issuedAt,
    scope: "workspace/test",
    limitations: ["No execution outcome checked"],
    receipts: [receipt],
  };
  return { bundle, publicKeyPem: keys.publicKeyPem };
}

describe("canonical evidence bundle verification", () => {
  it("verifies a signed bundle and matches the issuer to the pinned key", async () => {
    const { bundle, publicKeyPem } = signedBundle();
    await expect(
      verifyEvidenceBundle(bundle, publicKeyPem, cryptoApi),
    ).resolves.toEqual({ ok: true, errors: [], verified: 1 });
  });

  it("refuses a tampered receipt", async () => {
    const { bundle, publicKeyPem } = signedBundle();
    bundle.receipts[0]!.decision = "DENY";
    const result = await verifyEvidenceBundle(bundle, publicKeyPem, cryptoApi);
    expect(result.ok).toBe(false);
    expect(result.verified).toBe(0);
    expect(result.errors).toContainEqual({
      index: 0,
      errors: expect.arrayContaining(["signature verification failed"]),
    });
  });

  it("fails with the wrong key", async () => {
    const { bundle } = signedBundle();
    const wrong = keypair();
    const result = await verifyEvidenceBundle(bundle, wrong.publicKeyPem, cryptoApi);
    expect(result.ok).toBe(false);
    expect(result.errors).toContainEqual({
      index: 0,
      errors: expect.arrayContaining(["issuer does not match verification key"]),
    });
  });

  it("does not mark an unsigned bundle verified", async () => {
    const { bundle, publicKeyPem } = signedBundle();
    bundle.receipts[0]!.signature = null;
    const result = await verifyEvidenceBundle(bundle, publicKeyPem, cryptoApi);
    expect(result).toMatchObject({ ok: false, verified: 0 });
    expect(result.errors).toContainEqual({
      index: 0,
      errors: expect.arrayContaining(["missing or unsupported signature"]),
    });
  });

  it("requires an explicit key instead of trusting the bundle", async () => {
    const { bundle } = signedBundle();
    await expect(verifyEvidenceBundle(bundle, "", cryptoApi)).resolves.toEqual({
      ok: false,
      errors: ["missing verification key"],
      verified: 0,
    });
  });

  it("rejects malformed JSON and the wrong bundle schema", () => {
    expect(() => parseEvidenceBundle("{")).toThrow(/Malformed JSON/);
    expect(() =>
      parseEvidenceBundle(JSON.stringify({ schema: "other/1", receipts: [] })),
    ).toThrow(/Unsupported evidence bundle/);
  });

  it("rejects a receipt with the wrong schema", async () => {
    const { bundle, publicKeyPem } = signedBundle();
    bundle.receipts[0]!.schema = "dirgha.decision-receipt/2" as never;
    const result = await verifyEvidenceBundle(bundle, publicKeyPem, cryptoApi);
    expect(result.ok).toBe(false);
    expect(result.errors).toContainEqual({
      index: 0,
      errors: expect.arrayContaining(["unsupported receipt schema"]),
    });
  });
});

describe("canonical evidence export", () => {
  it("produces stable sorted bytes and preserves every receipt", () => {
    const { bundle } = signedBundle();
    const second = structuredClone(bundle.receipts[0]!);
    second.receiptId = "receipt-2";
    second.actionId = "action-2";
    bundle.receipts.push(second);
    const reordered = {
      receipts: bundle.receipts.map((receipt) =>
        Object.fromEntries(Object.entries(receipt).reverse()),
      ),
      limitations: bundle.limitations,
      scope: bundle.scope,
      createdAt: bundle.createdAt,
      bundleId: bundle.bundleId,
      schema: bundle.schema,
    } as unknown as EvidenceBundle;

    const exported = exportEvidenceBundle(bundle);
    expect(exported).toBe(exportEvidenceBundle(reordered));
    expect(exported.endsWith("\n")).toBe(true);
    expect(JSON.parse(exported).receipts).toHaveLength(2);
    expect(evidenceBundleFilename(bundle)).toBe("dirgha-evidence-bundle-1.json");
  });
});
