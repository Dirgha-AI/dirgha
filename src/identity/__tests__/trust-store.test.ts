import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodeEd25519DidKey } from "../did-key.js";
import { deriveKeyId } from "../keys.js";
import {
  ALGORITHM_ED25519,
  TRUST_STORE_SCHEMA,
  TrustStore,
  TrustStoreError,
  type TrustedKey,
} from "../trust-store.js";

const RAW_A = Buffer.alloc(32, 0x11);
const RAW_B = Buffer.alloc(32, 0x22);
const RAW_C = Buffer.alloc(32, 0x33);
const B64_A = RAW_A.toString("base64");
const B64_B = RAW_B.toString("base64");

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-identity-trust-store-"));
  dirs.push(dir);
  return dir;
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key_id: "key-a",
    algorithm: ALGORITHM_ED25519,
    public_key: B64_A,
    status: "active",
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
    throw new Error("expected TrustStoreError");
  } catch (error) {
    expect(error).toBeInstanceOf(TrustStoreError);
    expect((error as TrustStoreError).code).toBe(code);
  }
}

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("TrustStore keys", () => {
  it("adds, looks up by id, public key and DID, and returns copies", () => {
    const store = new TrustStore();
    const added = store.addKey("key-a", RAW_A, { notBefore: "2026-01-01T00:00:00Z" });
    expect(added.keyId).toBe("key-a");
    expect(added.algorithm).toBe(ALGORITHM_ED25519);
    expect(added.publicKey.equals(RAW_A)).toBe(true);
    expect(added.notBefore).toBe("2026-01-01T00:00:00Z");
    expect(store.has("key-a")).toBe(true);
    expect(store.size).toBe(1);
    expect(store.lookup("missing")).toBeUndefined();
    expect(store.lookup("key-a")?.keyId).toBe("key-a");
    expect(store.findByPublicKey(RAW_A.toString("hex"))?.keyId).toBe("key-a");
    expect(store.findByDid(encodeEd25519DidKey(RAW_A))?.keyId).toBe("key-a");
    expect(store.findByDid(encodeEd25519DidKey(RAW_B))).toBeUndefined();

    const copy = store.lookup("key-a")!;
    copy.status = "revoked";
    expect(store.lookup("key-a")?.status).toBe("active");

    expect(store.keys()).toHaveLength(1);
    expect(store.activeKeys()).toHaveLength(1);
    expect(store.retiredKeys()).toHaveLength(0);
    expect(store.revokedKeys()).toHaveLength(0);
    expect(store.currentKey()?.keyId).toBe("key-a");
  });

  it("trims key ids and rejects empty key ids and duplicates", () => {
    const store = new TrustStore();
    expectCode(() => store.addKey("  ", RAW_A), "invalid_store");
    expect(store.addKey("  key-a  ", RAW_A).keyId).toBe("key-a");
    expectCode(() => store.addKey("key-a", RAW_B), "duplicate_key_id");
    expectCode(() => store.addKey("key-b", RAW_A), "duplicate_public_key");
    expect(() => store.addKey("key-c", Buffer.alloc(8))).toThrow(/invalid_public_key_length/);
  });
});

describe("TrustStore resolution", () => {
  it("enforces revoked, retired, validity windows and explicit time", () => {
    const store = TrustStore.fromDict({
      schema: TRUST_STORE_SCHEMA,
      keys: [
        entry({
          key_id: "active",
          public_key: B64_A,
          not_before: "2026-01-01T00:00:00Z",
          not_after: "2026-12-31T00:00:00Z",
        }),
        entry({ key_id: "revoked", public_key: B64_B, status: "revoked" }),
        entry({ key_id: "retired", public_key: Buffer.alloc(32, 0x44).toString("base64"), status: "retired" }),
      ],
    });

    expect(store.resolveForVerification("missing", { at: "2026-06-01T00:00:00Z" })).toEqual({
      ok: false,
      reason: "unknown_key",
    });
    expect(store.resolveForVerification("active", { at: "2026-06-01T00:00:00Z" }).ok).toBe(true);
    expect(store.resolveForVerification("active", { at: "not-a-date" })).toMatchObject({
      ok: false,
      reason: "invalid_time",
    });
    expect(store.resolveForVerification("active", { at: "2025-12-31T23:59:59Z" })).toMatchObject({
      ok: false,
      reason: "key_not_yet_valid",
    });
    expect(store.resolveForVerification("active", { at: "2027-01-01T00:00:00Z" })).toMatchObject({
      ok: false,
      reason: "key_expired",
    });
    expect(store.resolveForVerification("revoked", { at: "2026-06-01T00:00:00Z" })).toMatchObject({
      ok: false,
      reason: "key_revoked",
    });
    expect(store.resolveForVerification("retired", { at: "2026-06-01T00:00:00Z" })).toMatchObject({
      ok: false,
      reason: "key_retired",
    });
    expect(
      store.resolveForVerification("retired", { at: "2026-06-01T00:00:00Z", allowRetired: true }).ok,
    ).toBe(true);
  });

  it("rotates an active key, closes its window and records the chain", () => {
    const store = new TrustStore();
    store.addKey("key-a", RAW_A, { notBefore: "2026-01-01T00:00:00Z" });
    const rotated = store.rotate("key-a", RAW_B, {
      at: "2026-06-01T00:00:00Z",
      reason: "scheduled",
    });
    expect(rotated.previous.status).toBe("retired");
    expect(rotated.previous.retiredAt).toBe("2026-06-01T00:00:00Z");
    expect(rotated.previous.notAfter).toBe("2026-06-01T00:00:00Z");
    expect(rotated.previous.rotatedTo).toBe(deriveKeyId(RAW_B));
    expect(rotated.next.status).toBe("active");
    expect(rotated.next.rotatedFrom).toBe("key-a");
    expect(rotated.next.notBefore).toBe("2026-06-01T00:00:00Z");
    expect(rotated.record).toMatchObject({
      fromKeyId: "key-a",
      toKeyId: rotated.next.keyId,
      at: "2026-06-01T00:00:00Z",
      reason: "scheduled",
    });
    expect(store.rotations()).toEqual([rotated.record]);
    expect(store.currentKey()?.keyId).toBe(rotated.next.keyId);
    expect(store.activeKeys().map((key) => key.keyId)).toEqual([rotated.next.keyId]);
    expect(store.retiredKeys().map((key) => key.keyId)).toEqual(["key-a"]);

    expectCode(() => store.rotate("missing", RAW_C), "unknown_key");
    expectCode(() => store.rotate("key-a", RAW_C), "key_not_active");
    expectCode(() => store.rotate(rotated.next.keyId, RAW_A), "duplicate_public_key");
    expectCode(
      () => store.rotate(rotated.next.keyId, RAW_C, { at: "2026-01-01T00:00:00Z", notAfter: "2025-01-01T00:00:00Z" }),
      "invalid_timestamp",
    );
  });

  it("revokes a key once and records the revocation", () => {
    const store = new TrustStore();
    store.addKey("key-a", RAW_A);
    const revoked = store.revoke("key-a", { at: "2026-03-01T00:00:00Z", reason: "lost" });
    expect(revoked.key.status).toBe("revoked");
    expect(revoked.key.revokedAt).toBe("2026-03-01T00:00:00Z");
    expect(revoked.key.revocationReason).toBe("lost");
    expect(revoked.record).toEqual({
      keyId: "key-a",
      at: "2026-03-01T00:00:00Z",
      reason: "lost",
    });
    expect(store.revocations()).toEqual([revoked.record]);
    expect(store.revokedKeys()).toHaveLength(1);
    expectCode(() => store.revoke("key-a"), "key_already_revoked");
    expectCode(() => store.revoke("missing"), "unknown_key");
  });
});

describe("TrustStore serialization", () => {
  it("round-trips keys, rotations and revocations through dict and JSON", () => {
    const store = new TrustStore();
    store.addKey("key-a", RAW_A, { notBefore: "2026-01-01T00:00:00Z" });
    store.rotate("key-a", RAW_B, { at: "2026-06-01T00:00:00Z", reason: "roll" });
    const nextId = deriveKeyId(RAW_B);
    store.revoke(nextId, { at: "2026-07-01T00:00:00Z" });

    const dict = store.toDict();
    expect(dict.schema).toBe(TRUST_STORE_SCHEMA);
    const reloaded = TrustStore.fromDict(dict);
    expect(reloaded.toDict()).toEqual(dict);
    expect(reloaded.rotations()).toHaveLength(1);
    expect(reloaded.revocations()).toHaveLength(1);
    expect(TrustStore.fromDict(JSON.parse(store.toJson())).toDict()).toEqual(dict);
  });

  it("saves atomically with 0600 and loads back", async () => {
    const dir = await tempDir();
    const path = join(dir, "nested", "trust-store.json");
    const store = new TrustStore();
    store.addKey("key-a", RAW_A);
    await store.save(path);
    const fileStat = await stat(path);
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect((await readFile(path, "utf8")).includes("dirgha.trust-store/v1")).toBe(true);
    const loaded = await TrustStore.load(path);
    expect(loaded.lookup("key-a")?.publicKeyBase64).toBe(B64_A);

    await expect(TrustStore.load(join(dir, "missing.json"))).rejects.toMatchObject({
      code: "store_not_found",
    });
    const broken = join(dir, "broken.json");
    await writeFile(broken, "{not json", "utf8");
    await expect(TrustStore.load(broken)).rejects.toMatchObject({ code: "invalid_store" });
  });

  it("exports only v1-compatible keys and fails closed on extended state", () => {
    const simple = new TrustStore();
    simple.addKey("key-a", RAW_A);
    expect(simple.toScienceCompatibleDict()).toEqual({
      schema: TRUST_STORE_SCHEMA,
      keys: [
        {
          key_id: "key-a",
          algorithm: ALGORITHM_ED25519,
          public_key: B64_A,
          status: "active",
        },
      ],
    });

    const rotated = new TrustStore();
    rotated.addKey("key-a", RAW_A);
    rotated.rotate("key-a", RAW_B, { at: "2026-06-01T00:00:00Z" });
    expectCode(() => rotated.toScienceCompatibleDict(), "incompatible_with_v1");
    expectCode(
      () => rotated.toScienceCompatibleDict({ allowDroppingAuditRecords: true }),
      "incompatible_with_v1",
    );

    const revoked = new TrustStore();
    revoked.addKey("key-a", RAW_A);
    revoked.revoke("key-a", { at: "2026-06-01T00:00:00Z" });
    expectCode(() => revoked.toScienceCompatibleDict(), "incompatible_with_v1");
    expect(revoked.toScienceCompatibleDict({ allowDroppingAuditRecords: true }).keys).toHaveLength(1);
  });

  it("rejects malformed stores, fields and references with stable codes", () => {
    expectCode(() => TrustStore.fromDict(null), "invalid_store");
    expectCode(() => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [], extra: 1 }), "unknown_field");
    expectCode(() => TrustStore.fromDict({ schema: "x", keys: [] }), "unsupported_schema");
    expectCode(() => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: {} }), "invalid_store");
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ extra: true })] }),
      "unknown_field",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [{ key_id: "k" }] }),
      "invalid_store",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ algorithm: "RSA" })] }),
      "unsupported_algorithm",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ status: "gone" })] }),
      "unsupported_status",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ public_key: "bad" })] }),
      "invalid_public_key",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ not_before: "not-a-date" })] }),
      "invalid_timestamp",
    );
    expectCode(
      () =>
        TrustStore.fromDict({
          schema: TRUST_STORE_SCHEMA,
          keys: [entry(), entry()],
        }),
      "duplicate_key_id",
    );
    expectCode(
      () =>
        TrustStore.fromDict({
          schema: TRUST_STORE_SCHEMA,
          keys: [entry(), entry({ key_id: "key-b" })],
        }),
      "duplicate_public_key",
    );
    expectCode(
      () =>
        TrustStore.fromDict({
          schema: TRUST_STORE_SCHEMA,
          keys: [entry()],
          rotations: [{ from_key_id: "key-a", to_key_id: "missing", at: "2026-01-01T00:00:00Z" }],
        }),
      "invalid_store",
    );
    expectCode(
      () =>
        TrustStore.fromDict({
          schema: TRUST_STORE_SCHEMA,
          keys: [entry()],
          revocations: [{ key_id: "missing", at: "2026-01-01T00:00:00Z" }],
        }),
      "invalid_store",
    );
    expectCode(
      () =>
        TrustStore.fromDict({
          schema: TRUST_STORE_SCHEMA,
          keys: [entry({ rotated_to: "missing" })],
        }),
      "invalid_store",
    );
    expectCode(
      () =>
        TrustStore.fromDict({
          schema: TRUST_STORE_SCHEMA,
          keys: [entry()],
          rotations: [{ from_key_id: "key-a", to_key_id: "key-a", at: "2026-01-01T00:00:00Z", extra: 1 }],
        }),
      "unknown_field",
    );
  });

  it("copies trusted keys without leaking mutability", () => {
    const store = new TrustStore();
    const added = store.addKey("key-a", RAW_A) as TrustedKey;
    added.publicKey[0] = 0xff;
    expect(store.lookup("key-a")!.publicKey[0]).toBe(0x11);
  });
});
