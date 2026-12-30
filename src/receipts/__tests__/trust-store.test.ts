import { describe, expect, it } from "vitest";
import { generateEd25519Keypair } from "../../safety/lokahi-crypto.js";
import { ALGORITHM_ED25519, TRUST_STORE_SCHEMA } from "../schema.js";
import {
  INVALID_CLOCK,
  INVALID_KEY_TIMESTAMP,
  KEY_NOT_YET_VALID,
  KEY_REVOKED,
  TrustStore,
  TrustStoreError,
  clockMicros,
  keyClockError,
  keyResolverFromLookup,
  normalizeKeyResolver,
  parseTimestampMicros,
  type ReceiptKeyRecord,
} from "../trust-store.js";

const publicKeyA = Buffer.alloc(32, 1).toString("base64");

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key_id: "key-a",
    algorithm: ALGORITHM_ED25519,
    public_key: publicKeyA,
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

describe("parseTimestampMicros", () => {
  it("parses UTC, fractional and offset timestamps to microseconds", () => {
    expect(parseTimestampMicros("1970-01-01T00:00:00Z")).toBe(0);
    expect(parseTimestampMicros("1970-01-01T00:00:01.123456789Z")).toBe(1_123_456);
    expect(parseTimestampMicros("1970-01-01T01:00:00+01:00")).toBe(0);
    expect(parseTimestampMicros("1969-12-31T23:00:00-01:00")).toBe(0);
    expect(parseTimestampMicros("2024-02-29T12:00:00Z")).not.toBeNull();
  });

  it("rejects malformed, out-of-range and leap-second timestamps", () => {
    for (const bad of [
      "",
      "2026-12-30",
      "2026-13-01T00:00:00Z",
      "2026-02-30T00:00:00Z",
      "2025-02-29T00:00:00Z",
      "2026-12-30T24:00:00Z",
      "2026-12-30T00:60:00Z",
      "2026-12-30T00:00:60Z",
      "2026-12-30T00:00:00+24:00",
      "2026-12-30T00:00:00+00:60",
      "2026-12-30T00:00:00",
    ]) {
      expect(parseTimestampMicros(bad)).toBeNull();
    }
  });
});

describe("clockMicros", () => {
  it("converts Dates and strings and rejects invalid clocks", () => {
    expect(clockMicros(new Date(1_000))).toBe(1_000_000);
    expect(clockMicros("1970-01-01T00:00:02Z")).toBe(2_000_000);
    expect(clockMicros("not-a-date")).toBeNull();
    expect(clockMicros(new Date(Number.NaN))).toBeNull();
    expect(INVALID_CLOCK).toBe("invalid_clock");
  });
});

describe("keyClockError", () => {
  const now = Date.parse("2026-01-01T00:00:00Z") * 1000;
  const record = (overrides: Partial<ReceiptKeyRecord>): ReceiptKeyRecord => ({
    keyId: "key-a",
    publicKey: new Uint8Array(32),
    ...overrides,
  });

  it("returns null when no validity boundary is crossed", () => {
    expect(keyClockError(record({}), now)).toBeNull();
    expect(keyClockError(record({ notBefore: "2026-01-01T00:00:00Z" }), now)).toBeNull();
    expect(keyClockError(record({ revokedAt: "2026-01-01T00:00:01Z" }), now)).toBeNull();
  });

  it("reports malformed timestamps before any clock rule", () => {
    expect(keyClockError(record({ notBefore: "bad" }), now)).toBe(INVALID_KEY_TIMESTAMP);
    expect(keyClockError(record({ revokedAt: "bad" }), now)).toBe(INVALID_KEY_TIMESTAMP);
  });

  it("treats revocation as inclusive and not_before as exclusive", () => {
    expect(keyClockError(record({ revokedAt: "2026-01-01T00:00:00Z" }), now)).toBe(KEY_REVOKED);
    expect(keyClockError(record({ notBefore: "2026-01-01T00:00:01Z" }), now)).toBe(
      KEY_NOT_YET_VALID,
    );
  });
});

describe("key resolver helpers", () => {
  it("builds a callable resolver with optional lookup methods", () => {
    const raw = new Uint8Array(32).fill(7);
    const resolver = keyResolverFromLookup(
      (keyId) => (keyId === "key-a" ? { keyId, publicKey: raw } : null),
      {
        findByPublicKey: (candidate) => (candidate[0] === 7 ? { keyId: "key-a", publicKey: raw } : null),
        list: () => [{ keyId: "key-a", publicKey: raw }],
      },
    );
    expect(resolver("key-a")?.keyId).toBe("key-a");
    expect(resolver("missing")).toBeNull();
    expect(resolver.findByPublicKey?.(raw)?.keyId).toBe("key-a");
    expect(resolver.list?.()).toHaveLength(1);
  });

  it("normalizes functions, lookup objects and null", () => {
    const raw = new Uint8Array(32).fill(9);
    expect(normalizeKeyResolver(null)).toBeNull();
    expect(normalizeKeyResolver(undefined)).toBeNull();

    const fn = (keyId: string) => (keyId === "k" ? { keyId, publicKey: raw } : null);
    expect(normalizeKeyResolver(fn)).toBe(fn);

    const normalized = normalizeKeyResolver({
      lookup: (keyId) => (keyId === "k" ? { keyId, publicKey: raw } : null),
      findByPublicKey: () => ({ keyId: "k", publicKey: raw }),
      list: () => [{ keyId: "k", publicKey: raw }],
    });
    expect(normalized?.("k")?.keyId).toBe("k");
    expect(normalized?.findByPublicKey?.(raw)?.keyId).toBe("k");
    expect(normalized?.list?.()).toHaveLength(1);
  });
});

describe("TrustStore from documents", () => {
  it("round-trips a store dictionary and exposes the resolver surface", () => {
    const store = TrustStore.fromDict({
      schema: TRUST_STORE_SCHEMA,
      keys: [entry()],
    });
    expect(store.lookup("key-a")).toMatchObject({
      keyId: "key-a",
      algorithm: ALGORITHM_ED25519,
      status: "active",
    });
    expect(store.lookup("missing")).toBeNull();
    expect(store.activeKeys()).toHaveLength(1);
    expect(store.revokedKeys()).toHaveLength(0);
    expect(store.list()[0]!.publicKey).toBeInstanceOf(Buffer);

    const resolver = store.resolver();
    expect(resolver("key-a")).not.toBeNull();
    const found = resolver.findByPublicKey?.(Buffer.from(publicKeyA, "base64"));
    expect(found?.keyId).toBe("key-a");
    expect(resolver.list?.()).toHaveLength(1);

    const roundTripped = TrustStore.fromJSON(JSON.stringify(store.toDict()));
    expect(roundTripped.toDict()).toEqual({
      schema: TRUST_STORE_SCHEMA,
      keys: [
        {
          key_id: "key-a",
          algorithm: ALGORITHM_ED25519,
          public_key: publicKeyA,
          status: "active",
        },
      ],
    });
  });

  it("rejects malformed documents with stable error codes", () => {
    expectCode(() => TrustStore.fromDict(null), "not_an_object");
    expectCode(() => TrustStore.fromDict({ schema: "x", keys: [] }), "unsupported_schema");
    expectCode(() => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [], extra: 1 }), "unknown_document_fields");
    expectCode(() => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: {} }), "keys_not_a_list");
    expectCode(() => TrustStore.fromJSON("{bad"), "invalid_json");
  });

  it("rejects malformed key entries with stable error codes", () => {
    expectCode(() => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [[]] }), "entry_not_an_object");
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ extra: true })] }),
      "unknown_key_fields",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [{ key_id: "k" }] }),
      "missing_key_field",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ key_id: " " })] }),
      "invalid_key_id",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ algorithm: "RSA" })] }),
      "unsupported_algorithm",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ status: "retired" })] }),
      "unsupported_status",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ public_key: 42 })] }),
      "public_key_not_text",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ public_key: "!!!" })] }),
      "public_key_not_base64",
    );
    expectCode(
      () =>
        TrustStore.fromDict({
          schema: TRUST_STORE_SCHEMA,
          keys: [entry({ public_key: Buffer.alloc(8).toString("base64") })],
        }),
      "public_key_wrong_length",
    );
    expectCode(
      () => TrustStore.fromDict({ schema: TRUST_STORE_SCHEMA, keys: [entry({ not_before: 123 })] }),
      "optional_field_not_string",
    );
  });

  it("rejects duplicate key ids and duplicate public key material", () => {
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
  });
});

describe("TrustStore mutation", () => {
  it("adds, fingerprints, revokes and rebuilds a store", () => {
    const pair = generateEd25519Keypair();
    const store = new TrustStore();
    const added = store.addKey("key-1", pair.publicKeyPem, "2026-01-01T00:00:00Z");
    expect(added.status).toBe("active");
    expect(added.notBefore).toBe("2026-01-01T00:00:00Z");
    expect(store.fingerprint("key-1")).toMatch(/^key:sha256:[0-9a-f]{64}$/);
    expect(store.fingerprint("missing")).toBeNull();

    const revoked = store.revoke("key-1", { at: "2026-02-01T00:00:00Z", reason: "compromised" });
    expect(revoked.status).toBe("revoked");
    expect(revoked.revokedAt).toBe("2026-02-01T00:00:00Z");
    expect(store.activeKeys()).toHaveLength(0);
    expect(store.revokedKeys()).toHaveLength(1);

    const dict = store.toDict();
    expect(dict.keys[0]).toMatchObject({
      key_id: "key-1",
      status: "revoked",
      revoked_at: "2026-02-01T00:00:00Z",
      revocation_reason: "compromised",
    });
    expect(TrustStore.fromDict(dict).lookup("key-1")?.status).toBe("revoked");
    expectCode(() => store.revoke("missing"), "unknown_key_id");
  });

  it("refuses duplicate public key material on addKey", () => {
    const pair = generateEd25519Keypair();
    const store = new TrustStore();
    store.addKey("key-1", pair.publicKeyPem);
    expectCode(() => store.addKey("key-2", pair.publicKeyPem), "duplicate_public_key");
  });
});
