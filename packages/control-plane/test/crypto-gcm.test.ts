/**
 * AES-256-GCM secret storage: the authentication tag must be pinned to the full
 * 128 bits. Regression test for the missing `authTagLength` parameter, which let
 * Node verify decryption against a truncated tag and silently downgraded forgery
 * resistance from 2^128 to the truncated length.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decryptSecret, encryptSecret, GCM_AUTH_TAG_LENGTH } from "../src/lib/crypto.ts";

// 32 bytes as hex — the same shape `masterKeyBytes` accepts.
const MASTER_KEY = "a".repeat(64);

function seal(plaintext: string): string {
  return encryptSecret(plaintext, MASTER_KEY);
}

describe("AES-256-GCM secret storage", () => {
  it("pins the authentication tag to 16 bytes", () => {
    assert.equal(GCM_AUTH_TAG_LENGTH, 16);
    const sealed = seal("hello");
    const [, , tagPart] = sealed.split(".");
    assert.equal(Buffer.from(tagPart, "base64").length, 16);
  });

  it("round-trips a secret", () => {
    const sealed = seal("s3cr3t-value");
    assert.match(sealed, /^v1\./);
    assert.equal(decryptSecret(sealed, MASTER_KEY), "s3cr3t-value");
  });

  it("rejects a truncated authentication tag", () => {
    const [version, iv, tag, data] = seal("top-secret").split(".");
    // An attacker who can truncate the tag must not get a shorter, weaker MAC
    // accepted. Try every truncation below the full 128 bits.
    for (let bytes = 1; bytes < GCM_AUTH_TAG_LENGTH; bytes++) {
      const truncated = Buffer.from(tag, "base64").subarray(0, bytes).toString("base64");
      const tampered = [version, iv, truncated, data].join(".");
      assert.throws(
        () => decryptSecret(tampered, MASTER_KEY),
        /invalid_auth_tag_length/,
        `a ${bytes}-byte tag must be rejected`,
      );
    }
  });

  it("rejects an over-long authentication tag", () => {
    const [version, iv, tag, data] = seal("top-secret").split(".");
    const padded = Buffer.concat([Buffer.from(tag, "base64"), Buffer.alloc(4)]).toString("base64");
    const tampered = [version, iv, padded, data].join(".");
    assert.throws(() => decryptSecret(tampered, MASTER_KEY), /invalid_auth_tag_length/);
  });

  it("rejects a tampered ciphertext even with a full-length tag", () => {
    const [version, iv, tag, data] = seal("top-secret").split(".");
    const flipped = Buffer.from(data, "base64");
    flipped[0] ^= 0xff;
    const tampered = [version, iv, tag, flipped.toString("base64")].join(".");
    assert.throws(() => decryptSecret(tampered, MASTER_KEY));
  });

  it("rejects a malformed envelope", () => {
    assert.throws(() => decryptSecret("not-a-sealed-secret", MASTER_KEY), /malformed_ciphertext/);
    assert.throws(() => decryptSecret("v2.a.b.c", MASTER_KEY), /malformed_ciphertext/);
  });
});
