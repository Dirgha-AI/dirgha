/**
 * Deterministic Trace-Safety G6 fixture package for tests and the committed
 * offline fixtures under `src/evidence/fixtures/trace-safety-g6/`.
 *
 * Builds Savvy signed-v1 and legacy hash-only records, a signed and an
 * unsigned Dirgha decision receipt, an Abundance `abundance.order-receipt.v1`
 * order/escrow receipt, the bridge trust stores and the canonical
 * `dirgha.receipt-chain-entry/v1` entries plus negative artifacts. Every key
 * is derived from a fixed test-only 32-byte seed; no private key file is
 * committed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createPublicKey, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { toPrivateKeyObject } from "../../../receipts/index.js";
import { publicKeyRawBytes, signEd25519 } from "../../../receipts/canonical.js";
import { createChainEntry } from "../../../receipts/chain.js";
import { signReceipt as signCanonicalReceipt } from "../../../receipts/receipt.js";
import type { CanonicalReceipt, ChainEntry } from "../../../receipts/schema.js";
import { canonicalizeJcs, publicKeyFingerprint, sha256Hex } from "../../canonical.js";
import {
  createDecisionReceipt,
  signReceipt as signDecisionReceipt,
  type DecisionReceipt,
} from "../../decision-receipt.js";
import {
  BRIDGE_RECEIPT_KIND,
  bridgeSourceDigest,
  emitBridgeChain,
  exportBridgeEntries,
  type BridgePayload,
} from "../../receipt-bridge.js";
import type { ReleaseTrustStore } from "../../release-dossier.js";

export const G6_FIXTURE_NOW = "2026-12-27T00:00:00Z";
export const G6_BRIDGE_KEY_ID = "bridge-signer-2026";
export const G6_DIRGHA_KEY_ID = "dirgha-guard-2026";

export const G6_SEEDS = {
  bridge: 0x81,
  savvy: 0x82,
  dirgha: 0x83,
  wrong: 0x84,
  wrong2: 0x85,
} as const;

export interface G6FixtureKeys {
  bridge: KeyObject;
  savvy: KeyObject;
  dirgha: KeyObject;
  wrong: KeyObject;
  wrong2: KeyObject;
}

export interface G6FixturePackage {
  keys: G6FixtureKeys;
  savvyKeyId: string;
  bridgeTrustStore: ReleaseTrustStore;
  sourceTrustStore: ReleaseTrustStore;
  savvyTrustStore: {
    schema: "dirgha.trace-safety-trust-store/v1";
    keys: Array<{ key_id: string; public_key_pem: string; status: "active" }>;
  };
  wrongBridgeTrustStore: ReleaseTrustStore;
  wrongSourceTrustStore: ReleaseTrustStore;
  savvyRecords: Record<string, unknown>[];
  savvyLegacyRecord: Record<string, unknown>;
  dirghaDecision: DecisionReceipt;
  unsignedDirghaDecision: DecisionReceipt;
  abundanceReceipt: Record<string, unknown>;
  entries: ChainEntry[];
  legacyOnlyEntries: ChainEntry[];
  /** Artifact filename (`entries.tampered-source-signature.jsonl`, ...) -> JSONL text. */
  artifacts: Record<string, string>;
  /** Source filename (`savvy-signed-v1.jsonl`, ...) -> text. */
  sources: Record<string, string>;
  /** Relative path -> file text for the committed fixture tree. */
  files: Record<string, string>;
}

function publicKeyPem(key: KeyObject): string {
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
}

function savvyKeyIdFor(key: KeyObject): string {
  return `ed25519:${sha256Hex(publicKeyRawBytes(key))}`;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Build one Savvy signed-v1 record exactly as `receipt_v1.make_record` does. */
export function makeSavvySignedV1(
  seq: number,
  prev: string,
  kind: string,
  payload: Record<string, unknown>,
  key: KeyObject,
): Record<string, unknown> {
  const keyId = savvyKeyIdFor(key);
  const body = { v: 1, seq, prev, kind, payload };
  const hash = sha256Hex(canonicalizeJcs(body));
  const preimage = Buffer.concat([
    Buffer.from("savvy-receipt-v1\0", "utf8"),
    Buffer.from(canonicalizeJcs({ ...body, hash }), "utf8"),
  ]);
  const value = signEd25519(preimage, key).toString("hex");
  return {
    v: 1,
    seq,
    prev,
    kind,
    payload,
    hash,
    sig: { alg: "Ed25519", key_id: keyId, value },
  };
}

/** Build one Savvy legacy hash-only record (`{seq, prev, kind, payload, hash}`). */
export function makeSavvyLegacy(
  seq: number,
  prev: string,
  kind: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const body = { seq, prev, kind, payload };
  return { ...body, hash: sha256Hex(canonicalizeJcs(body)) };
}

function flipHex(value: string): string {
  const first = value[0] === "0" ? "1" : "0";
  return `${first}${value.slice(1)}`;
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function jsonlText(entries: readonly ChainEntry[]): string {
  return exportBridgeEntries(entries);
}

function rebuildChain(
  entries: readonly ChainEntry[],
  mutate: (payload: Record<string, unknown>, index: number) => void,
  keys: G6FixtureKeys,
  nonceBase: string,
): ChainEntry[] {
  const out: ChainEntry[] = [];
  let prev: string | null = null;
  for (let index = 0; index < entries.length; index += 1) {
    const payload = cloneJson(entries[index]!.receipt.payload);
    mutate(payload, index);
    const receipt = signCanonicalReceipt(payload, keys.bridge, {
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

function singleEntry(
  payload: Record<string, unknown>,
  keys: G6FixtureKeys,
  nonce: string,
  kind: string = BRIDGE_RECEIPT_KIND,
): ChainEntry[] {
  const receipt = signCanonicalReceipt(payload, keys.bridge, {
    keyId: G6_BRIDGE_KEY_ID,
    kind,
    nonce,
    issuedAt: G6_FIXTURE_NOW,
  });
  return [createChainEntry(receipt, 0, null)];
}

function buildAbundanceReceipt(): Record<string, unknown> {
  const digest = (label: string): string => `sha256:${sha256Hex(label)}`;
  return {
    schema: "abundance.order-receipt.v1",
    job_id: "job-g6-escrow-1",
    generated_at: G6_FIXTURE_NOW,
    terms: {
      terms_digest: digest("g6-terms"),
      terms_revision: 1,
      accepted_terms_digest: digest("g6-accepted-terms"),
      bid_id: "bid-g6-1",
      bid_digest: digest("g6-bid"),
    },
    execution: {
      execution_state: "verified",
      deliveries: [
        {
          delivery_id: "delivery-g6-1",
          job_id: "job-g6-escrow-1",
          milestone_id: "milestone-g6-1",
          submitted_by: "worker-g6-1",
          evidence_refs: ["evidence://delivery/g6-1"],
          evidence_digests: [digest("g6-delivery-evidence")],
          execution_receipt_digest: digest("g6-execution-receipt"),
          attestation_refs: [],
          submitted_at: G6_FIXTURE_NOW,
          status: "accepted",
          supersedes_delivery_id: null,
        },
      ],
      verification_results: [
        {
          milestone_id: "milestone-g6-1",
          decision: "accepted",
          verified_by: "verifier-g6-1",
          verified_at: G6_FIXTURE_NOW,
          reasons: null,
          evidence_refs: ["evidence://delivery/g6-1"],
        },
      ],
    },
    financial: {
      funds_state: "released",
      obligations: [],
      operations: [
        {
          operation_id: "operation-g6-1",
          job_id: "job-g6-escrow-1",
          milestone_id: "milestone-g6-1",
          kind: "release",
          status: "succeeded",
          external_state: "confirmed",
          idempotency_key: "idem-g6-1",
          request_digest: digest("g6-release-request"),
          amount_minor: "1000",
          currency: "USD",
          reservation_ref: "reservation-g6-1",
          transaction_refs: ["tx-g6-1"],
          external_ref: "external-g6-1",
          reason_code: null,
          reason: null,
          created_at: G6_FIXTURE_NOW,
          updated_at: G6_FIXTURE_NOW,
        },
      ],
      ledger_transaction_refs: ["tx-g6-1"],
      external_state: "confirmed",
      zero_rake: {
        platform_fee_minor: "0",
        beneficiary_allocations: [],
        third_party_costs: [],
        conservation: {
          accepted_amount_minor: "1000",
          allocated_minor: "1000",
          released_minor: "1000",
          refunded_minor: "0",
          remaining_minor: "0",
        },
      },
      paid: true,
    },
    approvals: [
      {
        approval_id: "approval-g6-1",
        action: "release",
        binding: {
          action: "release",
          job_id: "job-g6-escrow-1",
          milestone_id: "milestone-g6-1",
          amount_minor: "1000",
          currency: "USD",
          beneficiary_ids: ["worker-g6-1"],
          wallet_id: "wallet-g6-1",
          terms_digest: digest("g6-terms"),
          policy_revision: 1,
        },
        input_digest: digest("g6-approval-input"),
        approver_id: "approver-g6-1",
        approver_kind: "human",
        decision: "approve",
        issued_at: G6_FIXTURE_NOW,
        expires_at: "2026-12-28T00:00:00Z",
        nonce: "approval-nonce-g6-1",
        signature: "0x" + "ab".repeat(65),
        recorded_at: G6_FIXTURE_NOW,
        recorded_by: "system",
        consumed_at: G6_FIXTURE_NOW,
        consumed_by_operation: "operation-g6-1",
      },
    ],
    disputes: [],
    events: {
      last_seq: 12,
      chain_head: digest("g6-event-chain-head"),
      chain_valid: true,
    },
  };
}

/** Build the deterministic G6 fixture package in memory. */
export function buildG6FixturePackage(): G6FixturePackage {
  const keys: G6FixtureKeys = {
    bridge: toPrivateKeyObject(Buffer.alloc(32, G6_SEEDS.bridge)),
    savvy: toPrivateKeyObject(Buffer.alloc(32, G6_SEEDS.savvy)),
    dirgha: toPrivateKeyObject(Buffer.alloc(32, G6_SEEDS.dirgha)),
    wrong: toPrivateKeyObject(Buffer.alloc(32, G6_SEEDS.wrong)),
    wrong2: toPrivateKeyObject(Buffer.alloc(32, G6_SEEDS.wrong2)),
  };
  const savvyKeyId = savvyKeyIdFor(keys.savvy);

  const bridgeTrustStore: ReleaseTrustStore = {
    schema: "evidence.trust-store/1",
    keys: [
      {
        keyId: G6_BRIDGE_KEY_ID,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.bridge),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
    ],
  };
  const sourceTrustStore: ReleaseTrustStore = {
    schema: "evidence.trust-store/1",
    keys: [
      {
        keyId: savvyKeyId,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.savvy),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
      {
        keyId: G6_DIRGHA_KEY_ID,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.dirgha),
        status: "active",
        notBefore: "2026-01-01T00:00:00Z",
        notAfter: "2027-01-01T00:00:00Z",
      },
    ],
  };
  const savvyTrustStore = {
    schema: "dirgha.trace-safety-trust-store/v1" as const,
    keys: [
      {
        key_id: savvyKeyId,
        public_key_pem: publicKeyPem(keys.savvy),
        status: "active" as const,
      },
    ],
  };
  const wrongBridgeTrustStore: ReleaseTrustStore = {
    schema: "evidence.trust-store/1",
    keys: [
      {
        keyId: G6_BRIDGE_KEY_ID,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.wrong),
        status: "active",
      },
    ],
  };
  const wrongSourceTrustStore: ReleaseTrustStore = {
    schema: "evidence.trust-store/1",
    keys: [
      {
        keyId: savvyKeyId,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.wrong),
        status: "active",
      },
      {
        keyId: G6_DIRGHA_KEY_ID,
        algorithm: "Ed25519",
        publicKeyPem: publicKeyPem(keys.wrong2),
        status: "active",
      },
    ],
  };

  const savvyRecord0 = makeSavvySignedV1(
    0,
    "GENESIS",
    "action",
    { kind: "click", status: "executed" },
    keys.savvy,
  );
  const savvyRecord1 = makeSavvySignedV1(
    1,
    savvyRecord0.hash as string,
    "action",
    { kind: "click", status: "denied", policy: "deny-click" },
    keys.savvy,
  );
  const savvyRecords = [savvyRecord0, savvyRecord1];
  const savvyLegacyRecord = makeSavvyLegacy(0, "GENESIS", "action", {
    kind: "click",
    status: "executed",
  });

  const dirghaDecision = signDecisionReceipt(
    createDecisionReceipt({
      receiptId: "receipt-g6-deny-1",
      actionId: "savvy:action:1",
      actionDigest: `sha256:${sha256Hex(canonicalizeJcs(savvyRecord1.payload))}`,
      decision: "DENY",
      reasonCode: "policy_mismatch",
      policy: {
        source_action_schema: "savvy.signed-v1",
        rule: "deny-click",
        policy_version: "2026-12-27",
      },
      approvals: [],
      obligations: [],
      evidenceRefs: [
        { type: "savvy.receipt", digest: `sha256:${String(savvyRecord1.hash)}` },
      ],
      outcomeRef: null,
      issuedAt: G6_FIXTURE_NOW,
      issuer: null,
    }),
    keys.dirgha,
    G6_DIRGHA_KEY_ID,
  );
  const unsignedDirghaDecision = createDecisionReceipt({
    receiptId: "receipt-g6-unsigned-1",
    actionId: "savvy:action:0",
    actionDigest: `sha256:${sha256Hex(canonicalizeJcs(savvyRecord0.payload))}`,
    decision: "ALLOW",
    reasonCode: "policy_allow",
    policy: { source_action_schema: "savvy.signed-v1", rule: "allow-click" },
    approvals: [],
    obligations: [],
    evidenceRefs: [],
    outcomeRef: null,
    issuedAt: G6_FIXTURE_NOW,
    issuer: null,
  });

  const abundanceReceipt = buildAbundanceReceipt();

  const emitOptions = {
    bridgePrivateKey: keys.bridge,
    bridgeKeyId: G6_BRIDGE_KEY_ID,
    sourceTrustStore,
    now: G6_FIXTURE_NOW,
    issuedAt: G6_FIXTURE_NOW,
  };
  const entries = emitBridgeChain(
    [savvyRecord0, savvyRecord1, dirghaDecision, abundanceReceipt, savvyLegacyRecord],
    { ...emitOptions, nonce: "g6-fixture-nonce" },
  );
  const legacyOnlyEntries = emitBridgeChain([abundanceReceipt, savvyLegacyRecord], {
    ...emitOptions,
    nonce: "g6-legacy-nonce",
  });

  const artifacts: Record<string, string> = {};
  artifacts["entries.tampered-source-signature.jsonl"] = jsonlText(
    rebuildChain(
      entries,
      (payload, index) => {
        if (index !== 0) return;
        const source = payload.source as { record: Record<string, unknown>; digest: string };
        const sig = source.record.sig as { value: string };
        sig.value = flipHex(sig.value);
        source.digest = bridgeSourceDigest(source.record);
      },
      keys,
      "g6-artifact-source-signature",
    ),
  );
  artifacts["entries.tampered-native-trust.jsonl"] = jsonlText(
    rebuildChain(
      entries,
      (payload, index) => {
        if (index !== 0) return;
        const native = payload.native as { keyFingerprint: string };
        native.keyFingerprint = `key:sha256:${"0".repeat(64)}`;
      },
      keys,
      "g6-artifact-native-trust",
    ),
  );
  artifacts["entries.promoted-legacy.jsonl"] = jsonlText(
    rebuildChain(
      entries,
      (payload, index) => {
        if (index !== 4) return;
        payload.native = {
          state: "verified",
          algorithm: "Ed25519",
          keyId: savvyKeyId,
          keyFingerprint: publicKeyFingerprint(keys.savvy),
          reason: "ok",
        };
      },
      keys,
      "g6-artifact-promoted-legacy",
    ),
  );
  artifacts["entries.tampered-meaning.jsonl"] = jsonlText(
    rebuildChain(
      entries,
      (payload, index) => {
        if (index !== 2) return;
        const meaning = payload.meaning as { decision: string };
        meaning.decision = "ALLOW";
      },
      keys,
      "g6-artifact-meaning",
    ),
  );
  artifacts["entries.tampered-source-digest.jsonl"] = jsonlText(
    rebuildChain(
      entries,
      (payload, index) => {
        if (index !== 0) return;
        const source = payload.source as { digest: string };
        source.digest = `sha256:${"0".repeat(64)}`;
      },
      keys,
      "g6-artifact-source-digest",
    ),
  );
  artifacts["entries.tampered-source-record.jsonl"] = jsonlText(
    rebuildChain(
      entries,
      (payload, index) => {
        if (index !== 0) return;
        const source = payload.source as { record: Record<string, unknown>; digest: string };
        const recordPayload = source.record.payload as Record<string, unknown>;
        recordPayload.status = "denied";
        source.digest = bridgeSourceDigest(source.record);
      },
      keys,
      "g6-artifact-source-record",
    ),
  );
  artifacts["entries.unknown-source-version.jsonl"] = jsonlText(
    rebuildChain(
      entries,
      (payload, index) => {
        if (index !== 0) return;
        const source = payload.source as { version: string };
        source.version = "2";
      },
      keys,
      "g6-artifact-source-version",
    ),
  );
  artifacts["entries.unknown-adapter-version.jsonl"] = jsonlText(
    rebuildChain(
      entries,
      (payload, index) => {
        if (index !== 0) return;
        const adapter = payload.adapter as { version: number };
        adapter.version = 2;
      },
      keys,
      "g6-artifact-adapter-version",
    ),
  );
  artifacts["entries.wrong-source-kind.jsonl"] = jsonlText(
    rebuildChain(
      entries,
      (payload, index) => {
        if (index !== 0) return;
        const source = payload.source as { kind: string };
        source.kind = "note";
      },
      keys,
      "g6-artifact-source-kind",
    ),
  );
  {
    const tamperedReceipt = cloneJson(entries[0]!.receipt) as CanonicalReceipt;
    tamperedReceipt.signature = flipHex(tamperedReceipt.signature);
    const rebuilt: ChainEntry[] = [];
    let prev: string | null = null;
    for (let index = 0; index < entries.length; index += 1) {
      const receipt = index === 0 ? tamperedReceipt : entries[index]!.receipt;
      const entry = createChainEntry(receipt, index, prev);
      rebuilt.push(entry);
      prev = entry.entry_hash;
    }
    artifacts["entries.tampered-canonical-signature.jsonl"] = jsonlText(rebuilt);
  }
  artifacts["entries.reordered.jsonl"] = jsonlText([
    entries[1]!,
    entries[0]!,
    ...entries.slice(2),
  ]);
  artifacts["entries.wrong-kind.jsonl"] = jsonlText(
    singleEntry(cloneJson(entries[0]!.receipt.payload), keys, "g6-artifact-kind", "decision"),
  );
  artifacts["entries.tampered-payload-schema.jsonl"] = jsonlText(
    singleEntry(
      { ...cloneJson(entries[0]!.receipt.payload), schema: "evidence.bridge-payload/2" },
      keys,
      "g6-artifact-payload-schema",
    ),
  );
  artifacts["entries.unknown-adapter.jsonl"] = jsonlText(
    singleEntry(
      {
        ...cloneJson(entries[0]!.receipt.payload),
        adapter: { id: "unknown.adapter", version: 1 },
      },
      keys,
      "g6-artifact-adapter",
    ),
  );
  artifacts["entries.unknown-source-format.jsonl"] = jsonlText(
    singleEntry(
      (() => {
        const payload = cloneJson(entries[0]!.receipt.payload) as unknown as BridgePayload;
        return {
          ...payload,
          source: { ...payload.source, format: "unknown.format" },
        } as unknown as Record<string, unknown>;
      })(),
      keys,
      "g6-artifact-source-format",
    ),
  );

  const sources: Record<string, string> = {};
  sources["savvy-signed-v1.jsonl"] = `${savvyRecords
    .map((record) => canonicalizeJcs(record))
    .join("\n")}\n`;
  sources["savvy-legacy.jsonl"] = `${canonicalizeJcs(savvyLegacyRecord)}\n`;
  sources["dirgha-decision.json"] = jsonText(dirghaDecision);
  sources["dirgha-decision-unsigned.json"] = jsonText(unsignedDirghaDecision);
  sources["abundance-order-receipt.json"] = jsonText(abundanceReceipt);
  sources["savvy-v2.jsonl"] = `${canonicalizeJcs({
    ...savvyRecord0,
    v: 2,
  })}\n`;
  sources["dirgha-v2.json"] = jsonText({
    ...dirghaDecision,
    schema: "dirgha.decision-receipt/2",
  });
  sources["abundance-v2.json"] = jsonText({
    ...abundanceReceipt,
    schema: "abundance.order-receipt.v2",
  });
  sources["savvy-forbidden.jsonl"] = `${canonicalizeJcs(
    makeSavvySignedV1(0, "GENESIS", "action", { token: "not-allowed" }, keys.savvy),
  )}\n`;

  const files: Record<string, string> = {
    "bridge-trust-store.json": jsonText(bridgeTrustStore),
    "source-trust-store.json": jsonText(sourceTrustStore),
    "savvy-test-trust.json": jsonText(savvyTrustStore),
    "wrong-bridge-trust-store.json": jsonText(wrongBridgeTrustStore),
    "wrong-source-trust-store.json": jsonText(wrongSourceTrustStore),
    "entries.jsonl": jsonlText(entries),
    "entries.legacy-only.jsonl": jsonlText(legacyOnlyEntries),
  };
  for (const [name, content] of Object.entries(artifacts)) {
    files[`artifacts/${name}`] = content;
  }
  for (const [name, content] of Object.entries(sources)) {
    files[`sources/${name}`] = content;
  }

  return {
    keys,
    savvyKeyId,
    bridgeTrustStore,
    sourceTrustStore,
    savvyTrustStore,
    wrongBridgeTrustStore,
    wrongSourceTrustStore,
    savvyRecords,
    savvyLegacyRecord,
    dirghaDecision,
    unsignedDirghaDecision,
    abundanceReceipt,
    entries,
    legacyOnlyEntries,
    artifacts,
    sources,
    files,
  };
}

/** Write the committed G6 fixture tree (does not touch the copied research Savvy vector). */
export async function writeG6FixtureTree(root: string): Promise<G6FixturePackage> {
  const fixture = buildG6FixturePackage();
  for (const [relativePath, content] of Object.entries(fixture.files)) {
    const target = join(root, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
  return fixture;
}
