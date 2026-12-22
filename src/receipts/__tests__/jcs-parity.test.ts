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
  it("declares the shared schema and its known divergences", () => {
    expect(parity.schema).toBe("dirgha.jcs-parity/v1");
    expect(parity.rfc).toBe("RFC 8785");
    expect(parity.knownDivergences.length).toBeGreaterThan(0);
    expect(parity.vectors.length).toBeGreaterThanOrEqual(20);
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

  it("pins the known control-character divergence from RFC 8785", () => {
    // JSON.stringify emits the two-character escapes \n, \t, ... while RFC 8785
    // §3.2.2.2 requires lowercase \u00xx. Rust implements the RFC, so this
    // documents the TS gap until the canonicalizer is aligned (the reason C0
    // controls are excluded from the shared corpus).
    expect(canonicalizeJcs("\n")).toBe('"\\n"');
    expect(canonicalizeJcs("\u0001")).toBe('"\\u0001"');
    expect(() => canonicalizeJcs(Number.NaN)).toThrow(/non-finite/);
  });
});
