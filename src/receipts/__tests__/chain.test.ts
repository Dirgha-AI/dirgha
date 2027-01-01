/**
 * Hash-chain, Merkle checkpoint, truncation/reorder and anchor-hook tests.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  MerkleTree,
  TrustStore,
  buildConsistencyProof,
  buildInclusionProof,
  canonicalizeJcs,
  createCheckpoint,
  createReceiptChain,
  createSignedCheckpoint,
  entryLeafBytes,
  publishCheckpointAnchor,
  signCheckpoint,
  publicKeyRawBytes,
  signReceipt,
  toPrivateKeyObject,
  toPublicKeyObject,
  verifyChain,
  verifyCheckpoint,
  verifyCheckpointChain,
  verifyConsistencyProofBundle,
  verifyInclusionProofBundle,
  verifyLedger,
  type CanonicalReceipt,
  type ChainEntry,
} from "../index.js";

const KEY_SEED = Buffer.alloc(32, 0x11);
const privateKey = toPrivateKeyObject(KEY_SEED);
const publicKey = toPublicKeyObject(privateKey);
const issuedAt = "2026-12-19T00:00:00Z";

function trust(): TrustStore {
  const store = new TrustStore();
  store.addKey("ledger-2026-01", publicKeyRawBytes(publicKey));
  return store;
}

function makeReceipts(count: number): CanonicalReceipt[] {
  return Array.from({ length: count }, (_, index) =>
    signReceipt(
      { action_id: `act-${index}`, seq: index },
      privateKey,
      {
        keyId: "ledger-2026-01",
        kind: "decision",
        nonce: `nonce-${String(index).padStart(12, "0")}`,
        issuedAt,
      },
    ),
  );
}

function makeLedger(count = 3) {
  const receipts = makeReceipts(count);
  const entries = createReceiptChain(receipts);
  const checkpoint = createSignedCheckpoint(entries, privateKey, {
    keyId: "ledger-2026-01",
    epoch: 1,
    issuedAt,
  });
  return { receipts, entries, checkpoint };
}

describe("receipt hash chain and Merkle checkpoints", () => {
  it("creates and verifies a hash-chained ledger offline", () => {
    const { entries, checkpoint } = makeLedger();
    expect(entries.map((entry) => entry.seq)).toEqual([0, 1, 2]);
    expect(entries[0]!.prev_hash).toBeNull();
    expect(entries[1]!.prev_hash).toBe(entries[0]!.entry_hash);
    expect(entries[2]!.prev_hash).toBe(entries[1]!.entry_hash);

    const options = { keyResolver: trust().resolver() };
    const chain = verifyChain(entries, options);
    expect(chain).toMatchObject({ ok: true, verified: 3, state: "verified" });

    const checkpointResult = verifyCheckpoint(checkpoint, options);
    expect(checkpointResult).toMatchObject({
      ok: true,
      reason: "ok",
      key_id: "ledger-2026-01",
      trust: "ed25519-verified",
      state: "verified",
      tree_size: 3,
    });

    const ledger = verifyLedger(entries, { ...options, checkpoint });
    expect(ledger).toMatchObject({
      ok: true,
      verified: 3,
      total: 3,
      truncated: false,
      state: "verified",
    });
    expect(ledger.errors).toEqual([]);
  });

  it("detects tampered receipts, tampered entry hashes and reordering", () => {
    const { entries, checkpoint } = makeLedger();
    const options = { keyResolver: trust().resolver() };

    const tamperedReceipt = structuredClone(entries) as ChainEntry[];
    (tamperedReceipt[1]!.receipt.payload as Record<string, unknown>).decision = "DENY";
    expect(verifyChain(tamperedReceipt, options).ok).toBe(false);
    expect(verifyLedger(tamperedReceipt, { ...options, checkpoint }).ok).toBe(false);

    const tamperedHash = structuredClone(entries) as ChainEntry[];
    tamperedHash[1]!.entry_hash = "0".repeat(64);
    const hashResult = verifyChain(tamperedHash, options);
    expect(hashResult.ok).toBe(false);
    expect(hashResult.errors.join(" ")).toContain("entry_hash mismatch");

    const reordered = [entries[0]!, entries[2]!, entries[1]!];
    const reorderResult = verifyChain(reordered, options);
    expect(reorderResult.ok).toBe(false);
    expect(reorderResult.errors.join(" ")).toContain("sequence mismatch");

    const droppedMiddle = [entries[0]!, entries[2]!];
    expect(verifyChain(droppedMiddle, options).ok).toBe(false);
  });

  it("detects prefix truncation only when a checkpoint covers the prefix", () => {
    const { entries, checkpoint } = makeLedger();
    const options = { keyResolver: trust().resolver() };
    const truncated = entries.slice(0, 2);

    // The shorter chain is internally valid...
    expect(verifyChain(truncated, options).ok).toBe(true);
    // ...but the signed checkpoint proves entries existed past the tail.
    const result = verifyLedger(truncated, { ...options, checkpoint });
    expect(result.ok).toBe(false);
    expect(result.truncated).toBe(true);
    expect(result.errors.join(" ")).toContain("truncated: checkpoint covers 3 entries");
  });

  it("F-1: rejects entries appended past the signed checkpoint tree size", () => {
    const { entries, checkpoint } = makeLedger(3);
    const extra = signReceipt({ action_id: "act-extra" }, privateKey, {
      keyId: "ledger-2026-01",
      kind: "decision",
      nonce: "nonce-extra-0000000001",
      issuedAt,
    });
    const rebuilt = createReceiptChain([
      ...entries.map((entry) => entry.receipt),
      extra,
    ]);
    const result = verifyLedger(rebuilt, {
      keyResolver: trust().resolver(),
      checkpoint,
    });
    expect(result.ok).toBe(false);
    expect(result.state).toBe("failed");
    expect(result.truncated).toBe(false);
    expect(result.errors.join(" ")).toContain("total_exceeds_tree_size");
  });

  it("F-1: rejects a replayed receipt nonce in a chain", () => {
    const { receipts } = makeLedger(3);
    const replayed = createReceiptChain([...receipts, receipts[0]!]);
    const result = verifyChain(replayed, { keyResolver: trust().resolver() });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("duplicate_receipt");
    expect(result.errors.join(" ")).toContain("nonce");
  });

  it("F-1: rejects a duplicate chain sequence number as duplicate_receipt", () => {
    const { entries } = makeLedger(2);
    const result = verifyChain([entries[0]!, entries[0]!], {
      keyResolver: trust().resolver(),
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("duplicate_receipt");
    expect(result.errors.join(" ")).toContain("sequence");
  });

  it("F-2: reports truncation_unchecked when no checkpoint covers the ledger", () => {
    const { entries, checkpoint } = makeLedger(3);
    const options = { keyResolver: trust().resolver() };

    const unchecked = verifyLedger(entries.slice(0, 2), options);
    expect(unchecked).toMatchObject({
      ok: true,
      state: "verified",
      truncation_unchecked: true,
    });

    const checked = verifyLedger(entries, { ...options, checkpoint });
    expect(checked).toMatchObject({ ok: true, truncation_unchecked: false });
  });

  it("rejects checkpoint tampering, revocation, bad roots and broken checkpoint chains", () => {
    const { entries, checkpoint } = makeLedger();
    const options = { keyResolver: trust().resolver() };

    const badRoot = { ...checkpoint, merkle_root: "0".repeat(64) };
    expect(verifyCheckpoint(badRoot, options).reason).toBe("signature_invalid");

    const unsignedWrongRoot = {
      ...createCheckpoint(entries, {
        keyId: "ledger-2026-01",
        epoch: 1,
        issuedAt,
      }),
      merkle_root: "0".repeat(64),
    };
    const wrongRootSigned = signCheckpoint(unsignedWrongRoot, privateKey);
    const rootResult = verifyLedger(entries, {
      ...options,
      checkpoint: wrongRootSigned,
    });
    expect(rootResult.ok).toBe(false);
    expect(rootResult.checkpoint?.ok).toBe(true);
    expect(rootResult.errors.join(" ")).toContain("checkpoint merkle_root mismatch");

    const revoked = trust();
    revoked.revoke("ledger-2026-01", { reason: "test" });
    expect(verifyCheckpoint(checkpoint, { keyResolver: revoked.resolver() }).reason).toBe(
      "key_revoked",
    );

    const next = createSignedCheckpoint(entries, privateKey, {
      keyId: "ledger-2026-01",
      epoch: 2,
      issuedAt: "2026-12-19T01:00:00Z",
      previousCheckpoint: checkpoint,
    });
    expect(
      verifyCheckpointChain([checkpoint, next], options),
    ).toMatchObject({ ok: true, verified: 2, state: "verified" });

    const brokenLink = { ...next, previous_checkpoint_sha256: "0".repeat(64) };
    expect(verifyCheckpointChain([checkpoint, brokenLink], options).ok).toBe(false);
  });

  it("builds and verifies inclusion and consistency proof bundles", () => {
    const { entries, checkpoint } = makeLedger(5);
    for (let index = 0; index < entries.length; index += 1) {
      const bundle = buildInclusionProof(entries, index);
      expect(bundle.tree_size).toBe(5);
      expect(bundle.root_hex).toBe(checkpoint.merkle_root);
      expect(verifyInclusionProofBundle(bundle, checkpoint.merkle_root)).toBe(true);
      expect(verifyInclusionProofBundle({ ...bundle, leaf_hex: "00" }, checkpoint.merkle_root)).toBe(
        false,
      );
      expect(verifyInclusionProofBundle(bundle, "0".repeat(64))).toBe(false);
    }
    const consistency = buildConsistencyProof(entries, 2);
    const expected = {
      firstSize: 2,
      secondSize: entries.length,
      firstRootHex: new MerkleTree(entries.slice(0, 2).map(entryLeafBytes)).rootHex(),
      secondRootHex: checkpoint.merkle_root,
    };
    expect(verifyConsistencyProofBundle(consistency, expected)).toBe(true);
    expect(verifyConsistencyProofBundle({ ...consistency, proof: [] }, expected)).toBe(false);
    expect(verifyConsistencyProofBundle({ ...consistency, second_size: 4 }, expected)).toBe(false);
    expect(
      verifyConsistencyProofBundle({ ...consistency, second_root_hex: "0".repeat(64) }, expected),
    ).toBe(false);
    expect(
      verifyConsistencyProofBundle(consistency, { ...expected, secondRootHex: "0".repeat(64) }),
    ).toBe(false);
    expect(verifyConsistencyProofBundle(consistency, undefined as never)).toBe(false);
  });

  it("rejects a consistency bundle whose claimed size does not match the signed checkpoint (CR-01)", () => {
    const { entries, checkpoint } = makeLedger(11);
    const firstRoot = new MerkleTree(entries.slice(0, 5).map(entryLeafBytes)).rootHex();
    const root10 = new MerkleTree(entries.slice(0, 10).map(entryLeafBytes)).rootHex();
    const root11 = checkpoint.merkle_root;
    const bundle = buildConsistencyProof(entries, 5);
    expect(bundle.second_size).toBe(11);
    expect(bundle.second_root_hex).toBe(root11);

    // A proof for (5, 11) relabelled as (5, 10) with the 11-leaf root.
    const forged = { ...bundle, second_size: 10 };
    // Expected values from the signed checkpoints for sizes 5 and 10.
    expect(
      verifyConsistencyProofBundle(forged, {
        firstSize: 5,
        secondSize: 10,
        firstRootHex: firstRoot,
        secondRootHex: root10,
      }),
    ).toBe(false);
    // Expected values from the signed checkpoint for size 11 reject the claim.
    expect(
      verifyConsistencyProofBundle(forged, {
        firstSize: 5,
        secondSize: 11,
        firstRootHex: firstRoot,
        secondRootHex: root11,
      }),
    ).toBe(false);
    // Missing expectation fails closed.
    expect(verifyConsistencyProofBundle(forged as never)).toBe(false);
    // The honest bundle verifies against the signed-checkpoint expectation.
    expect(
      verifyConsistencyProofBundle(bundle, {
        firstSize: 5,
        secondSize: 11,
        firstRootHex: firstRoot,
        secondRootHex: root11,
      }),
    ).toBe(true);
  });

  it("verifies optional anchors and runs the anchor hook", async () => {
    const { entries } = makeLedger();
    const anchored = createSignedCheckpoint(entries, privateKey, {
      keyId: "ledger-2026-01",
      epoch: 1,
      issuedAt,
      anchor: { scheme: "witness", reference: "anchor-1" },
    });
    const options = { keyResolver: trust().resolver() };
    const verified = verifyLedger(entries, {
      ...options,
      checkpoint: anchored,
      anchorVerifier: (_checkpoint, anchor) => anchor.reference === "anchor-1",
    });
    expect(verified.ok).toBe(true);
    expect(verified.anchor).toEqual({ present: true, verified: true });

    const rejected = verifyLedger(entries, {
      ...options,
      checkpoint: anchored,
      anchorVerifier: () => false,
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.errors.join(" ")).toContain("anchor verification failed");

    let seen = "";
    const published = await publishCheckpointAnchor(anchored, async (checkpoint) => {
      seen = checkpoint.merkle_root;
      return { scheme: "witness", reference: "published-1" };
    });
    expect(seen).toBe(anchored.merkle_root);
    expect(published.anchor?.reference).toBe("published-1");
    expect(published.checkpoint_sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects non-canonical receipts inside chain entries", () => {
    const { entries } = makeLedger(1);
    const legacy = {
      schema: "dirgha.decision-receipt/1",
      actionId: "act-1",
      decision: "ALLOW",
      signature: null,
    };
    const bad = [{ ...entries[0]!, receipt: legacy }];
    const result = verifyChain(bad, { keyResolver: trust().resolver() });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("not canonical");
    expect(canonicalizeJcs(bad[0])).toContain("dirgha.decision-receipt/1");
  });
});
