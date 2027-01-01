/**
 * Cross-language receipt chain + Merkle checkpoint conformance corpus.
 *
 * `src/receipts/vectors/receipt-chain-v1.json` is built by this file from a
 * test-only seed and consumed by both this suite and
 * `crates/dirgha-core/tests/receipt_chain_vectors.rs`. It freezes:
 *
 * - hash-chain verification verdicts (valid, tampered payload, broken
 *   `prev_hash`, reordered, duplicated, truncated prefix, malformed entry,
 *   non-canonical receipt) with byte-identical error strings;
 * - RFC 6962 roots for 1/2/3/5 leaves and every inclusion/consistency proof;
 * - the odd-leaf rule: the tree splits at the largest power of two below `n`
 *   and never duplicates the trailing leaf (the Bitcoin-style root is stored
 *   as a counterexample);
 * - signed checkpoint verdicts (valid, tampered root, wrong key, unknown key,
 *   revoked key, malformed shape), checkpoint-chain links (digest, epoch,
 *   tree-size) and ledger truncation / tail-beyond-checkpoint / root binding.
 *
 * Regenerate with:
 *   GEN_RECEIPT_CHAIN_VECTORS=1 npx vitest run \
 *     src/receipts/__tests__/chain-vectors.test.ts \
 *     --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EMPTY_ROOT,
  MerkleTree,
  TrustStore,
  createCheckpoint,
  createChainEntry,
  createReceiptChain,
  createSignedCheckpoint,
  entryLeafBytes,
  proofToHex,
  publicKeyRawBytes,
  sha256Hex,
  signCheckpoint,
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
  type ReceiptCheckpoint,
  type ReceiptKeyResolver,
} from "../index.js";

const VECTOR_PATH = resolve(process.cwd(), "src/receipts/vectors/receipt-chain-v1.json");
const REGENERATE = process.env.GEN_RECEIPT_CHAIN_VECTORS === "1";
const CLOCK = "2026-12-22T00:00:00Z";
const ISSUED_AT = "2026-12-19T00:00:00Z";
const SEED = 0x71;
const REVOKED_SEED = 0x72;
const KEY_ID = "chain-key";
const REVOKED_KEY_ID = "chain-key-revoked";

const privateKey = toPrivateKeyObject(Buffer.alloc(32, SEED));
const publicKey = toPublicKeyObject(privateKey);
const revokedPrivateKey = toPrivateKeyObject(Buffer.alloc(32, REVOKED_SEED));
const revokedPublicKey = toPublicKeyObject(revokedPrivateKey);

const trustStore = {
  schema: "dirgha.trust-store/v1",
  keys: [
    {
      key_id: KEY_ID,
      algorithm: "Ed25519",
      public_key: publicKeyRawBytes(publicKey).toString("base64"),
      status: "active",
    },
    {
      key_id: REVOKED_KEY_ID,
      algorithm: "Ed25519",
      public_key: publicKeyRawBytes(revokedPublicKey).toString("base64"),
      status: "revoked",
    },
  ],
};
const resolver: ReceiptKeyResolver = TrustStore.fromDict(trustStore).resolver();

function receipt(index: number): CanonicalReceipt {
  return signReceipt(
    { action_id: `act-${index}`, seq: index, decision: "ALLOW" },
    privateKey,
    {
      keyId: KEY_ID,
      kind: "decision",
      nonce: `nonce-${String(index).padStart(12, "0")}`,
      issuedAt: ISSUED_AT,
    },
  );
}

const receipts = Array.from({ length: 5 }, (_, index) => receipt(index));
const entries3 = createReceiptChain(receipts.slice(0, 3));
const entries5 = createReceiptChain(receipts);

const checkpoint1 = createSignedCheckpoint(entries3, privateKey, {
  keyId: KEY_ID,
  epoch: 1,
  issuedAt: ISSUED_AT,
});
const checkpoint2 = createSignedCheckpoint(entries5, privateKey, {
  keyId: KEY_ID,
  epoch: 2,
  issuedAt: "2026-12-19T01:00:00Z",
  previousCheckpoint: checkpoint1,
});

function clone<T>(value: T): T {
  return structuredClone(value);
}

function chainExpected(result: ReturnType<typeof verifyChain>) {
  return { ok: result.ok, verified: result.verified, state: result.state, errors: result.errors };
}

function checkpointExpected(result: ReturnType<typeof verifyCheckpoint>) {
  return {
    ok: result.ok,
    reason: result.reason,
    ...(result.key_id !== undefined ? { key_id: result.key_id } : {}),
    ...(result.tree_size !== undefined ? { tree_size: result.tree_size } : {}),
  };
}

function ledgerExpected(result: ReturnType<typeof verifyLedger>) {
  return {
    ok: result.ok,
    verified: result.verified,
    total: result.total,
    truncated: result.truncated,
    truncation_unchecked: result.truncation_unchecked,
    state: result.state,
    errors: result.errors,
    ...(result.anchor !== undefined ? { anchor: result.anchor } : {}),
  };
}

/** Bitcoin-style duplicate-odd-leaf root, the rule this tree does NOT use. */
function duplicatedOddLeafRoot(leaves: readonly Buffer[]): string {
  let level = leaves.map((leaf) =>
    createHash("sha256").update(Buffer.from([0x00])).update(leaf).digest(),
  );
  if (level.length === 0) return EMPTY_ROOT.toString("hex");
  while (level.length > 1) {
    if (level.length % 2 === 1) level = [...level, level[level.length - 1]!];
    const next: Buffer[] = [];
    for (let index = 0; index < level.length; index += 2) {
      next.push(
        createHash("sha256")
          .update(Buffer.from([0x01]))
          .update(level[index]!)
          .update(level[index + 1]!)
          .digest(),
      );
    }
    level = next;
  }
  return level[0]!.toString("hex");
}

function chainCases() {
  const cases: Array<{ name: string; entries: unknown[]; expected: ReturnType<typeof chainExpected> }> = [];
  const add = (name: string, entries: unknown[]) =>
    cases.push({ name, entries, expected: chainExpected(verifyChain(entries, { keyResolver: resolver })) });

  add("valid_chain_3", entries3);
  add("empty_chain", []);
  add("truncated_prefix_is_internally_valid", entries3.slice(0, 2));

  const tamperedPayload = clone(entries3) as ChainEntry[];
  (tamperedPayload[1]!.receipt.payload as Record<string, unknown>).decision = "DENY";
  add("tampered_payload", tamperedPayload);

  const brokenPrev = clone(entries3) as ChainEntry[];
  brokenPrev[2]!.prev_hash = "0".repeat(64);
  add("broken_prev_link", brokenPrev);

  add("reordered_entries", [entries3[0]!, entries3[2]!, entries3[1]!]);
  add("duplicate_entry", [entries3[0]!, entries3[0]!]);
  add("dropped_middle_entry", [entries3[0]!, entries3[2]!]);

  const tamperedHash = clone(entries3) as ChainEntry[];
  tamperedHash[1]!.entry_hash = "0".repeat(64);
  add("tampered_entry_hash", tamperedHash);

  const invalidHash = clone(entries3) as ChainEntry[];
  invalidHash[1]!.entry_hash = "zz";
  add("invalid_entry_hash", invalidHash);

  const legacy = {
    schema: "dirgha.decision-receipt/1",
    actionId: "act-legacy",
    decision: "ALLOW",
    signature: null,
  };
  add("non_canonical_receipt", [createChainEntry(legacy as unknown as CanonicalReceipt, 0, null)]);

  add("malformed_entry", [42, entries3[1]!]);
  return cases;
}

function checkpointCases() {
  const add = (name: string, checkpoint: unknown) => ({
    name,
    checkpoint,
    expected: checkpointExpected(verifyCheckpoint(checkpoint, { keyResolver: resolver })),
  });
  const badRoot = { ...checkpoint1, merkle_root: "0".repeat(64) };
  const unsignedWrongRoot = {
    ...createCheckpoint(entries3, { keyId: KEY_ID, epoch: 1, issuedAt: ISSUED_AT }),
    merkle_root: "0".repeat(64),
  };
  const revokedSigned = createSignedCheckpoint(entries3, revokedPrivateKey, {
    keyId: REVOKED_KEY_ID,
    epoch: 1,
    issuedAt: ISSUED_AT,
  });
  return [
    add("valid_checkpoint", checkpoint1),
    add("tampered_merkle_root", badRoot),
    add("unsigned_wrong_root_signed", signCheckpoint(unsignedWrongRoot, privateKey)),
    add("unsupported_schema", { ...checkpoint1, schema: "dirgha.receipt-checkpoint/v2" }),
    add("unsupported_algorithm", { ...checkpoint1, algorithm: "ML-DSA-44" }),
    add("extra_field", { ...checkpoint1, extra: true }),
    add("unknown_key_id", { ...checkpoint1, key_id: "absent-key" }),
    add("revoked_key", revokedSigned),
    add("bad_signature_encoding", { ...checkpoint1, signature: "not-base64" }),
    add("malformed_checkpoint", [checkpoint1]),
  ];
}

function checkpointChainCases() {
  const add = (name: string, checkpoints: unknown[]) => {
    const result = verifyCheckpointChain(checkpoints, { keyResolver: resolver });
    return { name, checkpoints, expected: chainExpected(result) };
  };
  const brokenLink = { ...checkpoint2, previous_checkpoint_sha256: "0".repeat(64) };
  const sameEpoch = createSignedCheckpoint(entries5, privateKey, {
    keyId: KEY_ID,
    epoch: 1,
    issuedAt: "2026-12-19T02:00:00Z",
    previousCheckpoint: checkpoint1,
  });
  const shrank = createSignedCheckpoint(entries3.slice(0, 2), privateKey, {
    keyId: KEY_ID,
    epoch: 2,
    issuedAt: "2026-12-19T03:00:00Z",
    previousCheckpoint: checkpoint1,
  });
  return [
    add("valid_chain", [checkpoint1, checkpoint2]),
    add("broken_link", [checkpoint1, brokenLink]),
    add("epoch_not_increasing", [checkpoint1, sameEpoch]),
    add("tree_size_shrank", [checkpoint1, shrank]),
    add("first_invalid_resets_link", [badRootOr(checkpoint1), checkpoint2]),
  ];
}

/** A checkpoint with a tampered root (its signature no longer verifies). */
function badRootOr(checkpoint: ReceiptCheckpoint): unknown {
  return { ...checkpoint, merkle_root: "0".repeat(64) };
}

function ledgerCases() {
  const add = (name: string, entries: unknown[], checkpoint?: unknown) => ({
    name,
    entries,
    ...(checkpoint !== undefined ? { checkpoint } : {}),
    expected: ledgerExpected(
      verifyLedger(entries, { keyResolver: resolver, checkpoint: checkpoint as ReceiptCheckpoint }),
    ),
  });
  const wrongRoot = signCheckpoint(
    {
      ...createCheckpoint(entries3, { keyId: KEY_ID, epoch: 1, issuedAt: ISSUED_AT }),
      merkle_root: "0".repeat(64),
    },
    privateKey,
  );
  const anchored = createSignedCheckpoint(entries3, privateKey, {
    keyId: KEY_ID,
    epoch: 1,
    issuedAt: ISSUED_AT,
    anchor: { scheme: "witness", reference: "anchor-1" },
  });
  const tail = createReceiptChain([...receipts.slice(0, 3), receipts[0]!]);
  return [
    add("valid_ledger", entries3, checkpoint1),
    add("truncated_prefix", entries3.slice(0, 2), checkpoint1),
    add("tail_beyond_checkpoint", tail, checkpoint1),
    add("wrong_signed_root", entries3, wrongRoot),
    add("anchor_present", entries3, anchored),
    add("missing_checkpoint", entries3),
  ];
}

function merkleTrees() {
  const sizes = [1, 2, 3, 5];
  return {
    empty_root_hex: EMPTY_ROOT.toString("hex"),
    trees: sizes.map((size) => {
      const leaves = entries5.slice(0, size).map(entryLeafBytes);
      const tree = new MerkleTree(leaves);
      return {
        size,
        leaves_hex: leaves.map((leaf) => leaf.toString("hex")),
        root_hex: tree.rootHex(),
        inclusion: Array.from({ length: size }, (_, index) => ({
          index,
          proof: proofToHex(tree.inclusionProof(index)),
        })),
        consistency: Array.from({ length: Math.max(size - 1, 0) }, (_, offset) => {
          const first = offset + 1;
          return { first_size: first, proof: proofToHex(tree.consistencyProof(first)) };
        }),
      };
    }),
    duplicated_odd_leaf_root_hex: {
      "3": duplicatedOddLeafRoot(entries5.slice(0, 3).map(entryLeafBytes)),
      "5": duplicatedOddLeafRoot(entries5.slice(0, 5).map(entryLeafBytes)),
    },
  };
}

function buildCorpus() {
  return {
    schema: "dirgha.receipt-chain-vectors/v1",
    clock: CLOCK,
    trust_store: trustStore,
    receipts: Object.fromEntries(receipts.map((value, index) => [`r${index}`, value])),
    entries3: entries3 as unknown[],
    entries5: entries5 as unknown[],
    checkpoint1,
    checkpoint2,
    cases: {
      chain: chainCases(),
      checkpoint: checkpointCases(),
      checkpoint_chain: checkpointChainCases(),
      ledger: ledgerCases(),
    },
    merkle: merkleTrees(),
  };
}

const built = buildCorpus();
if (REGENERATE) {
  writeFileSync(VECTOR_PATH, `${JSON.stringify(built, null, 2)}\n`);
}
type Corpus = ReturnType<typeof buildCorpus>;
const vectors = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as Corpus;

describe("receipt chain vectors", () => {
  it("is the deterministic output of this generator", () => {
    expect(vectors).toEqual(built);
  });

  it("freezes byte-identical chain verdicts and error strings", () => {
    expect(vectors.cases.chain.length).toBeGreaterThanOrEqual(12);
    for (const entry of vectors.cases.chain) {
      const result = verifyChain(entry.entries, { keyResolver: resolver });
      expect(chainExpected(result), entry.name).toEqual(entry.expected);
    }
    const broken = vectors.cases.chain.find((entry) => entry.name === "broken_prev_link")!;
    expect(broken.expected.errors).toContain("entry[2]: prev_hash mismatch");
  });

  it("freezes checkpoint verdicts with TS reason names", () => {
    for (const entry of vectors.cases.checkpoint) {
      const result = verifyCheckpoint(entry.checkpoint, { keyResolver: resolver });
      expect(checkpointExpected(result), entry.name).toEqual(entry.expected);
    }
  });

  it("freezes checkpoint-chain link semantics", () => {
    for (const entry of vectors.cases.checkpoint_chain) {
      const result = verifyCheckpointChain(entry.checkpoints, { keyResolver: resolver });
      expect(chainExpected(result), entry.name).toEqual(entry.expected);
    }
  });

  it("freezes ledger truncation and tail-beyond-checkpoint semantics", () => {
    const truncated = vectors.cases.ledger.find((entry) => entry.name === "truncated_prefix")!;
    expect(truncated.expected.truncated).toBe(true);
    expect(truncated.expected.errors.join(" ")).toContain(
      "truncated: checkpoint covers 3 entries but only 2 are present",
    );
    const tail = vectors.cases.ledger.find((entry) => entry.name === "tail_beyond_checkpoint")!;
    expect(tail.expected.errors.join(" ")).toContain("duplicate_receipt");
    expect(tail.expected.errors.join(" ")).toContain("total_exceeds_tree_size");
    const missing = vectors.cases.ledger.find((entry) => entry.name === "missing_checkpoint")!;
    expect(missing.expected.truncation_unchecked).toBe(true);
    for (const entry of vectors.cases.ledger) {
      const result = verifyLedger(entry.entries, {
        keyResolver: resolver,
        checkpoint: entry.checkpoint as ReceiptCheckpoint | undefined,
      });
      expect(ledgerExpected(result), entry.name).toEqual(entry.expected);
    }
  });

  it("pins RFC 6962 roots and proves the odd-leaf rule is not duplication", () => {
    expect(vectors.merkle.trees.map((tree) => tree.size)).toEqual([1, 2, 3, 5]);
    for (const tree of vectors.merkle.trees) {
      const leaves = tree.leaves_hex.map((leaf) => Buffer.from(leaf, "hex"));
      expect(new MerkleTree(leaves).rootHex(), `size ${tree.size}`).toBe(tree.root_hex);
      for (const inclusion of tree.inclusion) {
        const bundle = {
          kind: "inclusion" as const,
          tree_size: tree.size,
          index: inclusion.index,
          leaf_hex: tree.leaves_hex[inclusion.index]!,
          root_hex: tree.root_hex,
          proof: inclusion.proof,
        };
        expect(verifyInclusionProofBundle(bundle, tree.root_hex)).toBe(true);
        const tampered = { ...bundle, leaf_hex: `${bundle.leaf_hex}00` };
        expect(verifyInclusionProofBundle(tampered, tree.root_hex)).toBe(false);
      }
      for (const consistency of tree.consistency) {
        const firstRoot = new MerkleTree(leaves.slice(0, consistency.first_size)).rootHex();
        const bundle = {
          kind: "consistency" as const,
          first_size: consistency.first_size,
          second_size: tree.size,
          first_root_hex: firstRoot,
          second_root_hex: tree.root_hex,
          proof: consistency.proof,
        };
        const expected = {
          firstSize: consistency.first_size,
          secondSize: tree.size,
          firstRootHex: firstRoot,
          secondRootHex: tree.root_hex,
        };
        expect(verifyConsistencyProofBundle(bundle, expected)).toBe(true);
        expect(verifyConsistencyProofBundle({ ...bundle, proof: [] }, expected)).toBe(false);
      }
      expect(tree.consistency.length).toBe(Math.max(tree.size - 1, 0));
    }
    for (const size of [3, 5] as const) {
      const tree = vectors.merkle.trees.find((entry) => entry.size === size)!;
      expect(tree.root_hex).not.toBe(vectors.merkle.duplicated_odd_leaf_root_hex[String(size)]);
    }
    expect(vectors.merkle.trees[2]!.root_hex).toBe(
      sha256Hex(Buffer.concat([Buffer.from([0x01]), Buffer.from(
        new MerkleTree(entries5.slice(0, 2).map(entryLeafBytes)).rootHex(),
        "hex",
      ), Buffer.from(
        new MerkleTree(entries5.slice(2, 3).map(entryLeafBytes)).rootHex(),
        "hex",
      )])),
    );
  });

  it("binds the checkpoint root to the frozen entry leaves", () => {
    const tree = vectors.merkle.trees.find((entry) => entry.size === 3)!;
    expect(vectors.checkpoint1.merkle_root).toBe(tree.root_hex);
    expect(vectors.checkpoint1.merkle_root).toBe(
      new MerkleTree(vectors.entries3.map((entry) => entryLeafBytes(entry as ChainEntry))).rootHex(),
    );
  });
});
