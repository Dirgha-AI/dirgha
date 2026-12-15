/**
 * Cross-implementation conformance for the canonical evidence contract.
 *
 * `dirgha-stack` publishes `contracts/vectors/evidence-v1.json` as the authority
 * for RFC 8785 canonical bytes. This test asserts that the product's own
 * canonicalizer reproduces those bytes and digests exactly, so a receipt signed
 * by one implementation verifies in the other.
 *
 * The vector file is a copy of the spine's file. Both repositories assert the
 * same golden bytes, so a drift on either side fails that side's own test
 * rather than being discovered at a customer audit.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalizeJcs } from "../canonical.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const vectorFile = JSON.parse(
  readFileSync(resolve(HERE, "..", "vectors", "evidence-v1.json"), "utf8"),
) as {
  vectors: Array<{ name: string; canonical: string; sha256: string; value: unknown }>;
};

describe("canonical evidence conformance vectors", () => {
  it("produces the shared golden bytes and digests", () => {
    expect(vectorFile.vectors.length).toBeGreaterThanOrEqual(4);
    for (const vector of vectorFile.vectors) {
      const canonical = canonicalizeJcs(vector.value);
      expect(canonical, `canonical bytes drifted for ${vector.name}`).toBe(vector.canonical);
      const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
      expect(digest, `sha256 drifted for ${vector.name}`).toBe(vector.sha256);
    }
  });

  it("omits an undefined object member", () => {
    expect(canonicalizeJcs({ a: 1, b: undefined, c: "x" })).toBe('{"a":1,"c":"x"}');
  });

  it("nulls an undefined array element", () => {
    expect(canonicalizeJcs([1, undefined, "two"])).toBe('[1,null,"two"]');
  });

  it("canonicalises a receipt with an absent optional member", () => {
    expect(
      canonicalizeJcs({
        schema: "dirgha.decision-receipt/1",
        receiptId: undefined,
        actionId: "act-1",
        decision: "ALLOW",
      }),
    ).toBe('{"actionId":"act-1","decision":"ALLOW","schema":"dirgha.decision-receipt/1"}');
  });
});
