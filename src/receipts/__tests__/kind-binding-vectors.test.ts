/**
 * Cross-language kind-binding conformance corpus.
 *
 * `src/receipts/vectors/receipt-kind-binding-v1.json` is signed by this
 * signer and consumed by `crates/dirgha-core/tests/receipt_kind_vectors.rs`.
 * The TS side must agree with the frozen verdicts and with the registry, so
 * neither implementation can silently loosen the kind/payload binding.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CANONICAL_RECEIPT_KINDS,
  TrustStore,
  isKnownReceiptKind,
  receiptKindBindingError,
  verifyReceipt,
  type CanonicalReceipt,
} from "../index.js";
import {
  KIND_BINDING_VECTORS_PATH,
  buildKindBindingCorpus,
  serializeKindBindingCorpus,
} from "./support/kind-binding-corpus.js";

interface KindVectors {
  schema: string;
  trust_store: unknown;
  receipts: Record<string, CanonicalReceipt>;
  expected: Record<
    string,
    { ok: boolean; reason: string; kind: string; kind_known: boolean }
  >;
}

const vectorsPath = resolve(process.cwd(), KIND_BINDING_VECTORS_PATH);

function loadVectors(): KindVectors {
  return JSON.parse(readFileSync(vectorsPath, "utf8")) as KindVectors;
}

describe("receipt kind-binding conformance vectors", () => {
  it("is the deterministic builder output, byte for byte", () => {
    const built = buildKindBindingCorpus();
    const serialized = serializeKindBindingCorpus(built);
    if (process.env.DIRGHA_UPDATE_KIND_BINDING_VECTORS === "1") {
      writeFileSync(vectorsPath, serialized, "utf8");
    }
    const committed = readFileSync(vectorsPath, "utf8");
    expect(committed).toBe(serialized);
    expect(JSON.parse(committed)).toEqual(built);
  });

  it("covers every registered kind plus an unregistered one", () => {
    const vectors = loadVectors();
    expect(vectors.schema).toBe("dirgha.receipt-kind-binding-vectors/v1");
    const kinds = new Set(Object.values(vectors.receipts).map((receipt) => receipt.kind));
    for (const kind of CANONICAL_RECEIPT_KINDS) expect(kinds).toContain(kind);
    expect(kinds).toContain("thirdparty.custom-event");
    expect(Object.keys(vectors.expected)).toHaveLength(Object.keys(vectors.receipts).length);
  });

  it("matches the frozen verdict for every vector", () => {
    const vectors = loadVectors();
    const resolver = TrustStore.fromDict(vectors.trust_store).resolver();
    for (const [name, expected] of Object.entries(vectors.expected)) {
      const result = verifyReceipt(vectors.receipts[name], { keyResolver: resolver });
      expect(result.ok, `${name}: ${result.reason}`).toBe(expected.ok);
      expect(result.reason, name).toBe(expected.reason);
      expect(result.format, name).toBe("canonical");
      expect(isKnownReceiptKind(expected.kind), name).toBe(expected.kind_known);
      if (result.ok) expect(result.kind, name).toBe(expected.kind);
    }
  });

  it("binds every registered kind to its payload marker", () => {
    const vectors = loadVectors();
    for (const [name, expected] of Object.entries(vectors.expected)) {
      if (name === "mismatched_kind") continue;
      const receipt = vectors.receipts[name];
      expect(receiptKindBindingError(expected.kind, receipt.payload), name).toBeNull();
    }
    const mismatched = vectors.receipts.mismatched_kind!;
    expect(receiptKindBindingError(mismatched.kind, mismatched.payload)).toBe(
      "kind_payload_mismatch",
    );
  });

  it("rejects a registered kind signed over another kind's payload", () => {
    const vectors = loadVectors();
    const resolver = TrustStore.fromDict(vectors.trust_store).resolver();
    const result = verifyReceipt(vectors.receipts.mismatched_kind!, { keyResolver: resolver });
    expect(result).toMatchObject({
      ok: false,
      state: "failed",
      format: "canonical",
      reason: "kind_payload_mismatch",
      kind: "pay.spend.decision",
    });
  });

  it("verifies an unregistered kind signature-only", () => {
    const vectors = loadVectors();
    const resolver = TrustStore.fromDict(vectors.trust_store).resolver();
    const result = verifyReceipt(vectors.receipts.unknown_kind!, { keyResolver: resolver });
    expect(result).toMatchObject({
      ok: true,
      reason: "ok",
      format: "canonical",
      kind: "thirdparty.custom-event",
    });
    expect(isKnownReceiptKind("thirdparty.custom-event")).toBe(false);
  });
});
