/**
 * Offline tests for Trace-Safety G6: the controlled receipt bridge mapping
 * Savvy signed-v1 receipts, Savvy legacy hash-only records, Dirgha decision
 * receipts and Abundance order/escrow receipts into canonical
 * `dirgha.receipt-chain-entry/v1` entries.
 *
 * Positive and negative cases: valid mapping per source, source digest
 * binding, native signature verification, tampered source signature/trust
 * while the new envelope hash remains correct, wrong key, unknown source and
 * adapter versions, kind/meaning validation, legacy records staying
 * `legacy-unchecked` and never promoted, and the Savvy policy-mismatch DENY
 * scenario. Every fixture key is a deterministic test-only seed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { publicKeyFingerprint } from "../canonical.js";
import {
  BRIDGE_ADAPTER_VERSION,
  BRIDGE_PAYLOAD_SCHEMA,
  BRIDGE_RECEIPT_KIND,
  BRIDGE_SOURCE_FORMATS,
  BRIDGE_VERIFICATION_SCHEMA,
  BridgeInputError,
  bridgeSourceDigest,
  createBridgePayload,
  detectBridgeSource,
  emitBridgeChain,
  emitBridgeEntry,
  escapeBridgeReportText,
  exportBridgeEntries,
  parseBridgeEntries,
  parseBridgeSourceTrustStore,
  renderBridgeReportText,
  verifyBridgeChain,
  type BridgePayload,
  type BridgeVerificationReport,
} from "../index.js";
import { canonicalizeJcs, sha256Hex } from "../canonical.js";
import { chainEntryHash, createChainEntry } from "../../receipts/chain.js";
import { signReceipt as signCanonicalReceipt } from "../../receipts/receipt.js";
import { CHAIN_ENTRY_SCHEMA, RECEIPT_SCHEMA, type ChainEntry } from "../../receipts/schema.js";
import {
  G6_BRIDGE_KEY_ID,
  G6_DIRGHA_KEY_ID,
  G6_FIXTURE_NOW,
  buildG6FixturePackage,
  makeSavvySignedV1,
  writeG6FixtureTree,
  type G6FixturePackage,
} from "./support/g6-fixtures.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = resolve(HERE, "..", "fixtures", "trace-safety-g6");

function pem(key: Parameters<typeof createPublicKey>[0]): string {
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

function verifyOptions(fixture: G6FixturePackage) {
  return {
    bridgeTrustStore: fixture.bridgeTrustStore,
    sourceTrustStore: fixture.sourceTrustStore,
    now: G6_FIXTURE_NOW,
  };
}

function entryPayload(entry: ChainEntry): BridgePayload {
  return entry.receipt.payload as unknown as BridgePayload;
}

function artifactEntries(fixture: G6FixturePackage, name: string): unknown[] {
  return parseBridgeEntries(fixture.artifacts[name]!);
}

function rebuild(
  fixture: G6FixturePackage,
  entries: readonly ChainEntry[],
  mutate: (payload: Record<string, unknown>, index: number) => void,
  nonceBase = "g6-test-rebuild",
): ChainEntry[] {
  const out: ChainEntry[] = [];
  let prev: string | null = null;
  for (let index = 0; index < entries.length; index += 1) {
    const payload = JSON.parse(JSON.stringify(entries[index]!.receipt.payload)) as Record<
      string,
      unknown
    >;
    mutate(payload, index);
    const receipt = signCanonicalReceipt(payload, fixture.keys.bridge, {
      keyId: G6_BRIDGE_KEY_ID,
      kind: BRIDGE_RECEIPT_KIND,
      nonce: `${nonceBase}-${index}`,
      issuedAt: G6_FIXTURE_NOW,
    });
    const entry = createChainEntry(receipt, index, prev);
    out.push(entry);
    prev = entry.entry_hash;
  }
  return out;
}

describe("G6 valid mapping per source", () => {
  it("maps a Savvy signed-v1 record with native verification and key/trust binding", () => {
    const fixture = buildG6FixturePackage();
    const record = fixture.savvyRecords[0]!;
    const payload = createBridgePayload(record, {
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(payload.schema).toBe(BRIDGE_PAYLOAD_SCHEMA);
    expect(payload.adapter).toEqual({ id: "savvy.signed-v1", version: BRIDGE_ADAPTER_VERSION });
    expect(payload.source.format).toBe("savvy.signed-v1");
    expect(payload.source.version).toBe("1");
    expect(payload.source.kind).toBe("action");
    expect(payload.source.digest).toBe(bridgeSourceDigest(record));
    expect(payload.source.record).toEqual(record);
    expect(payload.meaning).toEqual({
      domain: "savvy.signed-v1",
      source_kind: "action",
      payload_kind: "click",
      status: "executed",
      seq: 0,
      prev: "GENESIS",
      record_hash: record.hash,
    });
    expect(payload.native).toEqual({
      state: "verified",
      algorithm: "Ed25519",
      keyId: fixture.savvyKeyId,
      keyFingerprint: publicKeyFingerprint(fixture.keys.savvy),
      reason: "ok",
    });
  });

  it("accepts the Savvy trace-safety trust store format for Savvy sources", () => {
    const fixture = buildG6FixturePackage();
    const payload = createBridgePayload(fixture.savvyRecords[1], {
      sourceTrustStore: fixture.savvyTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(payload.native.state).toBe("verified");
    expect(payload.native.keyId).toBe(fixture.savvyKeyId);
    expect(payload.meaning.status).toBe("denied");
  });

  it("maps a signed Dirgha decision receipt with issuer fingerprint binding", () => {
    const fixture = buildG6FixturePackage();
    const payload = createBridgePayload(fixture.dirghaDecision, {
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(payload.adapter).toEqual({ id: "dirgha.decision-receipt", version: 1 });
    expect(payload.source.format).toBe("dirgha.decision-receipt");
    expect(payload.source.version).toBe("1");
    expect(payload.source.kind).toBe("decision");
    expect(payload.source.digest).toBe(bridgeSourceDigest(fixture.dirghaDecision));
    expect(payload.native).toEqual({
      state: "verified",
      algorithm: "Ed25519",
      keyId: G6_DIRGHA_KEY_ID,
      keyFingerprint: publicKeyFingerprint(fixture.keys.dirgha),
      reason: "ok",
    });
    expect(payload.meaning).toMatchObject({
      domain: "dirgha.decision-receipt/1",
      action_id: "savvy:action:1",
      decision: "DENY",
      reason_code: "policy_mismatch",
      receipt_id: "receipt-g6-deny-1",
      policy_keys: ["policy_version", "rule", "source_action_schema"],
      approval_count: 0,
      obligation_count: 0,
      evidence_ref_count: 1,
      outcome_ref: null,
    });
  });

  it("maps an Abundance order/escrow receipt as legacy-unchecked with digests and settlement refs", () => {
    const fixture = buildG6FixturePackage();
    const payload = createBridgePayload(fixture.abundanceReceipt, {
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(payload.adapter).toEqual({ id: "abundance.order-receipt", version: 1 });
    expect(payload.source.format).toBe("abundance.order-receipt");
    expect(payload.source.version).toBe("1");
    expect(payload.source.kind).toBe("order-receipt");
    expect(payload.source.digest).toBe(bridgeSourceDigest(fixture.abundanceReceipt));
    expect(payload.native).toEqual({
      state: "legacy-unchecked",
      algorithm: null,
      keyId: null,
      keyFingerprint: null,
      reason: "unsigned_source_record",
    });
    const meaning = payload.meaning as Record<string, unknown>;
    expect(meaning.domain).toBe("abundance.order-receipt.v1");
    expect(meaning.job_id).toBe("job-g6-escrow-1");
    expect(meaning.terms_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(meaning.accepted_terms_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(meaning.execution_state).toBe("verified");
    expect(meaning.funds_state).toBe("released");
    expect(meaning.paid).toBe(true);
    expect(meaning.ledger_transaction_refs).toEqual(["tx-g6-1"]);
    expect(meaning.operation_request_digests).toHaveLength(1);
    expect(meaning.execution_receipt_digests).toHaveLength(1);
    expect(meaning.approval_input_digests).toHaveLength(1);
    expect(meaning.chain_head).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(meaning.chain_valid).toBe(true);
  });

  it("maps a Savvy legacy hash-only record as legacy-unchecked", () => {
    const fixture = buildG6FixturePackage();
    const payload = createBridgePayload(fixture.savvyLegacyRecord, {
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(payload.adapter).toEqual({ id: "savvy.legacy-hash-chain", version: 1 });
    expect(payload.source.format).toBe("savvy.legacy-hash-chain");
    expect(payload.source.version).toBe("1");
    expect(payload.source.kind).toBe("action");
    expect(payload.native).toEqual({
      state: "legacy-unchecked",
      algorithm: null,
      keyId: null,
      keyFingerprint: null,
      reason: "unsigned_source_record",
    });
    expect(payload.meaning.domain).toBe("savvy.legacy-hash-chain");
  });

  it("maps an unsigned Dirgha decision receipt as legacy-unchecked", () => {
    const fixture = buildG6FixturePackage();
    const payload = createBridgePayload(fixture.unsignedDirghaDecision, {
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(payload.native.state).toBe("legacy-unchecked");
    expect(payload.native.reason).toBe("unsigned_source_record");
    expect(payload.meaning.decision).toBe("ALLOW");
  });

  it("emits canonical dirgha.receipt-chain-entry/v1 entries with linked hashes", () => {
    const fixture = buildG6FixturePackage();
    expect(fixture.entries).toHaveLength(5);
    let prev: string | null = null;
    fixture.entries.forEach((entry, index) => {
      expect(entry.schema).toBe(CHAIN_ENTRY_SCHEMA);
      expect(entry.seq).toBe(index);
      expect(entry.prev_hash).toBe(prev);
      expect(entry.receipt.schema).toBe(RECEIPT_SCHEMA);
      expect(entry.receipt.kind).toBe(BRIDGE_RECEIPT_KIND);
      expect(entry.receipt.key_id).toBe(G6_BRIDGE_KEY_ID);
      expect(entry.entry_hash).toBe(chainEntryHash(index, prev, entry.receipt));
      prev = entry.entry_hash;
    });
    const payload = entryPayload(fixture.entries[0]!);
    expect(payload.source.digest).toBe(bridgeSourceDigest(fixture.savvyRecords[0]));
    expect(payload.source.record).toEqual(fixture.savvyRecords[0]);
  });

  it("derives unique nonces per entry when emitBridgeChain gets a nonce base", () => {
    const fixture = buildG6FixturePackage();
    const nonces = fixture.entries.map((entry) => entry.receipt.nonce);
    expect(nonces).toEqual([
      "g6-fixture-nonce-0",
      "g6-fixture-nonce-1",
      "g6-fixture-nonce-2",
      "g6-fixture-nonce-3",
      "g6-fixture-nonce-4",
    ]);
    expect(new Set(nonces).size).toBe(nonces.length);
  });

  it("verifies the full chain offline and reports legacy entries explicitly", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(fixture.entries, verifyOptions(fixture));
    expect(report.schema).toBe(BRIDGE_VERIFICATION_SCHEMA);
    expect(report.verified).toBe(false);
    expect(report.state).toBe("legacy-unchecked");
    expect(report.counts).toEqual({ total: 5, verified: 3, legacyUnchecked: 2, failed: 0 });
    expect(report.entries.map((entry) => entry.state)).toEqual([
      "verified",
      "verified",
      "verified",
      "legacy-unchecked",
      "legacy-unchecked",
    ]);
    expect(report.entries[0]).toMatchObject({
      adapter: "savvy.signed-v1",
      adapterVersion: 1,
      sourceFormat: "savvy.signed-v1",
      sourceVersion: "1",
      sourceKind: "action",
      sourceDigestMatches: true,
      nativeState: "verified",
      keyId: fixture.savvyKeyId,
      keyFingerprint: publicKeyFingerprint(fixture.keys.savvy),
      errors: [],
    });
    expect(report.entries[2]).toMatchObject({
      adapter: "dirgha.decision-receipt",
      sourceKind: "decision",
      nativeState: "verified",
      keyId: G6_DIRGHA_KEY_ID,
      errors: [],
    });
    expect(report.entries[3]).toMatchObject({
      adapter: "abundance.order-receipt",
      sourceKind: "order-receipt",
      nativeState: "legacy-unchecked",
      keyId: null,
      errors: [],
    });
    expect(report.entries[4]).toMatchObject({
      adapter: "savvy.legacy-hash-chain",
      sourceKind: "action",
      nativeState: "legacy-unchecked",
      errors: [],
    });
    expect(report.chain.ok).toBe(true);
    expect(report.chain.entries).toBe(5);
    expect(report.chain.headHash).toBe(fixture.entries[4]!.entry_hash);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
    expect(report.trustedTime).toBe(false);
    expect(report.errors).toEqual([]);
  });

  it("verifies a signed-only chain as verified", () => {
    const fixture = buildG6FixturePackage();
    const entries = emitBridgeChain(
      [fixture.savvyRecords[0], fixture.savvyRecords[1], fixture.dirghaDecision],
      {
        bridgePrivateKey: fixture.keys.bridge,
        bridgeKeyId: G6_BRIDGE_KEY_ID,
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
        issuedAt: G6_FIXTURE_NOW,
        nonce: "g6-signed-only",
      },
    );
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(true);
    expect(report.state).toBe("verified");
    expect(report.counts).toEqual({ total: 3, verified: 3, legacyUnchecked: 0, failed: 0 });
  });

  it("verifies with a pinned bridge public key instead of a trust store", () => {
    const fixture = buildG6FixturePackage();
    const entries = emitBridgeChain([fixture.savvyRecords[0], fixture.dirghaDecision], {
      bridgePrivateKey: fixture.keys.bridge,
      bridgeKeyId: G6_BRIDGE_KEY_ID,
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
      issuedAt: G6_FIXTURE_NOW,
      nonce: "g6-pinned-key-nonce",
    });
    const report = verifyBridgeChain(entries, {
      bridgePublicKey: pem(fixture.keys.bridge),
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(report.verified).toBe(true);
    expect(report.state).toBe("verified");
  });

  it("round-trips canonical JSONL export and parse", () => {
    const fixture = buildG6FixturePackage();
    const text = exportBridgeEntries(fixture.entries);
    const lines = text.trimEnd().split("\n");
    expect(lines).toHaveLength(5);
    lines.forEach((line, index) => {
      expect(line).toBe(canonicalizeJcs(fixture.entries[index]));
    });
    const parsed = parseBridgeEntries(`${text}\n\n`);
    expect(parsed).toEqual(fixture.entries);
    expect(parseBridgeEntries("\n\n")).toEqual([]);
  });

  it("bridges the committed Savvy signed-v1 research vector with its trust store", async () => {
    const fixture = buildG6FixturePackage();
    const lines = (await readFile(join(FIXTURE_ROOT, "savvy-signed-v1.jsonl"), "utf8"))
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    const trust = JSON.parse(await readFile(join(FIXTURE_ROOT, "savvy-trust.json"), "utf8")) as unknown;
    expect(lines).toHaveLength(3);
    const records = lines.map((line, index) => {
      const record = JSON.parse(line) as Record<string, unknown>;
      expect(canonicalizeJcs(record)).toBe(line);
      expect(record.seq).toBe(index);
      return record;
    });
    const entries = emitBridgeChain(records, {
      bridgePrivateKey: fixture.keys.bridge,
      bridgeKeyId: G6_BRIDGE_KEY_ID,
      sourceTrustStore: trust,
      now: G6_FIXTURE_NOW,
      issuedAt: G6_FIXTURE_NOW,
      nonce: "g6-research-nonce",
    });
    const report = verifyBridgeChain(entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      sourceTrustStore: trust,
      now: G6_FIXTURE_NOW,
    });
    expect(report.verified).toBe(true);
    expect(report.counts).toEqual({ total: 3, verified: 3, legacyUnchecked: 0, failed: 0 });
    expect(report.entries.map((entry) => entry.sourceKind)).toEqual(["action", "replay", "note"]);
    expect(report.entries[0]!.keyId).toBe(
      "ed25519:21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9",
    );
  });
});

describe("G6 tampered source and trust fail even when the new envelope hash is correct", () => {
  it("fails a tampered source signature while chain linkage and entry hashes stay valid", () => {
    const fixture = buildG6FixturePackage();
    const entries = artifactEntries(fixture, "entries.tampered-source-signature.jsonl");
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.state).toBe("failed");
    expect(report.chain.ok).toBe(true);
    expect(report.counts.failed).toBe(1);
    expect(report.entries[0]!.state).toBe("failed");
    expect(report.entries[0]!.errors).toContain("native_verification_failed: signature_invalid");
    expect(report.entries[0]!.sourceDigestMatches).toBe(true);
    const entry = entries[0] as ChainEntry;
    expect(entry.entry_hash).toBe(chainEntryHash(0, null, entry.receipt));
  });

  it("fails tampered recorded trust (key fingerprint) while the envelope hash stays correct", () => {
    const fixture = buildG6FixturePackage();
    const entries = artifactEntries(fixture, "entries.tampered-native-trust.jsonl");
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.chain.ok).toBe(true);
    expect(report.entries[0]!.errors).toContain("native_trust_mismatch");
  });

  it("fails a legacy entry whose recorded native state was promoted to verified", () => {
    const fixture = buildG6FixturePackage();
    const entries = artifactEntries(fixture, "entries.promoted-legacy.jsonl");
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.state).toBe("failed");
    expect(report.chain.ok).toBe(true);
    expect(report.entries[4]!.state).toBe("failed");
    expect(report.entries[4]!.errors).toContain(
      "native_state_mismatch: recorded verified, verified legacy-unchecked",
    );
  });

  it("fails a tampered meaning block", () => {
    const fixture = buildG6FixturePackage();
    const entries = artifactEntries(fixture, "entries.tampered-meaning.jsonl");
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.chain.ok).toBe(true);
    expect(report.entries[2]!.errors).toContain("meaning_mismatch");
  });

  it("fails a tampered source digest", () => {
    const fixture = buildG6FixturePackage();
    const entries = artifactEntries(fixture, "entries.tampered-source-digest.jsonl");
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.chain.ok).toBe(true);
    expect(report.entries[0]!.sourceDigestMatches).toBe(false);
    expect(report.entries[0]!.errors).toContain("source_digest_mismatch");
  });

  it("fails a tampered source record even when its digest was recomputed", () => {
    const fixture = buildG6FixturePackage();
    const entries = artifactEntries(fixture, "entries.tampered-source-record.jsonl");
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.chain.ok).toBe(true);
    expect(report.entries[0]!.sourceDigestMatches).toBe(true);
    expect(report.entries[0]!.errors).toContain("source_invalid: hash mismatch");
  });

  it("fails a tampered canonical receipt signature even when entry_hash is recomputed", () => {
    const fixture = buildG6FixturePackage();
    const entries = artifactEntries(fixture, "entries.tampered-canonical-signature.jsonl");
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.chain.ok).toBe(false);
    expect(report.entries[0]!.errors).toContain("receipt signature_invalid");
  });

  it("fails reordered entries", () => {
    const fixture = buildG6FixturePackage();
    const entries = artifactEntries(fixture, "entries.reordered.jsonl");
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.chain.ok).toBe(false);
    expect(report.entries[0]!.errors).toContain("sequence mismatch (expected 0)");
    expect(report.entries[0]!.errors).toContain("prev_hash mismatch");
  });

  it("fails a tampered source record with a changed payload and stale hash", () => {
    const fixture = buildG6FixturePackage();
    const tampered = JSON.parse(JSON.stringify(fixture.savvyRecords[0])) as Record<string, unknown>;
    (tampered.payload as Record<string, unknown>).status = "denied";
    expect(() =>
      createBridgePayload(tampered, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/hash mismatch/);
  });

  it("fails a tampered Dirgha decision receipt signature", () => {
    const fixture = buildG6FixturePackage();
    const tampered = JSON.parse(JSON.stringify(fixture.dirghaDecision)) as Record<string, unknown>;
    const signature = tampered.signature as { value: string };
    signature.value = `${signature.value[0] === "A" ? "B" : "A"}${signature.value.slice(1)}`;
    expect(() =>
      createBridgePayload(tampered, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/native verification failed: signature_invalid/);
  });

  it("fails a Dirgha decision receipt whose decision field was tampered", () => {
    const fixture = buildG6FixturePackage();
    const tampered = JSON.parse(JSON.stringify(fixture.dirghaDecision)) as Record<string, unknown>;
    tampered.decision = "ALLOW";
    expect(() =>
      createBridgePayload(tampered, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/native verification failed: signature_invalid/);
  });
});

describe("G6 wrong key and key lifecycle", () => {
  it("fails canonical verification with the wrong bridge key", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.wrongBridgeTrustStore,
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(report.verified).toBe(false);
    expect(report.state).toBe("failed");
    expect(report.chain.ok).toBe(false);
    expect(report.entries[0]!.errors).toContain("receipt signature_invalid");
  });

  it("fails canonical verification with a pinned wrong bridge public key", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(fixture.entries, {
      bridgePublicKey: pem(fixture.keys.wrong),
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain("receipt signature_invalid");
  });

  it("fails native verification with the wrong source keys", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      sourceTrustStore: fixture.wrongSourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(report.verified).toBe(false);
    expect(report.state).toBe("failed");
    expect(report.entries[0]!.errors).toContain("native_verification_failed: key_id_mismatch");
    expect(report.entries[1]!.errors).toContain("native_verification_failed: key_id_mismatch");
    expect(report.entries[2]!.errors).toContain("native_verification_failed: issuer_mismatch");
    expect(report.entries[3]!.state).toBe("legacy-unchecked");
    expect(report.entries[4]!.state).toBe("legacy-unchecked");
  });

  it("fails signed sources when no source trust store is supplied", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain("native_verification_failed: trust_store_required");
    expect(report.entries[2]!.errors).toContain("native_verification_failed: trust_store_required");
    expect(report.entries[3]!.state).toBe("legacy-unchecked");
    expect(report.entries[4]!.state).toBe("legacy-unchecked");
  });

  it("fails an unknown source key id", () => {
    const fixture = buildG6FixturePackage();
    const trust = {
      schema: "evidence.trust-store/1",
      keys: fixture.sourceTrustStore.keys.filter((key) => key.keyId !== G6_DIRGHA_KEY_ID),
    };
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      sourceTrustStore: trust,
      now: G6_FIXTURE_NOW,
    });
    expect(report.entries[2]!.errors).toContain("native_verification_failed: unknown_key_id");
    expect(report.entries[0]!.state).toBe("verified");
  });

  it("fails keys expired at the verification clock", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      sourceTrustStore: fixture.sourceTrustStore,
      now: "2027-06-01T00:00:00Z",
    });
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain("key_expired");
    expect(report.entries[0]!.errors).toContain("native_verification_failed: key_expired");
  });

  it("fails keys not yet valid at the verification clock", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      sourceTrustStore: fixture.sourceTrustStore,
      now: "2025-06-01T00:00:00Z",
    });
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain("key_not_yet_valid");
  });

  it("fails a revoked bridge key and accepts historical trust before revokedAt", () => {
    const fixture = buildG6FixturePackage();
    const revoked = {
      schema: "evidence.trust-store/1",
      keys: fixture.bridgeTrustStore.keys.map((key) => ({
        ...key,
        status: "revoked" as const,
        revokedAt: "2026-12-28T00:00:00Z",
      })),
    };
    const atRevocation = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: revoked,
      sourceTrustStore: fixture.sourceTrustStore,
      now: "2026-12-28T00:00:00Z",
    });
    expect(atRevocation.verified).toBe(false);
    expect(atRevocation.entries[0]!.errors).toContain("key_revoked");
    const beforeRevocation = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: revoked,
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(beforeRevocation.state).toBe("legacy-unchecked");
    expect(beforeRevocation.counts.failed).toBe(0);
    expect(beforeRevocation.entries[0]!.state).toBe("verified");
  });

  it("fails a Savvy trust store whose key id does not bind the raw public key", () => {
    const fixture = buildG6FixturePackage();
    const mismatched = {
      schema: "dirgha.trace-safety-trust-store/v1",
      keys: [
        {
          key_id: fixture.savvyKeyId,
          public_key_pem: pem(fixture.keys.wrong),
          status: "active",
        },
      ],
    };
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      sourceTrustStore: mismatched,
      now: G6_FIXTURE_NOW,
    });
    expect(report.entries[0]!.errors).toContain("native_verification_failed: key_id_mismatch");
  });

  it("fails a Savvy-format revoked key even when revoked_at is in the future", () => {
    const fixture = buildG6FixturePackage();
    const revoked = {
      schema: "dirgha.trace-safety-trust-store/v1",
      keys: [
        {
          key_id: fixture.savvyKeyId,
          public_key_pem: pem(fixture.keys.savvy),
          status: "revoked",
          revoked_at: "2026-12-28T00:00:00Z",
        },
      ],
    };
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      sourceTrustStore: revoked,
      now: G6_FIXTURE_NOW,
    });
    expect(report.verified).toBe(false);
    expect(report.state).toBe("failed");
    expect(report.entries[0]!.state).toBe("failed");
    expect(report.entries[0]!.errors).toContain("native_verification_failed: key_revoked");
    expect(report.entries[1]!.errors).toContain("native_verification_failed: key_revoked");
  });

  it("fails a Savvy-format revoked key without revoked_at", () => {
    const fixture = buildG6FixturePackage();
    const revoked = {
      schema: "dirgha.trace-safety-trust-store/v1",
      keys: [
        {
          key_id: fixture.savvyKeyId,
          public_key_pem: pem(fixture.keys.savvy),
          status: "revoked",
        },
      ],
    };
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      sourceTrustStore: revoked,
      now: G6_FIXTURE_NOW,
    });
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain("native_verification_failed: key_revoked");
  });

  it("fails a Savvy-format active key whose revoked_at is in the past", () => {
    const fixture = buildG6FixturePackage();
    const revoked = {
      schema: "dirgha.trace-safety-trust-store/v1",
      keys: [
        {
          key_id: fixture.savvyKeyId,
          public_key_pem: pem(fixture.keys.savvy),
          status: "active",
          revoked_at: "2026-12-26T00:00:00Z",
        },
      ],
    };
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      sourceTrustStore: revoked,
      now: G6_FIXTURE_NOW,
    });
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain("native_verification_failed: key_revoked");
  });

  it("accepts a Savvy-format active key whose revoked_at is in the future", () => {
    const fixture = buildG6FixturePackage();
    const active = {
      schema: "dirgha.trace-safety-trust-store/v1",
      keys: [
        {
          key_id: fixture.savvyKeyId,
          public_key_pem: pem(fixture.keys.savvy),
          status: "active",
          revoked_at: "2026-12-28T00:00:00Z",
        },
      ],
    };
    const report = verifyBridgeChain(fixture.entries, {
      bridgeTrustStore: fixture.bridgeTrustStore,
      sourceTrustStore: active,
      now: G6_FIXTURE_NOW,
    });
    expect(report.entries[0]!.state).toBe("verified");
    expect(report.entries[1]!.state).toBe("verified");
    expect(report.entries[0]!.errors).toEqual([]);
  });
});

describe("G6 unknown versions fail closed", () => {
  it("rejects an unknown Savvy signed-v1 version at emit", () => {
    const fixture = buildG6FixturePackage();
    expect(() =>
      createBridgePayload({ ...fixture.savvyRecords[0], v: 2 }, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/unsupported source version: savvy\.signed-v1 version 2/);
  });

  it("rejects an unknown Dirgha decision-receipt version at emit", () => {
    const fixture = buildG6FixturePackage();
    expect(() =>
      createBridgePayload({ ...fixture.dirghaDecision, schema: "dirgha.decision-receipt/2" }, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/unsupported source version: dirgha\.decision-receipt version 2/);
  });

  it("rejects an unknown Abundance order-receipt version at emit", () => {
    const fixture = buildG6FixturePackage();
    expect(() =>
      createBridgePayload({ ...fixture.abundanceReceipt, schema: "abundance.order-receipt.v2" }),
    ).toThrow(/unsupported source version: abundance\.order-receipt version 2/);
  });

  it("rejects an unknown source format and non-object source", () => {
    expect(() => createBridgePayload({ schema: "something.else" })).toThrow(
      /unsupported source format/,
    );
    expect(() => createBridgePayload(null)).toThrow(/source record must be a JSON object/);
    expect(() => createBridgePayload([1, 2, 3])).toThrow(/source record must be a JSON object/);
  });

  it("detects source format families and declared versions", () => {
    const fixture = buildG6FixturePackage();
    expect(detectBridgeSource(fixture.savvyRecords[0])).toEqual({
      format: "savvy.signed-v1",
      version: "1",
    });
    expect(detectBridgeSource({ ...fixture.savvyRecords[0], v: 2 })).toEqual({
      format: "savvy.signed-v1",
      version: "2",
    });
    expect(detectBridgeSource(fixture.savvyLegacyRecord)).toEqual({
      format: "savvy.legacy-hash-chain",
      version: "1",
    });
    expect(detectBridgeSource(fixture.dirghaDecision)).toEqual({
      format: "dirgha.decision-receipt",
      version: "1",
    });
    expect(detectBridgeSource(fixture.abundanceReceipt)).toEqual({
      format: "abundance.order-receipt",
      version: "1",
    });
    expect(detectBridgeSource({ schema: "other" })).toBeNull();
    expect(detectBridgeSource("nope")).toBeNull();
    expect(BRIDGE_SOURCE_FORMATS).toEqual([
      "savvy.signed-v1",
      "savvy.legacy-hash-chain",
      "dirgha.decision-receipt",
      "abundance.order-receipt",
    ]);
  });

  it("fails an entry with an unknown source version", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(
      artifactEntries(fixture, "entries.unknown-source-version.jsonl"),
      verifyOptions(fixture),
    );
    expect(report.verified).toBe(false);
    expect(report.chain.ok).toBe(true);
    expect(report.entries[0]!.errors).toContain(
      "unsupported_source_version: savvy.signed-v1 version 2",
    );
  });

  it("fails an entry with an unknown adapter version", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(
      artifactEntries(fixture, "entries.unknown-adapter-version.jsonl"),
      verifyOptions(fixture),
    );
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain("unsupported_adapter_version: savvy.signed-v1 v2");
  });

  it("fails an entry with an unknown adapter id", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(
      artifactEntries(fixture, "entries.unknown-adapter.jsonl"),
      verifyOptions(fixture),
    );
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain("unsupported_adapter: unknown.adapter");
  });

  it("fails an entry whose adapter cannot map the declared source format", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(
      artifactEntries(fixture, "entries.unknown-source-format.jsonl"),
      verifyOptions(fixture),
    );
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain(
      "adapter_source_mismatch: savvy.signed-v1 cannot map unknown.format",
    );
  });
});

describe("G6 legacy records stay legacy-unchecked", () => {
  it("reports a legacy-only chain as legacy-unchecked, never verified", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(fixture.legacyOnlyEntries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.state).toBe("legacy-unchecked");
    expect(report.counts).toEqual({ total: 2, verified: 0, legacyUnchecked: 2, failed: 0 });
    expect(report.chain.ok).toBe(true);
    expect(report.entries.map((entry) => entry.state)).toEqual([
      "legacy-unchecked",
      "legacy-unchecked",
    ]);
    expect(report.legal_conformance).toBe("NOT_ASSESSED");
  });

  it("keeps an unsigned Dirgha decision receipt legacy-unchecked", () => {
    const fixture = buildG6FixturePackage();
    const entries = emitBridgeChain([fixture.unsignedDirghaDecision], {
      bridgePrivateKey: fixture.keys.bridge,
      bridgeKeyId: G6_BRIDGE_KEY_ID,
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
      issuedAt: G6_FIXTURE_NOW,
      nonce: "g6-unsigned-nonce",
    });
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.state).toBe("legacy-unchecked");
    expect(report.entries[0]!.nativeState).toBe("legacy-unchecked");
    expect(report.entries[0]!.state).toBe("legacy-unchecked");
  });

  it("rejects a legacy Savvy record whose hash does not match", () => {
    const fixture = buildG6FixturePackage();
    const tampered = { ...fixture.savvyLegacyRecord, hash: "0".repeat(64) };
    expect(() => createBridgePayload(tampered)).toThrow(
      /invalid savvy\.legacy-hash-chain source: hash mismatch/,
    );
  });

  it("fails a legacy entry whose recorded native reason was changed", () => {
    const fixture = buildG6FixturePackage();
    const entries = rebuild(fixture, fixture.entries, (payload, index) => {
      if (index !== 4) return;
      (payload.native as { reason: string }).reason = "ok";
    });
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(false);
    expect(report.entries[4]!.errors).toContain("native_reason_mismatch");
  });

  it("never promotes an unsigned Abundance receipt even when a trust store is supplied", () => {
    const fixture = buildG6FixturePackage();
    const payload = createBridgePayload(fixture.abundanceReceipt, {
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
    });
    expect(payload.native.state).toBe("legacy-unchecked");
    expect(payload.native.keyId).toBeNull();
    expect(payload.native.keyFingerprint).toBeNull();
  });
});

describe("G6 kind and meaning validation", () => {
  it("rejects a Savvy record with a forbidden payload key", () => {
    const fixture = buildG6FixturePackage();
    const record = makeSavvySignedV1(0, "GENESIS", "action", { token: "not-allowed" }, fixture.keys.savvy);
    expect(() =>
      createBridgePayload(record, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/forbidden/);
  });

  it("rejects a Savvy record with a missing kind, extra key or non-object payload", () => {
    const fixture = buildG6FixturePackage();
    const base = fixture.savvyRecords[0]!;
    expect(() =>
      createBridgePayload({ ...base, kind: "" }, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/kind must be a non-empty string/);
    expect(() =>
      createBridgePayload({ ...base, extra: true }, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/unexpected key 'extra'/);
    expect(() =>
      createBridgePayload({ ...base, payload: [] }, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/receipt payload must be a JSON object/);
  });

  it("rejects a Dirgha decision receipt with an invalid decision or missing fields", () => {
    const fixture = buildG6FixturePackage();
    expect(() =>
      createBridgePayload({ ...fixture.dirghaDecision, decision: "MAYBE" }, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/invalid decision/);
    expect(() =>
      createBridgePayload({ ...fixture.dirghaDecision, actionId: "" }, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/invalid actionId/);
    expect(() =>
      createBridgePayload({ ...fixture.dirghaDecision, policy: [] }, {
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
      }),
    ).toThrow(/invalid policy/);
  });

  it("rejects an Abundance receipt with invalid required fields", () => {
    const fixture = buildG6FixturePackage();
    const base = fixture.abundanceReceipt as Record<string, unknown>;
    expect(() =>
      createBridgePayload({
        ...base,
        financial: { ...(base.financial as Record<string, unknown>), funds_state: "bogus" },
      }),
    ).toThrow(/invalid financial\.funds_state/);
    expect(() =>
      createBridgePayload({
        ...base,
        terms: { ...(base.terms as Record<string, unknown>), terms_digest: "not-a-digest" },
      }),
    ).toThrow(/invalid terms\.terms_digest/);
    expect(() =>
      createBridgePayload({
        ...base,
        execution: {
          ...(base.execution as Record<string, unknown>),
          deliveries: [{ delivery_id: "d", milestone_id: "m", status: "bogus" }],
        },
      }),
    ).toThrow(/invalid execution\.deliveries\[0\]\.status/);
    expect(() => createBridgePayload({ ...base, events: undefined })).toThrow(/invalid events/);
  });

  it("fails an entry whose canonical receipt kind is not evidence.bridge", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(
      artifactEntries(fixture, "entries.wrong-kind.jsonl"),
      verifyOptions(fixture),
    );
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain("kind_mismatch: expected evidence.bridge");
  });

  it("fails an entry whose payload lacks the bridge payload schema marker", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(
      artifactEntries(fixture, "entries.tampered-payload-schema.jsonl"),
      verifyOptions(fixture),
    );
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain(
      "kind_payload_mismatch: bridge payload schema missing",
    );
  });

  it("fails an entry whose source kind does not match the adapter-derived kind", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(
      artifactEntries(fixture, "entries.wrong-source-kind.jsonl"),
      verifyOptions(fixture),
    );
    expect(report.verified).toBe(false);
    expect(report.entries[0]!.errors).toContain("source_kind_mismatch: expected action");
  });

  it("fails an entry whose meaning block does not match the adapter-derived meaning", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(
      artifactEntries(fixture, "entries.tampered-meaning.jsonl"),
      verifyOptions(fixture),
    );
    expect(report.entries[2]!.errors).toContain("meaning_mismatch");
  });
});

describe("G6 Savvy policy-mismatch DENY scenario", () => {
  it("bridges a denied Savvy action and its Dirgha decision receipt, verifying offline with the source-action schema included", () => {
    const fixture = buildG6FixturePackage();
    const entries = emitBridgeChain(
      [fixture.savvyRecords[1], fixture.dirghaDecision],
      {
        bridgePrivateKey: fixture.keys.bridge,
        bridgeKeyId: G6_BRIDGE_KEY_ID,
        sourceTrustStore: fixture.sourceTrustStore,
        now: G6_FIXTURE_NOW,
        issuedAt: G6_FIXTURE_NOW,
        nonce: "g6-policy-mismatch",
      },
    );
    const report = verifyBridgeChain(entries, verifyOptions(fixture));
    expect(report.verified).toBe(true);
    expect(report.state).toBe("verified");
    expect(report.counts).toEqual({ total: 2, verified: 2, legacyUnchecked: 0, failed: 0 });

    const actionPayload = entryPayload(entries[0]!);
    expect(actionPayload.source.kind).toBe("action");
    expect(actionPayload.source.record).toEqual(fixture.savvyRecords[1]);
    expect(actionPayload.meaning).toMatchObject({
      domain: "savvy.signed-v1",
      source_kind: "action",
      payload_kind: "click",
      status: "denied",
    });
    expect((actionPayload.source.record.payload as Record<string, unknown>).policy).toBe(
      "deny-click",
    );

    const decisionPayload = entryPayload(entries[1]!);
    expect(decisionPayload.meaning).toMatchObject({
      domain: "dirgha.decision-receipt/1",
      action_id: "savvy:action:1",
      decision: "DENY",
      reason_code: "policy_mismatch",
    });
    expect(decisionPayload.meaning.action_digest).toBe(
      `sha256:${sha256Hex(canonicalizeJcs(fixture.savvyRecords[1]!.payload))}`,
    );
    const decisionRecord = decisionPayload.source.record as Record<string, unknown>;
    expect((decisionRecord.policy as Record<string, unknown>).source_action_schema).toBe(
      "savvy.signed-v1",
    );
    expect(decisionRecord.decision).toBe("DENY");
  });
});

describe("G6 trust store parsing and input validation", () => {
  it("parses both supported source trust store formats", () => {
    const fixture = buildG6FixturePackage();
    const fromEvidence = parseBridgeSourceTrustStore(fixture.sourceTrustStore);
    expect(fromEvidence.keys.map((key) => key.keyId)).toEqual([
      fixture.savvyKeyId,
      G6_DIRGHA_KEY_ID,
    ]);
    const fromSavvy = parseBridgeSourceTrustStore(fixture.savvyTrustStore);
    expect(fromSavvy.keys).toHaveLength(1);
    expect(fromSavvy.keys[0]).toMatchObject({
      keyId: fixture.savvyKeyId,
      algorithm: "Ed25519",
      status: "active",
    });
  });

  it("rejects malformed source trust stores", () => {
    const fixture = buildG6FixturePackage();
    expect(() => parseBridgeSourceTrustStore(null)).toThrow(/must be an object/);
    expect(() => parseBridgeSourceTrustStore({ schema: "other", keys: [] })).toThrow(
      /unsupported source trust store schema/,
    );
    expect(() =>
      parseBridgeSourceTrustStore({ schema: "dirgha.trace-safety-trust-store/v1", keys: [] }),
    ).toThrow(/non-empty array/);
    expect(() =>
      parseBridgeSourceTrustStore({
        schema: "dirgha.trace-safety-trust-store/v1",
        keys: [
          {
            key_id: fixture.savvyKeyId,
            public_key_pem: pem(fixture.keys.savvy),
            status: "active",
          },
          {
            key_id: fixture.savvyKeyId,
            public_key_pem: pem(fixture.keys.wrong),
            status: "active",
          },
        ],
      }),
    ).toThrow(/duplicate trust anchor/);
    expect(() =>
      parseBridgeSourceTrustStore({
        schema: "dirgha.trace-safety-trust-store/v1",
        keys: [
          {
            key_id: "ed25519:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            public_key_pem: pem(fixture.keys.savvy),
            status: "active",
          },
          {
            key_id: "ed25519:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            public_key_pem: pem(fixture.keys.savvy),
            status: "active",
          },
        ],
      }),
    ).toThrow(/duplicate public key material/);
    expect(() =>
      parseBridgeSourceTrustStore({
        schema: "dirgha.trace-safety-trust-store/v1",
        keys: [
          {
            key_id: fixture.savvyKeyId,
            public_key_pem: pem(fixture.keys.savvy),
            status: "unknown",
          },
        ],
      }),
    ).toThrow(/status must be active or revoked/);
    expect(() =>
      parseBridgeSourceTrustStore({
        schema: "dirgha.trace-safety-trust-store/v1",
        keys: [
          {
            key_id: fixture.savvyKeyId,
            public_key_pem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
            status: "active",
          },
        ],
      }),
    ).toThrow(/public key PEM/);
  });

  it("rejects malformed verification inputs", () => {
    const fixture = buildG6FixturePackage();
    expect(() => verifyBridgeChain(fixture.entries)).toThrow(
      /requires a bridge trust store or public key/,
    );
    expect(() =>
      verifyBridgeChain(fixture.entries, {
        bridgeTrustStore: fixture.bridgeTrustStore,
        now: "not-a-time",
      }),
    ).toThrow(/invalid verification time/);
    expect(() =>
      verifyBridgeChain(fixture.entries, { bridgeTrustStore: { schema: "wrong" } }),
    ).toThrow(BridgeInputError);
    expect(() =>
      verifyBridgeChain(fixture.entries, { bridgePublicKey: "not-a-key", now: G6_FIXTURE_NOW }),
    ).toThrow(/invalid bridge public key/);
    const empty = verifyBridgeChain([], verifyOptions(fixture));
    expect(empty.verified).toBe(false);
    expect(empty.state).toBe("failed");
    expect(empty.errors).toEqual(["entries must be a non-empty array"]);
    const malformed = verifyBridgeChain([null], verifyOptions(fixture));
    expect(malformed.verified).toBe(false);
    expect(malformed.entries[0]!.errors).toContain("malformed entry");
  });

  it("rejects malformed emit inputs", () => {
    const fixture = buildG6FixturePackage();
    const options = {
      bridgePrivateKey: fixture.keys.bridge,
      bridgeKeyId: G6_BRIDGE_KEY_ID,
      sourceTrustStore: fixture.sourceTrustStore,
      now: G6_FIXTURE_NOW,
      issuedAt: G6_FIXTURE_NOW,
    };
    expect(() => emitBridgeEntry(fixture.savvyRecords[0], -1, null, options)).toThrow(
      /seq must be a non-negative integer/,
    );
    expect(() => emitBridgeEntry(fixture.savvyRecords[0], 0, "abc", options)).toThrow(
      /prevHash must be null or 64 lowercase hex chars/,
    );
    expect(() =>
      emitBridgeEntry(fixture.savvyRecords[0], 0, null, { ...options, bridgeKeyId: "" }),
    ).toThrow(/bridgeKeyId must be a non-empty string/);
    expect(() =>
      emitBridgeEntry(fixture.savvyRecords[0], 0, null, { ...options, issuedAt: "not-a-time" }),
    ).toThrow(/issuedAt must be an RFC 3339 timestamp/);
    expect(() => emitBridgeChain([], options)).toThrow(/at least one source record is required/);
    expect(() => exportBridgeEntries([])).toThrow(/at least one bridge entry is required/);
    expect(() => parseBridgeEntries("not json")).toThrow(/malformed bridge entry JSON at line 1/);
  });
});

describe("G6 report rendering", () => {
  it("renders an escaped text report with legal_conformance NOT_ASSESSED", () => {
    const fixture = buildG6FixturePackage();
    const report = verifyBridgeChain(fixture.entries, verifyOptions(fixture));
    const text = renderBridgeReportText(report);
    expect(text).toContain("Receipt bridge verification");
    expect(text).toContain("State: legacy-unchecked");
    expect(text).toContain("Verified: false");
    expect(text).toContain("Entries: 5 (verified 3, legacy-unchecked 2, failed 0)");
    expect(text).toContain("Legal conformance: NOT_ASSESSED");
    expect(text).toContain("Trusted time: false");
    expect(text).toContain("state=legacy-unchecked");
    expect(text).toContain(`key=${fixture.savvyKeyId}`);
  });

  it("escapes control characters and markup in report text", () => {
    expect(escapeBridgeReportText("<script>\u0007\n")).toBe(
      "&lt;script&gt;\\u0007\\u000a",
    );
    const report: BridgeVerificationReport = {
      schema: BRIDGE_VERIFICATION_SCHEMA,
      verified: false,
      state: "failed",
      entries: [
        {
          index: 0,
          seq: 0,
          entryHash: null,
          adapter: "savvy.signed-v1",
          adapterVersion: 1,
          sourceFormat: "savvy.signed-v1",
          sourceVersion: "1",
          sourceKind: "action",
          sourceDigest: null,
          sourceDigestMatches: false,
          nativeState: "verified",
          state: "failed",
          keyId: null,
          keyFingerprint: null,
          errors: ["<bad>\u0007"],
        },
      ],
      counts: { total: 1, verified: 0, legacyUnchecked: 0, failed: 1 },
      chain: { ok: false, entries: 1, headHash: null, errors: [] },
      legal_conformance: "NOT_ASSESSED",
      trustedTime: false,
      errors: ["entry[0]: <bad>\u0007"],
    };
    const text = renderBridgeReportText(report);
    expect(text).toContain("errors: &lt;bad&gt;\\u0007");
    expect(text).not.toContain("<bad>");
  });
});

describe("committed G6 fixture regeneration", () => {
  it("writes the G6 fixture tree when DIRGHA_WRITE_G6_FIXTURES=1", async () => {
    if (process.env.DIRGHA_WRITE_G6_FIXTURES !== "1") return;
    await writeG6FixtureTree(FIXTURE_ROOT);
    const fixture = buildG6FixturePackage();
    const written = await readFile(join(FIXTURE_ROOT, "entries.jsonl"), "utf8");
    expect(written).toBe(fixture.files["entries.jsonl"]);
  });
});
