import { generateKeyPairSync, webcrypto } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CAMPAIGN_BUNDLE_SCHEMA,
  CAMPAIGN_MANIFEST_SCHEMA,
  CAMPAIGN_RECEIPT_SCHEMA,
  type CampaignEvidenceBundle,
  type CampaignManifest,
} from "../../lab-contracts/src/index.js";
import { CampaignEvidence, canonicalJson, sha256CanonicalJson, verifyCampaignBundle } from "../src/index.js";

const NOW = "2026-12-15T12:00:00.000Z";

function manifest(overrides: Partial<CampaignManifest> = {}): CampaignManifest {
  return {
    schema: CAMPAIGN_MANIFEST_SCHEMA,
    campaign_id: "campaign-1",
    protocol: { protocol_id: "protocol-1", version: "1.0.0", sha256: "a".repeat(64) },
    workcell_id: "workcell-1",
    created_at: NOW,
    agent: "test-agent",
    provenance: "simulated",
    metadata: { sample: "A" },
    ...overrides,
  };
}

function unsignedBundle(events = 2): CampaignEvidenceBundle {
  const evidence = new CampaignEvidence(manifest());
  for (let index = 0; index < events; index += 1) evidence.append("measurement", { index, nested: { b: 2, a: 1 } });
  evidence.seal({ scheme: "unsigned-dev" });
  return evidence.toBundle();
}

function hmacBundle(key: string | Uint8Array = "test-hmac-key"): CampaignEvidenceBundle {
  const evidence = new CampaignEvidence(manifest());
  evidence.append("started", { ok: true });
  evidence.attachArtifact({ sha256: "b".repeat(64), uri: "file:///offline/raw.bin", media_type: "application/octet-stream" });
  evidence.seal({ scheme: "hmac-sha256-dev", key });
  return evidence.toBundle();
}

function clone(bundle: CampaignEvidenceBundle): any {
  return JSON.parse(JSON.stringify(bundle));
}

let pem: { privateKey: string; publicKey: string; otherPublicKey: string };
let cryptoKeys: { privateKey: webcrypto.CryptoKey; publicKey: webcrypto.CryptoKey; otherPublicKey: webcrypto.CryptoKey };

beforeAll(async () => {
  const first = generateKeyPairSync("ed25519");
  const second = generateKeyPairSync("ed25519");
  pem = {
    privateKey: first.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: first.publicKey.export({ type: "spki", format: "pem" }).toString(),
    otherPublicKey: second.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
  const firstWeb = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as webcrypto.CryptoKeyPair;
  const secondWeb = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as webcrypto.CryptoKeyPair;
  cryptoKeys = {
    privateKey: firstWeb.privateKey,
    publicKey: firstWeb.publicKey,
    otherPublicKey: secondWeb.publicKey,
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => vi.useRealTimers());

describe("CampaignEvidence construction", () => {
  it("builds an unsigned bundle with the contract schemas and receipt bindings", () => {
    const bundle = unsignedBundle(1);
    expect(bundle.schema).toBe(CAMPAIGN_BUNDLE_SCHEMA);
    expect(bundle.receipt).toEqual({
      schema: CAMPAIGN_RECEIPT_SCHEMA,
      campaign_id: "campaign-1",
      manifest_sha256: sha256CanonicalJson(bundle.manifest),
      head_hash: bundle.events[0].hash,
      last_seq: 0,
      scheme: "unsigned-dev",
      signature: null,
      issued_at: NOW,
    });
    expect(verifyCampaignBundle(bundle, { allowUnsigned: true })).toEqual({ ok: true, trust: "unsigned-dev", errors: [] });
  });

  it("supports an empty campaign with a non-negative zero final index", () => {
    const bundle = unsignedBundle(0);
    expect(bundle.receipt.head_hash).toBe(bundle.receipt.manifest_sha256);
    expect(bundle.receipt.last_seq).toBe(0);
    expect(verifyCampaignBundle(bundle, { allowUnsigned: true }).ok).toBe(true);
  });

  it("chains genesis and event hashes over canonical JSON", () => {
    const bundle = unsignedBundle(2);
    const manifestHash = sha256CanonicalJson(bundle.manifest);
    expect(bundle.events[0].prev_hash).toBe(manifestHash);
    expect(bundle.events[0].hash).toBe(sha256CanonicalJson({
      seq: 0, ts: NOW, type: "measurement", payload: { index: 0, nested: { b: 2, a: 1 } }, prev_hash: manifestHash,
    }));
    expect(bundle.events[1].prev_hash).toBe(bundle.events[0].hash);
    expect(bundle.receipt.head_hash).toBe(bundle.events[1].hash);
  });

  it("produces deterministic output for identical inputs and timestamps", () => {
    expect(unsignedBundle(2)).toEqual(unsignedBundle(2));
    expect(JSON.stringify(unsignedBundle(2))).toBe(JSON.stringify(unsignedBundle(2)));
  });

  it("sorts nested keys in canonical JSON and normalizes negative zero", () => {
    expect(canonicalJson({ z: [{ b: 1, a: -0 }], a: true })).toBe('{"a":true,"z":[{"a":0,"b":1}]}');
  });

  it("rejects non-JSON payloads and invalid event types", () => {
    const evidence = new CampaignEvidence(manifest());
    expect(() => evidence.append("", {})).toThrow(/non-empty/);
    expect(() => evidence.append("bad", { value: undefined })).toThrow(/non-JSON/);
    expect(() => evidence.append("bad", { value: Number.NaN })).toThrow(/finite/);
    expect(() => evidence.append("bad", { value: 1n })).toThrow(/non-JSON/);
  });

  it("rejects invalid manifests and malformed artifact attachments", () => {
    expect(() => new CampaignEvidence({} as CampaignManifest)).toThrow(/Invalid campaign manifest/);
    const evidence = new CampaignEvidence(manifest());
    expect(() => evidence.attachArtifact({ sha256: "not-a-hash" })).toThrow(/sha256/);
    expect(() => evidence.attachArtifact({ sha256: "b".repeat(64), uri: "" })).toThrow(/uri/);
  });

  it("snapshots caller inputs and returns immutable bundles", () => {
    const input = manifest({ metadata: { nested: { value: 1 } } });
    const evidence = new CampaignEvidence(input);
    (input.metadata as { nested: { value: number } }).nested.value = 99;
    const payload = { nested: { value: 1 } };
    evidence.append("measurement", payload);
    payload.nested.value = 99;
    evidence.seal({ scheme: "unsigned-dev" });
    const bundle = evidence.toBundle();
    expect(bundle.manifest.metadata).toEqual({ nested: { value: 1 } });
    expect(bundle.events[0].payload).toEqual({ nested: { value: 1 } });
    expect(Object.isFrozen(bundle)).toBe(true);
    expect(Object.isFrozen(bundle.events)).toBe(true);
    expect(Object.isFrozen(bundle.events[0].payload)).toBe(true);
  });

  it("refuses append and artifact attachment after sealing", () => {
    const evidence = new CampaignEvidence(manifest());
    evidence.seal({ scheme: "unsigned-dev" });
    expect(() => evidence.append("late", {})).toThrow(/sealed/);
    expect(() => evidence.attachArtifact({ sha256: "c".repeat(64) })).toThrow(/sealed/);
  });

  it("refuses double sealing and export before sealing", () => {
    const evidence = new CampaignEvidence(manifest());
    expect(() => evidence.toBundle()).toThrow(/must be sealed/);
    evidence.seal({ scheme: "unsigned-dev" });
    expect(() => evidence.seal({ scheme: "unsigned-dev" })).toThrow(/already sealed/);
  });
});

describe("signature schemes", () => {
  it("seals and verifies HMAC with a string key", () => {
    const bundle = hmacBundle("test-hmac-key");
    expect(bundle.receipt.signature).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyCampaignBundle(bundle, { hmacKey: "test-hmac-key" })).toEqual({ ok: true, trust: "hmac-sha256-dev", errors: [] });
  });

  it("seals and verifies HMAC with key bytes", () => {
    const key = new Uint8Array([0, 1, 2, 255]);
    const bundle = hmacBundle(key);
    expect(verifyCampaignBundle(bundle, { hmacKey: Buffer.from(key) }).ok).toBe(true);
  });

  it("seals and verifies Ed25519 with PEM keys", () => {
    const evidence = new CampaignEvidence(manifest());
    evidence.append("measurement", { value: 1 });
    evidence.seal({ scheme: "ed25519-v1", key: pem.privateKey });
    const result = verifyCampaignBundle(evidence.toBundle(), { publicKey: pem.publicKey });
    expect(result).toEqual({ ok: true, trust: "ed25519-v1", errors: [] });
  });

  it("seals and verifies Ed25519 with Web CryptoKeys", () => {
    const evidence = new CampaignEvidence(manifest());
    evidence.seal({ scheme: "ed25519-v1", key: cryptoKeys.privateKey });
    const result = verifyCampaignBundle(evidence.toBundle(), { publicKey: cryptoKeys.publicKey });
    expect(result).toEqual({ ok: true, trust: "ed25519-v1", errors: [] });
  });

  it("fails with the wrong HMAC key", () => {
    const result = verifyCampaignBundle(hmacBundle(), { hmacKey: "wrong-key" });
    expect(result.ok).toBe(false);
    expect(result.trust).toBeNull();
    expect(result.errors.join(" ")).toMatch(/HMAC signature/);
  });

  it("fails closed when the HMAC key is missing or empty", () => {
    const bundle = hmacBundle();
    expect(verifyCampaignBundle(bundle).errors.join(" ")).toMatch(/requires a non-empty hmacKey/);
    expect(verifyCampaignBundle(bundle, { hmacKey: "" }).ok).toBe(false);
  });

  it("fails with the wrong Ed25519 public key", () => {
    const evidence = new CampaignEvidence(manifest());
    evidence.seal({ scheme: "ed25519-v1", key: pem.privateKey });
    expect(verifyCampaignBundle(evidence.toBundle(), { publicKey: pem.otherPublicKey }).errors.join(" ")).toMatch(/signature verification failed/);
  });

  it("fails closed when the Ed25519 key is missing or the wrong key role", () => {
    const evidence = new CampaignEvidence(manifest());
    evidence.seal({ scheme: "ed25519-v1", key: pem.privateKey });
    const bundle = evidence.toBundle();
    expect(verifyCampaignBundle(bundle).errors.join(" ")).toMatch(/requires a valid public/);
    expect(verifyCampaignBundle(bundle, { publicKey: pem.privateKey }).ok).toBe(false);
    expect(() => evidence.seal({ scheme: "ed25519-v1", key: pem.publicKey })).toThrow();
  });

  it("rejects missing and wrong-type signing keys without sealing", () => {
    const evidence = new CampaignEvidence(manifest());
    expect(() => evidence.seal({ scheme: "hmac-sha256-dev" })).toThrow(/non-empty key/);
    expect(() => evidence.seal({ scheme: "ed25519-v1", key: "bad pem" })).toThrow(/private/);
    expect(() => evidence.seal({ scheme: "unknown" as any })).toThrow(/Unknown/);
    evidence.append("still-open", {});
  });
});

describe("verification policy and tamper resistance", () => {
  it("rejects unsigned evidence unless explicitly accepted", () => {
    const bundle = unsignedBundle(1);
    expect(verifyCampaignBundle(bundle).ok).toBe(false);
    expect(verifyCampaignBundle(bundle, { allowUnsigned: false }).ok).toBe(false);
    expect(verifyCampaignBundle(bundle, { allowUnsigned: true }).ok).toBe(true);
  });

  it("does not let unsigned opt-in bypass signed-scheme failures", () => {
    expect(verifyCampaignBundle(hmacBundle(), { allowUnsigned: true }).ok).toBe(false);
  });

  it("detects event payload tampering", () => {
    const bundle: any = clone(unsignedBundle(1));
    bundle.events[0].payload.index = 99;
    const result = verifyCampaignBundle(bundle, { allowUnsigned: true });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toMatch(/events\[0\].hash/);
  });

  it("detects event truncation", () => {
    const bundle: any = clone(unsignedBundle(2));
    bundle.events.pop();
    const result = verifyCampaignBundle(bundle, { allowUnsigned: true });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toMatch(/head_hash|last_seq/);
  });

  it("detects sequence reordering and tampering", () => {
    const bundle: any = clone(unsignedBundle(2));
    bundle.events.reverse();
    expect(verifyCampaignBundle(bundle, { allowUnsigned: true }).ok).toBe(false);
    bundle.events.reverse();
    bundle.events[1].seq = 8;
    expect(verifyCampaignBundle(bundle, { allowUnsigned: true }).errors.join(" ")).toMatch(/seq/);
  });

  it("detects broken previous-hash links", () => {
    const bundle: any = clone(unsignedBundle(2));
    bundle.events[1].prev_hash = "0".repeat(64);
    expect(verifyCampaignBundle(bundle, { allowUnsigned: true }).errors.join(" ")).toMatch(/prev_hash/);
  });

  it("detects manifest, head and append-cursor tampering", () => {
    const manifestTamper: any = clone(unsignedBundle(1));
    manifestTamper.manifest.agent = "attacker";
    expect(verifyCampaignBundle(manifestTamper, { allowUnsigned: true }).errors.join(" ")).toMatch(/manifest_sha256/);
    const headTamper: any = clone(unsignedBundle(1));
    headTamper.receipt.head_hash = "0".repeat(64);
    expect(verifyCampaignBundle(headTamper, { allowUnsigned: true }).errors.join(" ")).toMatch(/head_hash/);
    const cursorTamper: any = clone(unsignedBundle(1));
    cursorTamper.receipt.last_seq = 1;
    expect(verifyCampaignBundle(cursorTamper, { allowUnsigned: true }).errors.join(" ")).toMatch(/last_seq/);
  });

  it("detects artifact metadata tampering and malformed artifacts", () => {
    const tampered: any = clone(hmacBundle());
    tampered.artifacts[0].sha256 = "c".repeat(64);
    expect(verifyCampaignBundle(tampered, { hmacKey: "test-hmac-key" }).errors.join(" ")).toMatch(/signature verification failed/);
    const malformed: any = clone(hmacBundle());
    malformed.artifacts[0].sha256 = "invalid";
    expect(verifyCampaignBundle(malformed, { hmacKey: "test-hmac-key" }).ok).toBe(false);
    const badUri: any = clone(hmacBundle());
    badUri.artifacts[0].uri = "";
    expect(verifyCampaignBundle(badUri, { hmacKey: "test-hmac-key" }).ok).toBe(false);
  });

  it("binds receipt campaign, scheme, issue time and artifact additions into the signature", () => {
    for (const mutate of [
      (bundle: any) => { bundle.receipt.campaign_id = "other"; },
      (bundle: any) => { bundle.receipt.scheme = "unsigned-dev"; bundle.receipt.signature = null; },
      (bundle: any) => { bundle.receipt.issued_at = "2026-12-16T12:00:00.000Z"; },
      (bundle: any) => { bundle.artifacts.push({ sha256: "c".repeat(64) }); },
    ]) {
      const bundle: any = clone(hmacBundle());
      mutate(bundle);
      expect(verifyCampaignBundle(bundle, { hmacKey: "test-hmac-key", allowUnsigned: false }).ok).toBe(false);
    }
  });

  it("rejects malformed signatures, unknown schemes and malformed bundles without throwing", () => {
    const bundle: any = clone(hmacBundle());
    bundle.receipt.signature = "xyz";
    expect(verifyCampaignBundle(bundle, { hmacKey: "test-hmac-key" }).ok).toBe(false);
    const unknown: any = clone(hmacBundle());
    unknown.receipt.scheme = "future-scheme";
    expect(verifyCampaignBundle(unknown, { hmacKey: "test-hmac-key", allowUnsigned: true }).errors.join(" ")).toMatch(/scheme/);
    for (const malformed of [null, undefined, [], {}, { schema: CAMPAIGN_BUNDLE_SCHEMA }]) {
      expect(verifyCampaignBundle(malformed, { allowUnsigned: true }).ok).toBe(false);
    }
  });

  it("rejects canonicalization hazards inside otherwise structural bundles", () => {
    const cyclic: any = clone(unsignedBundle(1));
    cyclic.events[0].payload.self = cyclic.events[0].payload;
    expect(verifyCampaignBundle(cyclic, { allowUnsigned: true }).ok).toBe(false);
    const nonJson: any = clone(unsignedBundle(1));
    nonJson.events[0].payload.value = undefined;
    expect(verifyCampaignBundle(nonJson, { allowUnsigned: true }).ok).toBe(false);
  });
});
