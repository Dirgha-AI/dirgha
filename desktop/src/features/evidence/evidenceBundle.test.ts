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

// Golden fixture: fixed, synthetic Ed25519 key and signed receipt bytes.
const goldenPublicKeyPem = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA3T4bmnvH0S7QIPJV0YOiIfkYSgJJZRGhL81Z2br1mz0=
-----END PUBLIC KEY-----`;
const goldenBundle: EvidenceBundle = {
  schema: "dirgha.evidence-bundle/1",
  bundleId: "bundle-1",
  createdAt: issuedAt,
  scope: "workspace/test",
  limitations: ["No execution outcome checked"],
  receipts: [{
    schema: "dirgha.decision-receipt/1",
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
    issuer: "key:sha256:431b9a2f45011b5a4a8efaaf4fb110ff4cd8485d5d818b0be52a758bc5278434",
    signature: {
      alg: "Ed25519",
      kid: "evidence-key",
      value: "zeWsjXsMOipqEuG56TpKV7S9HtCarUjUXi8ukoj-n63RBpls582DWn6IpqydTClyzrbbdbrd0tlcC9c_V3V2Bw",
    },
  }],
};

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

async function addSignedCheckpoint(bundle: EvidenceBundle) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const der = publicKey.export({ type: "spki", format: "der" });
  const issuer = `key:sha256:${createHash("sha256").update(der).digest("hex")}`;
  for (const receipt of bundle.receipts) {
    receipt.issuer = issuer;
    const { signature: _signature, ...payload } = receipt;
    receipt.signature = {
      alg: "Ed25519",
      kid: "evidence-key",
      value: sign(null, Buffer.from(canonicalizeEvidenceJson(payload)), privateKey).toString("base64url"),
    };
  }
  const hash = async (value: string) => createHash("sha256").update(value).digest("hex");
  const count = bundle.receipts.length;
  const checkpoint = {
    schema: "dirgha.evidence-checkpoint/1",
    count,
    headDigest: `sha256:${await hash(canonicalizeEvidenceJson(bundle.receipts[count - 1]))}`,
    chainDigest: `sha256:${await hash(bundle.receipts.map(canonicalizeEvidenceJson).join("\n"))}`,
    createdAt: issuedAt,
    issuer,
  };
  bundle.checkpoint = {
    ...checkpoint,
    signature: {
      alg: "Ed25519",
      kid: "evidence-key",
      value: sign(null, Buffer.from(canonicalizeEvidenceJson(checkpoint)), privateKey).toString("base64url"),
    },
  };
  return { publicKeyPem, privateKey, checkpoint: bundle.checkpoint as Record<string, unknown> };
}

describe("canonical evidence bundle verification", () => {
  it("verifies the golden signed bundle and round-trips its canonical bytes", async () => {
    await expect(
      verifyEvidenceBundle(parseEvidenceBundle(JSON.stringify(goldenBundle)), goldenPublicKeyPem, cryptoApi),
    ).resolves.toEqual({ ok: true, errors: [], verified: 1 });
    expect(exportEvidenceBundle(parseEvidenceBundle(exportEvidenceBundle(goldenBundle))))
      .toBe(exportEvidenceBundle(goldenBundle));
  });

  it.each([
    ["malformed JSON", "{"],
    ["missing createdAt", JSON.stringify({ schema: "dirgha.evidence-bundle/1", receipts: [] })],
    ["missing scope", JSON.stringify({ schema: "dirgha.evidence-bundle/1", receipts: [], limitations: [], createdAt: issuedAt })],
    ["missing limitations", JSON.stringify({ schema: "dirgha.evidence-bundle/1", receipts: [], scope: null, createdAt: issuedAt })],
    ["invalid createdAt", JSON.stringify({ ...goldenBundle, createdAt: "not-a-date" })],
    ["missing receipts", JSON.stringify({ ...goldenBundle, receipts: undefined })],
  ])("rejects %s at the envelope", (_name, text) => {
    expect(() => parseEvidenceBundle(text)).toThrow();
    expect(() => exportEvidenceBundle(JSON.parse(text))).toThrow();
  });

  it.each([
    ["tampered decision", (bundle: EvidenceBundle) => { bundle.receipts[0]!.decision = "DENY"; }],
    ["tampered action digest", (bundle: EvidenceBundle) => { bundle.receipts[0]!.actionDigest = `sha256:${"b".repeat(64)}`; }],
    ["missing issuer", (bundle: EvidenceBundle) => { bundle.receipts[0]!.issuer = null; }],
    ["invalid signature encoding", (bundle: EvidenceBundle) => { bundle.receipts[0]!.signature!.value = "not base64!"; }],
    ["missing signature envelope", (bundle: EvidenceBundle) => { bundle.receipts[0]!.signature = null; }],
    ["missing required field", (bundle: EvidenceBundle) => { delete (bundle.receipts[0] as Record<string, unknown>).reasonCode; }],
    ["non-object receipt", (bundle: EvidenceBundle) => { bundle.receipts[0] = null as never; }],
  ])("fails closed on %s", async (_name, tamper) => {
    const bundle = structuredClone(goldenBundle);
    tamper(bundle);
    const result = await verifyEvidenceBundle(bundle, goldenPublicKeyPem, cryptoApi);
    expect(result).toMatchObject({ ok: false, verified: 0 });
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("never reports a partially verified bundle as successful", async () => {
    const bundle = structuredClone(goldenBundle);
    bundle.receipts.push(structuredClone(bundle.receipts[0]!));
    bundle.receipts[1]!.decision = "DENY";
    const result = await verifyEvidenceBundle(bundle, goldenPublicKeyPem, cryptoApi);
    expect(result).toMatchObject({ ok: false, verified: 1 });
  });

  it("verifies a signed checkpoint covering the receipt chain", async () => {
    const bundle = structuredClone(goldenBundle);
    bundle.receipts.push(structuredClone(bundle.receipts[0]!));
    const { publicKeyPem } = await addSignedCheckpoint(bundle);
    await expect(verifyEvidenceBundle(bundle, publicKeyPem, cryptoApi))
      .resolves.toEqual({ ok: true, errors: [], verified: 2 });
  });

  it.each(["head", "chain"] as const)("fails closed on a checkpoint %s digest break", async (field) => {
    const bundle = structuredClone(goldenBundle);
    const { publicKeyPem, privateKey, checkpoint } = await addSignedCheckpoint(bundle);
    checkpoint[`${field}Digest`] = `sha256:${"0".repeat(64)}`;
    const { signature: _checkpointSignature, ...checkpointPayload } = checkpoint;
    checkpoint.signature = {
      alg: "Ed25519",
      kid: "evidence-key",
      value: sign(
        null,
        Buffer.from(canonicalizeEvidenceJson(checkpointPayload)),
        privateKey,
      ).toString("base64url"),
    } as typeof checkpoint.signature;
    const receipt = bundle.receipts[0]!;
    receipt.reasonCode = "changed-after-checkpoint";
    const { signature: _signature, ...payload } = receipt;
    receipt.signature!.value = sign(
      null,
      Buffer.from(canonicalizeEvidenceJson(payload)),
      privateKey,
    ).toString("base64url");
    const result = await verifyEvidenceBundle(bundle, publicKeyPem, cryptoApi);
    expect(result).toMatchObject({ ok: false, verified: 1 });
    expect(result.errors).toContain(`checkpoint ${field}Digest mismatch`);
  });

  it("fails closed on a truncated checkpoint chain", async () => {
    const bundle = structuredClone(goldenBundle);
    bundle.receipts.push(structuredClone(bundle.receipts[0]!));
    const { publicKeyPem } = await addSignedCheckpoint(bundle);
    bundle.receipts.pop();
    const result = await verifyEvidenceBundle(bundle, publicKeyPem, cryptoApi);
    expect(result).toMatchObject({ ok: false, verified: 1 });
    expect(result.errors).toContain("truncated: checkpoint covers 2 receipts but only 1 are present");
  });

  it("fails closed on a tampered or unsigned checkpoint", async () => {
    const bundle = structuredClone(goldenBundle);
    const { publicKeyPem, checkpoint } = await addSignedCheckpoint(bundle);
    checkpoint.count = 0;
    await expect(verifyEvidenceBundle(bundle, publicKeyPem, cryptoApi))
      .resolves.toMatchObject({ ok: false, verified: 1 });
    bundle.checkpoint = { ...checkpoint, signature: null };
    const result = await verifyEvidenceBundle(bundle, publicKeyPem, cryptoApi);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain("missing or unsupported checkpoint signature");
  });

  it("fails closed when the offline crypto provider throws", async () => {
    const brokenCrypto = {
      ...cryptoApi,
      subtle: {
        ...cryptoApi.subtle,
        importKey: async () => { throw new Error("provider unavailable"); },
      },
    };
    await expect(verifyEvidenceBundle(goldenBundle, goldenPublicKeyPem, brokenCrypto))
      .resolves.toMatchObject({ ok: false, verified: 0, errors: [expect.stringContaining("invalid verification key")] });
  });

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
