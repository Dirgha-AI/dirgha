/**
 * Cross-language RFC 8785 JCS parity vectors.
 *
 * `fixtures/receipts/jcs-parity-v1.json` is shared with the Rust module
 * `crates/dirgha-core/src/jcs.rs`: `crates/dirgha-core/tests/jcs_parity.rs`
 * asserts the same canonical string and SHA-256 for every case, so the two
 * implementations cannot drift silently.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalizeJcs } from "../canonical.js";

interface JcsVector {
  name: string;
  input: unknown;
  canonical: string;
  sha256: string;
}

interface JcsParity {
  schema: string;
  rfc: string;
  knownDivergences: string[];
  vectors: JcsVector[];
}

const parity = JSON.parse(
  readFileSync(resolve(process.cwd(), "fixtures/receipts/jcs-parity-v1.json"), "utf8"),
) as JcsParity;

describe("RFC 8785 JCS parity vectors", () => {
  it("declares the shared schema and no known divergences", () => {
    expect(parity.schema).toBe("dirgha.jcs-parity/v1");
    expect(parity.rfc).toBe("RFC 8785");
    // The C0 escaping divergence is closed: both sides follow RFC 8785
    // §3.2.2.2. A new divergence must be declared here explicitly instead of
    // silently excluding a case from the corpus.
    expect(parity.knownDivergences).toEqual([]);
    expect(parity.vectors.length).toBeGreaterThanOrEqual(29);
  });

  it("canonicalizes every vector to the frozen bytes and SHA-256", () => {
    const names = new Set<string>();
    for (const vector of parity.vectors) {
      expect(names.has(vector.name), `duplicate vector ${vector.name}`).toBe(false);
      names.add(vector.name);
      const canonical = canonicalizeJcs(vector.input);
      expect(canonical, vector.name).toBe(vector.canonical);
      expect(
        createHash("sha256").update(canonical, "utf8").digest("hex"),
        vector.name,
      ).toBe(vector.sha256);
    }
  });

  it("treats the frozen canonical form as a fixed point", () => {
    for (const vector of parity.vectors) {
      expect(canonicalizeJcs(JSON.parse(vector.canonical)), vector.name).toBe(vector.canonical);
    }
  });

  it("escapes strings exactly as RFC 8785 §3.2.2.2 requires", () => {
    // U+0008, U+0009, U+000A, U+000C and U+000D keep JSON's short forms...
    expect(canonicalizeJcs("\b\t\n\f\r")).toBe('"\\b\\t\\n\\f\\r"');
    // ...while every other C0 control uses lowercase \u00xx.
    expect(canonicalizeJcs("\u0000\u0001\u0007\u000b\u000e\u001f")).toBe(
      '"\\u0000\\u0001\\u0007\\u000b\\u000e\\u001f"',
    );
    expect(canonicalizeJcs('"\\')).toBe('"\\"\\\\"');
    // No over-escaping: DEL, separators, emoji and combining marks pass through.
    expect(canonicalizeJcs("\u007f\u2028\u2029")).toBe('"\u007f\u2028\u2029"');
    expect(canonicalizeJcs("é e\u0301 😀")).toBe('"é e\u0301 😀"');
    expect(() => canonicalizeJcs(Number.NaN)).toThrow(/non-finite/);
    // RFC 8785 §3.2.2.2: lone surrogates are invalid Unicode and MUST error.
    expect(() => canonicalizeJcs("\ud800")).toThrow(/surrogate/);
    expect(() => canonicalizeJcs("x\udc00")).toThrow(/surrogate/);
    expect(canonicalizeJcs("\ud83d\ude00")).toBe('"😀"');
  });
});
