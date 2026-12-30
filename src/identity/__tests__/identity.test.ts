import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ATTESTATION_SCHEMA,
  DidKeyError,
  IdentityKeyError,
  TrustStore,
  TrustStoreError,
  buildIdentityKeyRecord,
  createAttestationHook,
  IDENTITY_PQC_FLAG,
  decodeDidKey,
  decodeEd25519DidKey,
  defaultAttestationHook,
  deriveKeyId,
  encodeEd25519DidKey,
  encodeMlDsaDidKey,
  exportIdentityKey,
  generateIdentityKeypair,
  hostKeyAdapter,
  importIdentityKey,
  keyFingerprint,
  resolveDidKeyDocument,
  scienceTrustStoreAdapter,
  signEd25519,
  signIdentityDocument,
  verifyEd25519,
  verifyIdentityDocument,
  type HardwareAttestationEvidence,
  type HardwareAttestationProvider,
  type IdentityDocument,
} from "../index.js";

const vectors = JSON.parse(
  await readFile(new URL("../vectors/identity-v1.json", import.meta.url), "utf8"),
) as {
  didKey: Array<{
    name: string;
    did: string;
    publicKeyMultibase: string;
    publicKeyHex: string;
    publicKeyBase64?: string;
    seedHex?: string;
    keyId?: string;
    fingerprint?: string;
    multicodec: string;
  }>;
  didKeyReject: Array<{ name: string; did: string; error: string }>;
  trustStore: { schema: string; keys: Array<Record<string, unknown>> };
  identityDocument: IdentityDocument;
};

const FIXED_SEED = "11".repeat(32);

describe("did:key Ed25519 W3C vectors", () => {
  it("decodes and re-encodes the W3C Ed25519 vectors", () => {
    for (const vector of vectors.didKey) {
      const decoded = decodeEd25519DidKey(vector.did);
      expect(decoded.publicKeyHex, vector.name).toBe(vector.publicKeyHex);
      expect(decoded.publicKeyMultibase, vector.name).toBe(vector.publicKeyMultibase);
      expect(decoded.publicKeyBase64, vector.name).toBe(
        vector.publicKeyBase64 ?? Buffer.from(vector.publicKeyHex, "hex").toString("base64"),
      );
      expect(encodeEd25519DidKey(decoded.publicKey), vector.name).toBe(vector.did);
      expect(encodeEd25519DidKey(vector.publicKeyHex), vector.name).toBe(vector.did);
    }
  });

  it("derives the fixed seed vector key id and fingerprint", () => {
    const vector = vectors.didKey.find((entry) => entry.seedHex === FIXED_SEED)!;
    const pair = generateIdentityKeypair({ seed: FIXED_SEED, createdAt: "2026-12-19T00:00:00.000Z" });
    expect(pair.publicKeyHex).toBe(vector.publicKeyHex);
    expect(pair.publicKeyBase64).toBe(vector.publicKeyBase64);
    expect(pair.did).toBe(vector.did);
    expect(pair.keyId).toBe(vector.keyId);
    expect(deriveKeyId(pair.publicKey)).toBe(vector.keyId);
    expect(keyFingerprint(pair.publicKey)).toBe(vector.fingerprint);
  });

  it("expands a did:key to the DID Document verification method", () => {
    const did = vectors.didKey[0]!.did;
    const document = resolveDidKeyDocument(did);
    expect(document.id).toBe(did);
    expect(document["@context"]).toEqual(["https://www.w3.org/ns/did/v1"]);
    const vm = (document.verificationMethod as Array<Record<string, unknown>>)[0]!;
    expect(vm.type).toBe("Multikey");
    expect(vm.controller).toBe(did);
    expect(vm.publicKeyMultibase).toBe(vectors.didKey[0]!.publicKeyMultibase);
    expect(vm.id).toBe(`${did}#${vectors.didKey[0]!.publicKeyMultibase}`);
  });

  it("rejects unsupported multicodecs and malformed DID encodings", () => {
    for (const vector of vectors.didKeyReject) {
      try {
        decodeEd25519DidKey(vector.did);
        throw new Error("expected rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(DidKeyError);
        expect((error as DidKeyError).code).toBe(vector.error);
      }
    }
    expect(() => decodeEd25519DidKey("did:web:example.com")).toThrow(DidKeyError);
    expect(() => decodeEd25519DidKey("did:key:z")).toThrow(DidKeyError);
    expect(() => encodeEd25519DidKey("00".repeat(31))).toThrow(DidKeyError);
    // Base64url ('u') is not the Ed25519 multibase header per the spec table.
    const raw = Buffer.from(vectors.didKey[0]!.publicKeyHex, "hex");
    const uDid = `did:key:u${Buffer.concat([Buffer.from([0xed, 0x01]), raw]).toString("base64url")}`;
    expect(() => decodeEd25519DidKey(uDid)).toThrow(/invalid_multibase/);
  });
});

describe("ML-DSA did:key multicodecs behind the PQC flag", () => {
  const mlDsa44Key = Buffer.alloc(1312, 0x11);
  const mlDsa65Key = Buffer.alloc(1952, 0x22);

  it("encodes and decodes ML-DSA-44/65 DIDs only when the PQC flag is on", () => {
    for (const [alg, key] of [
      ["ML-DSA-44", mlDsa44Key],
      ["ML-DSA-65", mlDsa65Key],
    ] as const) {
      expect(() => encodeMlDsaDidKey(key, alg)).toThrow(DidKeyError);
      const did = encodeMlDsaDidKey(key, alg, { allowPqc: true });
      expect(did.startsWith("did:key:z")).toBe(true);
      expect(() => decodeDidKey(did)).toThrow(/pqc_disabled/);
      const decoded = decodeDidKey(did, { allowPqc: true });
      expect(decoded.algorithm).toBe(alg);
      expect(decoded.publicKeyHex).toBe(key.toString("hex"));
      // The Ed25519-only decoder keeps failing closed on an ML-DSA multicodec.
      expect(() => decodeEd25519DidKey(did)).toThrow(/unsupported_multicodec/);
      // The DID document resolves when the flag is on.
      const doc = resolveDidKeyDocument(did, { allowPqc: true }) as {
        verificationMethod: Array<{ publicKeyMultibase: string }>;
      };
      expect(doc.verificationMethod[0]!.publicKeyMultibase).toBe(decoded.publicKeyMultibase);
    }
  });

  it("honours DIRGHA_IDENTITY_PQC=1 and still fails closed on unknown multicodecs", () => {
    const did = encodeMlDsaDidKey(mlDsa44Key, "ML-DSA-44", { allowPqc: true });
    const previous = process.env[IDENTITY_PQC_FLAG];
    try {
      process.env[IDENTITY_PQC_FLAG] = "1";
      expect(decodeDidKey(did).algorithm).toBe("ML-DSA-44");
      expect(() => encodeMlDsaDidKey("00".repeat(10), "ML-DSA-44")).toThrow(/invalid_public_key_length/);
    } finally {
      if (previous === undefined) delete process.env[IDENTITY_PQC_FLAG];
      else process.env[IDENTITY_PQC_FLAG] = previous;
    }
    // An unknown multicodec (0x1213 = ml-dsa-87, not in this codec) stays unsupported even with the flag.
    const unknown = "did:key:z4Kvjbh4zgLrs6CPVShoE5LBaB7WFdh67HtABoWiGUGiMqkt";
    try {
      decodeDidKey(unknown, { allowPqc: true });
      throw new Error("expected unsupported_multicodec");
    } catch (error) {
      expect(error).toBeInstanceOf(DidKeyError);
      expect((error as DidKeyError).code).toBe("unsupported_multicodec");
    }
    expect(() => decodeEd25519DidKey(vectors.didKey[0]!.did)).not.toThrow();
  });
});

describe("Ed25519 key generation, import/export and signing", () => {
  it("signs and verifies, rejecting tampered messages and signatures", () => {
    const pair = generateIdentityKeypair({ seed: FIXED_SEED });
    const message = '{"b":1,"a":2}';
    const signature = signEd25519(message, pair.privateKey);
    expect(signature.length).toBe(64);
    expect(verifyEd25519(message, signature, pair.publicKey)).toBe(true);
    expect(verifyEd25519(message, `ed25519:${signature.toString("base64")}`, pair.did)).toBe(true);
    expect(verifyEd25519(`${message} `, signature, pair.publicKey)).toBe(false);
    const tampered = Buffer.from(signature);
    tampered[0] ^= 0x01;
    expect(verifyEd25519(message, tampered, pair.publicKey)).toBe(false);
    const other = generateIdentityKeypair();
    expect(verifyEd25519(message, signature, other.publicKey)).toBe(false);
    expect(verifyEd25519(message, "not-a-signature", pair.publicKey)).toBe(false);
  });

  it("round-trips export/import with and without private key material", () => {
    const pair = generateIdentityKeypair({ seed: FIXED_SEED });
    const publicOnly = exportIdentityKey(pair);
    expect(publicOnly.private_key).toBeUndefined();
    expect(publicOnly.did).toBe(pair.did);
    const reimportedPublic = importIdentityKey(publicOnly);
    expect(reimportedPublic.privateKey).toBeUndefined();
    expect(reimportedPublic.did).toBe(pair.did);
    expect(reimportedPublic.publicKey.equals(pair.publicKey)).toBe(true);

    const withPrivate = exportIdentityKey(pair, { includePrivate: true });
    expect(withPrivate.private_key).toBe(pair.privateKey.toString("base64"));
    const reimported = importIdentityKey(withPrivate);
    expect(reimported.privateKey?.equals(pair.privateKey)).toBe(true);
    expect(reimported.did).toBe(pair.did);
  });

  it("fails closed on mismatched did/key material or unknown fields", () => {
    const pair = generateIdentityKeypair({ seed: FIXED_SEED });
    const bundle = exportIdentityKey(pair, { includePrivate: true });
    expect(() => importIdentityKey({ ...bundle, did: "did:key:z6Mkf5rGMoatrSj1f4CyvuHBeXJELe9RPdzo2PKGNCKVtZxP" })).toThrow(IdentityKeyError);
    const other = generateIdentityKeypair();
    expect(() => importIdentityKey({ ...bundle, public_key: other.publicKeyBase64 })).toThrow(/key_mismatch/);
    expect(() => importIdentityKey({ ...bundle, extra: 1 } as never)).toThrow(/unknown_field/);
    expect(() => buildIdentityKeyRecord(pair.publicKey, { privateKey: other.privateKey })).toThrow(/key_mismatch/);
  });
});

describe("trust store: shared v1 shape, status, validity, rotation and revocation", () => {
  it("round-trips the shared Science trust-store v1 vector exactly", () => {
    const store = TrustStore.fromDict(vectors.trustStore);
    expect(store.toDict()).toEqual(vectors.trustStore);
    expect(store.toScienceCompatibleDict()).toEqual(vectors.trustStore);
    expect(store.lookup("revoked-2026-01")?.status).toBe("revoked");
    expect(store.resolveForVerification("revoked-2026-01")).toMatchObject({
      ok: false,
      reason: "key_revoked",
    });
    expect(store.resolveForVerification("canonical-2026-01")).toMatchObject({ ok: true });
    const parsed = scienceTrustStoreAdapter.parse(vectors.trustStore);
    expect(parsed.toDict()).toEqual(vectors.trustStore);
    expect(JSON.parse(scienceTrustStoreAdapter.serialize(parsed))).toEqual(vectors.trustStore);
  });

  it("fails closed on malformed or tampered trust-store JSON", () => {
    const badStatus = structuredClone(vectors.trustStore);
    (badStatus.keys[0] as Record<string, unknown>).status = "suspended";
    expect(() => TrustStore.fromDict(badStatus)).toThrow(/unsupported_status/);
    const unknown = structuredClone(vectors.trustStore);
    (unknown.keys[0] as Record<string, unknown>).surprise = true;
    expect(() => TrustStore.fromDict(unknown)).toThrow(/unknown_field/);
    const shortKey = structuredClone(vectors.trustStore);
    (shortKey.keys[0] as Record<string, unknown>).public_key = Buffer.alloc(31).toString("base64");
    expect(() => TrustStore.fromDict(shortKey)).toThrow(/invalid_public_key/);
    const duplicate = structuredClone(vectors.trustStore);
    duplicate.keys.push({ ...duplicate.keys[0]!, key_id: "duplicate-id" });
    expect(() => TrustStore.fromDict(duplicate)).toThrow(/duplicate_public_key/);
  });

  it("rotates keys with a recorded chain and closes the old validity window", () => {
    const store = new TrustStore();
    const a = generateIdentityKeypair({ seed: "22".repeat(32), keyId: "k-a" });
    const b = generateIdentityKeypair({ seed: "33".repeat(32), keyId: "k-b" });
    const c = generateIdentityKeypair({ seed: "44".repeat(32), keyId: "k-c" });
    store.addKey(a.keyId, a.publicKey, { notBefore: "2026-01-01T00:00:00Z" });
    const first = store.rotate("k-a", b.publicKey, {
      newKeyId: "k-b",
      at: "2026-02-01T00:00:00Z",
      reason: "scheduled",
    });
    expect(first.previous.status).toBe("retired");
    expect(first.previous.rotatedTo).toBe("k-b");
    expect(first.previous.notAfter).toBe("2026-02-01T00:00:00Z");
    expect(first.next.status).toBe("active");
    expect(first.next.rotatedFrom).toBe("k-a");
    expect(store.rotations()).toHaveLength(1);

    const second = store.rotate("k-b", c.publicKey, {
      newKeyId: "k-c",
      at: "2026-03-01T00:00:00Z",
    });
    expect(second.previous.rotatedTo).toBe("k-c");
    expect(store.rotations().map((r) => `${r.fromKeyId}->${r.toKeyId}`)).toEqual([
      "k-a->k-b",
      "k-b->k-c",
    ]);
    expect(store.currentKey()?.keyId).toBe("k-c");

    // Retired fails closed by default; historical verification is opt-in and
    // still bounded by the closed validity window.
    expect(store.resolveForVerification("k-a", { at: "2026-01-15T00:00:00Z" })).toMatchObject({
      ok: false,
      reason: "key_retired",
    });
    expect(
      store.resolveForVerification("k-a", {
        at: "2026-01-15T00:00:00Z",
        allowRetired: true,
      }),
    ).toMatchObject({ ok: true });
    expect(
      store.resolveForVerification("k-a", {
        at: "2026-02-02T00:00:00Z",
        allowRetired: true,
      }),
    ).toMatchObject({ ok: false, reason: "key_expired" });
    expect(store.resolveForVerification("k-c", { at: "2025-12-31T00:00:00Z" })).toMatchObject({
      ok: false,
      reason: "key_not_yet_valid",
    });
    expect(() => store.rotate("k-a", generateIdentityKeypair().publicKey)).toThrow(/key_not_active/);
  });

  it("records revocations, keeps revoked keys listed, and rejects repeat revocation", () => {
    const store = new TrustStore();
    const key = generateIdentityKeypair({ seed: "55".repeat(32), keyId: "k-r" });
    store.addKey("k-r", key.publicKey, { notBefore: "2026-01-01T00:00:00Z" });
    const revoked = store.revoke("k-r", {
      at: "2026-01-10T00:00:00Z",
      reason: "compromised",
    });
    expect(revoked.key.status).toBe("revoked");
    expect(revoked.key.revokedAt).toBe("2026-01-10T00:00:00Z");
    expect(revoked.key.revocationReason).toBe("compromised");
    expect(store.revocations()).toEqual([
      { keyId: "k-r", at: "2026-01-10T00:00:00Z", reason: "compromised" },
    ]);
    expect(store.lookup("k-r")?.status).toBe("revoked");
    expect(store.resolveForVerification("k-r")).toMatchObject({ ok: false, reason: "key_revoked" });
    expect(() => store.revoke("k-r")).toThrow(/key_already_revoked/);
    expect(() => store.revoke("missing")).toThrow(/unknown_key/);
  });

  it("saves/loads extended stores and exports the strict v1 subset fail-closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-identity-store-"));
    try {
      const store = new TrustStore();
      const a = generateIdentityKeypair({ seed: "66".repeat(32), keyId: "k-a" });
      const b = generateIdentityKeypair({ seed: "77".repeat(32), keyId: "k-b" });
      store.addKey(a.keyId, a.publicKey, { notBefore: "2026-01-01T00:00:00Z" });
      store.rotate(a.keyId, b.publicKey, {
        newKeyId: b.keyId,
        at: "2026-01-02T00:00:00Z",
        reason: "rotation",
      });
      const path = join(dir, "trust-store.json");
      await store.save(path);
      const loaded = await TrustStore.load(path);
      expect(loaded.toDict()).toEqual(store.toDict());
      expect(loaded.rotations()).toHaveLength(1);
      expect(() => loaded.toScienceCompatibleDict()).toThrow(TrustStoreError);
      expect(() => loaded.toScienceCompatibleDict()).toThrow(/incompatible_with_v1/);
      // Retired state is still not representable in v1 even if records drop.
      expect(() =>
        loaded.toScienceCompatibleDict({ allowDroppingAuditRecords: true }),
      ).toThrow(/incompatible_with_v1/);

      const revokedStore = new TrustStore();
      revokedStore.addKey("k-r", generateIdentityKeypair({ seed: "88".repeat(32) }).publicKey);
      revokedStore.revoke("k-r", { at: "2026-01-03T00:00:00Z", reason: "compromised" });
      expect(() => revokedStore.toScienceCompatibleDict()).toThrow(/incompatible_with_v1/);
      const compatible = revokedStore.toScienceCompatibleDict({
        allowDroppingAuditRecords: true,
      });
      expect(TrustStore.fromDict(compatible).lookup("k-r")?.status).toBe("revoked");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("canonical signed identity document", () => {
  it("reproduces the frozen vector and verifies offline", () => {
    const pair = generateIdentityKeypair({ seed: FIXED_SEED, createdAt: "2026-12-19T00:00:00.000Z" });
    const document = signIdentityDocument(
      {
        createdAt: "2026-12-19T00:00:00.000Z",
        claims: { module: "dirgha", purpose: "identity-conformance" },
      },
      pair,
    );
    expect(document).toEqual(vectors.identityDocument);
    const self = verifyIdentityDocument(document);
    expect(self.ok).toBe(true);
    expect(self.trust).toBe("self-certifying");
    expect(self.did).toBe(pair.did);
    expect(self.keyId).toBe(pair.keyId);
    expect(self.fingerprint).toBe(pair.fingerprint);

    const store = new TrustStore();
    store.addKey(pair.keyId, pair.publicKey, { notBefore: "2026-12-01T00:00:00Z" });
    const trusted = verifyIdentityDocument(document, {
      trustStore: store,
      at: "2026-12-19T00:00:00Z",
    });
    expect(trusted.ok).toBe(true);
    expect(trusted.trust).toBe("trusted");
  });

  it("rejects tampering, wrong keys, revoked keys and malformed documents", () => {
    const pair = generateIdentityKeypair({ seed: FIXED_SEED });
    const document = signIdentityDocument({ createdAt: "2026-12-19T00:00:00Z" }, pair);

    const tamperedClaims = { ...document, claims: { role: "admin" } };
    const tampered = verifyIdentityDocument(tamperedClaims);
    expect(tampered.ok).toBe(false);
    expect(tampered.errors).toContain("signature_invalid");

    const tamperedKey = { ...document, public_key: generateIdentityKeypair().publicKeyBase64 };
    const wrongKey = verifyIdentityDocument(tamperedKey);
    expect(wrongKey.ok).toBe(false);
    expect(wrongKey.errors).toEqual(expect.arrayContaining(["did_key_mismatch", "signature_invalid"]));

    const store = new TrustStore();
    store.addKey(pair.keyId, pair.publicKey);
    store.revoke(pair.keyId, { at: "2026-12-19T01:00:00Z", reason: "compromised" });
    const revoked = verifyIdentityDocument(document, {
      trustStore: store,
      at: "2026-12-19T02:00:00Z",
    });
    expect(revoked.ok).toBe(false);
    expect(revoked.errors).toContain("trust_store_key_revoked");

    const retiredStore = new TrustStore();
    retiredStore.addKey("old", pair.publicKey, { notBefore: "2026-01-01T00:00:00Z" });
    const oldDoc = signIdentityDocument(
      { createdAt: "2026-01-01T00:00:00Z" },
      { ...pair, keyId: "old" },
    );
    const successor = generateIdentityKeypair();
    retiredStore.rotate("old", successor.publicKey, {
      newKeyId: "new",
      at: "2026-02-01T00:00:00Z",
    });
    const retiredDefault = verifyIdentityDocument(oldDoc, {
      trustStore: retiredStore,
      at: "2026-01-15T00:00:00Z",
    });
    expect(retiredDefault.ok).toBe(false);
    expect(retiredDefault.errors).toContain("trust_store_key_retired");
    const retiredHistorical = verifyIdentityDocument(oldDoc, {
      trustStore: retiredStore,
      at: "2026-01-15T00:00:00Z",
      allowRetired: true,
    });
    expect(retiredHistorical.ok).toBe(true);
    expect(retiredHistorical.trust).toBe("trusted");

    expect(verifyIdentityDocument({ ...document, extra: true }).errors).toContain("unknown_field:extra");
    expect(verifyIdentityDocument("not-an-object").errors).toContain("document_not_object");
  });
});

describe("hardware attestation hook", () => {
  it("reports an honest unavailable state when no provider is configured", async () => {
    const pair = generateIdentityKeypair({ seed: FIXED_SEED });
    const outcome = await defaultAttestationHook.attest(pair.publicKey, { keyId: pair.keyId });
    expect(outcome).toMatchObject({
      available: false,
      provider: null,
      reason: "no_provider",
    });
    const unavailableProvider: HardwareAttestationProvider = {
      id: "tpm-unavailable",
      availability: () => ({ available: false, reason: "no_tpm", detail: "no TPM device" }),
      attest: () => {
        throw new Error("must not be called");
      },
    };
    const hook = createAttestationHook([unavailableProvider]);
    expect(await hook.attest(pair.publicKey)).toMatchObject({
      available: false,
      provider: "tpm-unavailable",
      reason: "provider_unavailable",
      detail: "no TPM device",
    });
  });

  it("returns bound evidence from an available provider and rejects bad evidence", async () => {
    const pair = generateIdentityKeypair({ seed: FIXED_SEED });
    const provider: HardwareAttestationProvider = {
      id: "test-secure-element",
      availability: () => ({ available: true }),
      attest: (request) => ({
        schema: ATTESTATION_SCHEMA,
        provider: "test-secure-element",
        key_id: request.keyId,
        public_key: request.publicKey.toString("base64"),
        public_key_fingerprint: keyFingerprint(request.publicKey),
        challenge: request.challenge,
        statement: "test attestation",
        issued_at: "2026-12-19T00:00:00Z",
      }),
    };
    const hook = createAttestationHook([provider]);
    const outcome = await hook.attest(pair.publicKey, {
      keyId: pair.keyId,
      challenge: "challenge-1",
    });
    expect(outcome.available).toBe(true);
    if (outcome.available) {
      expect(outcome.provider).toBe("test-secure-element");
      expect(outcome.evidence.challenge).toBe("challenge-1");
      expect(outcome.evidence.public_key_fingerprint).toBe(pair.fingerprint);
    }

    const lyingProvider: HardwareAttestationProvider = {
      id: "test-liar",
      availability: () => ({ available: true }),
      attest: (request) =>
        ({
          schema: ATTESTATION_SCHEMA,
          provider: "test-liar",
          public_key: request.publicKey.toString("base64"),
          public_key_fingerprint: keyFingerprint(request.publicKey),
          challenge: "wrong-challenge",
          statement: "forged",
          issued_at: "2026-12-19T00:00:00Z",
        }) as HardwareAttestationEvidence,
    };
    const bad = await createAttestationHook([lyingProvider]).attest(pair.publicKey, {
      challenge: "expected",
    });
    expect(bad).toMatchObject({
      available: false,
      provider: "test-liar",
      reason: "invalid_evidence",
    });

    // A signed document may embed valid attestation evidence; shape/binding is
    // checked, and the provider is reported without claiming hardware trust.
    const document = signIdentityDocument(
      { createdAt: "2026-12-19T00:00:00Z", attestation: outcome.available ? outcome.evidence : null },
      pair,
    );
    const verified = verifyIdentityDocument(document);
    expect(verified.ok).toBe(true);
    expect(verified.attestation).toEqual({ present: true, provider: "test-secure-element" });
  });
});

describe("module adapters", () => {
  it("round-trips existing Dirgha host hex keys without format drift", () => {
    const pair = generateIdentityKeypair({ seed: "99".repeat(32) });
    const native = hostKeyAdapter.toIdentity({
      privateKeyHex: pair.privateKey.toString("hex"),
      publicKeyHex: pair.publicKeyHex,
    });
    expect(native.did).toBe(pair.did);
    expect(native.publicKey).toBe(pair.publicKeyBase64);
    const back = hostKeyAdapter.fromIdentity(native);
    expect(back.publicKeyHex).toBe(pair.publicKeyHex);
    expect(back.privateKeyHex).toBe(pair.privateKey.toString("hex"));
    expect(() =>
      hostKeyAdapter.toIdentity({
        privateKeyHex: "99".repeat(32),
        publicKeyHex: "00".repeat(32),
      }),
    ).toThrow(/does not match/);
  });

  it("uses the shared Science trust-store shape", () => {
    const parsed = scienceTrustStoreAdapter.parse(vectors.trustStore);
    expect(parsed.size).toBe(5);
    expect(parsed.revokedKeys().map((k) => k.keyId)).toEqual(["revoked-2026-01"]);
  });
});
