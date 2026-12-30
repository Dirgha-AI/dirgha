/**
 * Direct tests for the shared verification helpers: check collection,
 * verification-clock resolution, timestamp parsing and the Ed25519 envelope
 * sign/verify pair. Keys are generated in-process; nothing touches the network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CheckCollector,
  decodeBase64UrlSignature,
  resolveVerificationNow,
  signEd25519Payload,
  timestampMs,
  verifyEd25519Payload,
} from "../verify-common.js";

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    privateKey,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

describe("CheckCollector", () => {
  it("records pass, fail and warn with the right result and category", () => {
    const collector = new CheckCollector();
    collector.pass("integrity-ok", "digest matches");
    collector.fail("digest", "digest mismatch", "completeness");
    collector.warn("clock", "verification time is caller-supplied");
    expect(collector.items).toEqual([
      { id: "integrity-ok", category: "integrity", result: "PASS", detail: "digest matches" },
      { id: "digest", category: "completeness", result: "FAIL", detail: "digest mismatch" },
      { id: "clock", category: "integrity", result: "WARN", detail: "verification time is caller-supplied" },
    ]);
  });

  it("maps a boolean add() onto PASS/FAIL and keeps insertion order", () => {
    const collector = new CheckCollector();
    collector.add("a", "integrity", true, "ok");
    collector.add("b", "integrity", false, "missing");
    expect(collector.items.map((item) => [item.id, item.result])).toEqual([
      ["a", "PASS"],
      ["b", "FAIL"],
    ]);
  });
});

describe("resolveVerificationNow", () => {
  it("accepts an RFC 3339 string", () => {
    expect(resolveVerificationNow("2026-12-27T10:00:00Z")).toBe(Date.UTC(2026, 11, 27, 10, 0, 0));
  });

  it("accepts a Date", () => {
    const date = new Date("2026-12-27T10:00:00Z");
    expect(resolveVerificationNow(date)).toBe(date.getTime());
  });

  it("defaults to the system clock when the caller gives no time", () => {
    const before = Date.now();
    const resolved = resolveVerificationNow(undefined);
    expect(resolved).toBeGreaterThanOrEqual(before);
    expect(resolved).toBeLessThanOrEqual(Date.now());
  });

  it("rejects a non-RFC 3339 string", () => {
    expect(() => resolveVerificationNow("not-a-time")).toThrow(/RFC 3339/);
  });

  it("rejects an invalid Date", () => {
    expect(() => resolveVerificationNow(new Date(Number.NaN))).toThrow(/invalid verification time/);
  });
});

describe("timestampMs", () => {
  it("converts an RFC 3339 timestamp to epoch milliseconds", () => {
    expect(timestampMs("2026-12-27T10:00:00Z")).toBe(Date.UTC(2026, 11, 27, 10, 0, 0));
    expect(timestampMs("1970-01-01T00:00:01Z")).toBe(1000);
  });
});

describe("decodeBase64UrlSignature", () => {
  it("decodes a canonical base64url 64-byte signature", () => {
    const raw = Buffer.alloc(64, 7);
    const encoded = raw.toString("base64url");
    expect(decodeBase64UrlSignature(encoded)).toEqual(raw);
  });

  it("rejects wrong lengths, non-canonical encodings and invalid characters", () => {
    expect(decodeBase64UrlSignature(Buffer.alloc(63).toString("base64url"))).toBeNull();
    expect(decodeBase64UrlSignature(Buffer.alloc(65).toString("base64url"))).toBeNull();
    expect(decodeBase64UrlSignature("!!!not-base64!!!")).toBeNull();
    expect(decodeBase64UrlSignature("")).toBeNull();
    const nonCanonical = `${Buffer.alloc(64, 7).toString("base64url")}=`;
    expect(decodeBase64UrlSignature(nonCanonical)).toBeNull();
  });
});

describe("Ed25519 payload signing", () => {
  const { privateKey, publicKeyPem } = keypair();
  const payload = { b: 2, a: 1, nested: { z: true, y: [1, "two"] } };

  it("signs canonical JSON and verifies the signature", () => {
    const signature = signEd25519Payload(payload, privateKey, "key-1");
    expect(signature.alg).toBe("Ed25519");
    expect(signature.kid).toBe("key-1");
    expect(decodeBase64UrlSignature(signature.value)).not.toBeNull();
    expect(verifyEd25519Payload(payload, signature.value, publicKeyPem)).toBe(true);
  });

  it("is insensitive to key order in the payload", () => {
    const signature = signEd25519Payload(payload, privateKey, "key-1");
    const reordered = { nested: { y: [1, "two"], z: true }, a: 1, b: 2 };
    expect(verifyEd25519Payload(reordered, signature.value, publicKeyPem)).toBe(true);
  });

  it("rejects a tampered payload", () => {
    const signature = signEd25519Payload(payload, privateKey, "key-1");
    expect(verifyEd25519Payload({ ...payload, a: 9 }, signature.value, publicKeyPem)).toBe(false);
  });

  it("rejects a signature from another key", () => {
    const other = keypair();
    const signature = signEd25519Payload(payload, other.privateKey, "key-1");
    expect(verifyEd25519Payload(payload, signature.value, publicKeyPem)).toBe(false);
  });

  it("returns false for malformed signatures or public keys instead of throwing", () => {
    const signature = signEd25519Payload(payload, privateKey, "key-1");
    expect(verifyEd25519Payload(payload, "not-a-signature", publicKeyPem)).toBe(false);
    expect(verifyEd25519Payload(payload, signature.value, "not-a-pem")).toBe(false);
  });
});
