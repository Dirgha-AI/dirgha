/**
 * Cross-language legacy-dialect receipt corpus.
 *
 * `src/receipts/vectors/legacy-dialects-v1.json` is built from fixed test-only
 * seeds and consumed by both this suite and
 * `crates/dirgha-core/tests/receipt_legacy.rs`. It pins the `labs`,
 * `contextdesk` and `core` branches of `verifyReceipt`: embedded-key trust,
 * labs hash binding, core Ed25519/HMAC/unsigned handling, the strict `ingest`
 * profile, key clock status and every named failure reason.
 *
 * Regenerate with:
 *   GEN_RECEIPT_LEGACY_VECTORS=1 npx vitest run \
 *     src/receipts/__tests__/legacy-dialects-vectors.test.ts \
 *     --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TrustStore,
  verifyReceipt,
  type ReceiptVerifyOptions,
} from "../index.js";
import { buildLegacyCorpus, type LegacyCorpus } from "./support/legacy-vectors.js";

const VECTOR_PATH = resolve(process.cwd(), "src/receipts/vectors/legacy-dialects-v1.json");
const REGENERATE = process.env.GEN_RECEIPT_LEGACY_VECTORS === "1";

const built = buildLegacyCorpus();
if (REGENERATE) {
  writeFileSync(VECTOR_PATH, `${JSON.stringify(built, null, 2)}\n`);
}

const vectors = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as LegacyCorpus;
const store = TrustStore.fromDict(vectors.trust_store);
const resolver = store.resolver();

function optionsFor(entry: LegacyCorpus["cases"][number]): ReceiptVerifyOptions {
  const options: ReceiptVerifyOptions = { now: entry.options.clock ?? vectors.clock };
  if (entry.options.resolver) options.keyResolver = resolver;
  if (entry.options.key_id !== undefined) options.keyId = entry.options.key_id;
  if (entry.options.public_key !== undefined) {
    options.publicKey = Buffer.from(entry.options.public_key, "base64");
  }
  if (entry.options.allow_unsigned !== undefined) {
    options.allowUnsigned = entry.options.allow_unsigned;
  }
  if (entry.options.hmac_key !== undefined) options.hmacKey = entry.options.hmac_key;
  if (entry.options.profile !== undefined) options.profile = entry.options.profile;
  if (entry.options.trust_embedded_key !== undefined) {
    options.trustEmbeddedKey = entry.options.trust_embedded_key;
  }
  return options;
}

describe("legacy receipt dialect conformance vectors", () => {
  it("is the deterministic output of this signer", () => {
    expect(vectors).toEqual(built);
  });

  it("covers every dialect and both profiles", () => {
    const formats = new Set(vectors.cases.map((entry) => entry.expected.format));
    expect(formats).toEqual(new Set(["labs", "contextdesk", "core", "unknown"]));
    expect(vectors.cases.some((entry) => entry.options.profile === "ingest")).toBe(true);
    expect(vectors.cases.length).toBeGreaterThanOrEqual(40);
  });

  it("matches the frozen verdict for every case", () => {
    for (const entry of vectors.cases) {
      const result = verifyReceipt(entry.receipt, optionsFor(entry));
      expect(result.ok, `${entry.name}: ${result.reason}`).toBe(entry.expected.ok);
      expect(result.reason, entry.name).toBe(entry.expected.reason);
      expect(result.format, entry.name).toBe(entry.expected.format);
      if (entry.expected.key_id !== undefined) {
        expect(result.key_id, entry.name).toBe(entry.expected.key_id);
      } else {
        expect(result.key_id, entry.name).toBeUndefined();
      }
      if (entry.expected.trust !== undefined) {
        expect(result.trust, entry.name).toBe(entry.expected.trust);
      }
      if (entry.expected.state !== undefined) {
        expect(result.state, entry.name).toBe(entry.expected.state);
      }
      if (entry.expected.legacy_unchecked !== undefined) {
        expect(result.legacy_unchecked, entry.name).toBe(entry.expected.legacy_unchecked);
      }
    }
  });

  it("never trusts an embedded key without resolver, pin or explicit opt-in", () => {
    const labs = vectors.cases.find((entry) => entry.name === "labs_no_trust");
    expect(labs).toBeDefined();
    expect(verifyReceipt(labs!.receipt, { now: vectors.clock })).toMatchObject({
      ok: false,
      reason: "trust_store_required",
    });
  });

  it("rejects HMAC and unsigned core records under the ingest profile", () => {
    const hmac = vectors.cases.find((entry) => entry.name === "core_hmac_ok");
    const unsigned = vectors.cases.find((entry) => entry.name === "core_unsigned_allowed");
    expect(
      verifyReceipt(hmac!.receipt, {
        keyResolver: resolver,
        profile: "ingest",
        hmacKey: vectors.hmac_key,
        now: vectors.clock,
      }),
    ).toMatchObject({ ok: false, reason: "hmac_not_allowed" });
    expect(
      verifyReceipt(unsigned!.receipt, {
        keyResolver: resolver,
        profile: "ingest",
        allowUnsigned: true,
        now: vectors.clock,
      }),
    ).toMatchObject({ ok: false, reason: "chain_only_not_allowed" });
  });
});
