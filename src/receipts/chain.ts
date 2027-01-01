/**
 * Hash-chained receipt ledger entries, Merkle checkpoints and offline
 * tamper/truncation/reorder verification.
 *
 * Each ledger entry wraps one canonical `dirgha.receipt/v1` receipt:
 *   entry_hash = SHA-256(JCS({schema, seq, prev_hash, receipt}))
 * with `prev_hash: null` at sequence 0 and the previous `entry_hash`
 * afterwards. Checkpoints sign an RFC 6962 Merkle root over the canonical
 * entry leaves plus a previous-checkpoint digest, so truncation, reordering
 * and split views are detectable offline.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalizeJcs,
  decodeBase64Strict,
  encodeBase64,
  isRecord,
  sha256Hex,
  signEd25519,
  type CryptoKeyInput,
} from "./canonical.js";
import {
  ALGORITHM_ED25519,
  BASE64_SIGNATURE_RE,
  CHAIN_ENTRY_SCHEMA,
  CHECKPOINT_SCHEMA,
  HEX64_RE,
  type CanonicalReceipt,
  type ChainEntry,
  type CheckpointVerification,
  type ReceiptAnchor,
  type ReceiptCheckpoint,
  type UnsignedCheckpoint,
  type VerificationState,
} from "./schema.js";
import {
  MerkleTree,
  proofFromHex,
  proofToHex,
  verifyConsistency,
  verifyInclusion,
} from "./merkle.js";
import {
  detectFormat,
  verifyEd25519WithTrust,
  verifyReceipt,
  type ReceiptVerifyOptions,
  type SignatureTrustOptions,
} from "./receipt.js";

export interface ChainVerificationResult {
  ok: boolean;
  errors: string[];
  verified: number;
  state: VerificationState;
}

export interface CheckpointVerificationOptions extends SignatureTrustOptions {}

export interface CreateCheckpointOptions {
  keyId: string;
  epoch?: number;
  issuedAt?: string;
  previousCheckpoint?: ReceiptCheckpoint | null;
  previousCheckpointSha256?: string | null;
  anchor?: ReceiptAnchor | null;
}

export interface CheckpointChainVerificationResult {
  ok: boolean;
  errors: string[];
  verified: number;
  state: VerificationState;
}

export interface LedgerVerificationResult {
  ok: boolean;
  errors: string[];
  verified: number;
  total: number;
  truncated: boolean;
  truncation_unchecked: boolean;
  state: VerificationState;
  chain: ChainVerificationResult;
  checkpoint?: CheckpointVerification;
  anchor?: { present: boolean; verified?: boolean };
}

export interface VerifyLedgerOptions extends ReceiptVerifyOptions {
  checkpoint?: ReceiptCheckpoint | null;
  anchorVerifier?: (checkpoint: ReceiptCheckpoint, anchor: ReceiptAnchor) => boolean;
}

export interface InclusionProofBundle {
  kind: "inclusion";
  tree_size: number;
  index: number;
  leaf_hex: string;
  root_hex: string;
  proof: string[];
}

export interface ConsistencyProofBundle {
  kind: "consistency";
  first_size: number;
  second_size: number;
  first_root_hex: string;
  second_root_hex: string;
  proof: string[];
}

export type AnchorHook = (
  checkpoint: ReceiptCheckpoint,
) => ReceiptAnchor | null | void | Promise<ReceiptAnchor | null | void>;

/** Canonical bytes of a chain entry (also the Merkle leaf preimage). */
export function entryLeafBytes(entry: ChainEntry): Buffer {
  return Buffer.from(canonicalizeJcs(entry), "utf8");
}

/** SHA-256 over JCS({schema, seq, prev_hash, receipt}). */
export function chainEntryHash(
  seq: number,
  prevHash: string | null,
  receipt: CanonicalReceipt,
): string {
  return sha256Hex(
    canonicalizeJcs({
      schema: CHAIN_ENTRY_SCHEMA,
      seq,
      prev_hash: prevHash,
      receipt,
    }),
  );
}

export function createChainEntry(
  receipt: CanonicalReceipt,
  seq: number,
  prevHash: string | null,
): ChainEntry {
  return {
    schema: CHAIN_ENTRY_SCHEMA,
    seq,
    prev_hash: prevHash,
    receipt,
    entry_hash: chainEntryHash(seq, prevHash, receipt),
  };
}

export function createReceiptChain(receipts: readonly CanonicalReceipt[]): ChainEntry[] {
  const entries: ChainEntry[] = [];
  let prev: string | null = null;
  for (let index = 0; index < receipts.length; index += 1) {
    const entry = createChainEntry(receipts[index]!, index, prev);
    entries.push(entry);
    prev = entry.entry_hash;
  }
  return entries;
}

/** Verify chain links and every embedded canonical receipt offline. */
export function verifyChain(
  entries: readonly unknown[],
  options: ReceiptVerifyOptions = {},
): ChainVerificationResult {
  if (!Array.isArray(entries)) {
    return { ok: false, errors: ["entries must be an array"], verified: 0, state: "failed" };
  }
  const errors: string[] = [];
  let verified = 0;
  let prevHash: string | null = null;
  const sequences = new Map<number, number>();
  const nonces = new Map<string, number>();
  for (let index = 0; index < entries.length; index += 1) {
    const raw = entries[index];
    if (!isRecord(raw)) {
      errors.push(`entry[${index}]: malformed entry`);
      prevHash = null;
      continue;
    }
    if (raw.schema !== CHAIN_ENTRY_SCHEMA) {
      errors.push(`entry[${index}]: unsupported chain entry schema`);
    }
    if (
      typeof raw.seq !== "number" ||
      !Number.isSafeInteger(raw.seq) ||
      raw.seq !== index
    ) {
      errors.push(`entry[${index}]: sequence mismatch (expected ${index})`);
    }
    if (typeof raw.seq === "number" && Number.isSafeInteger(raw.seq)) {
      const firstIndex = sequences.get(raw.seq);
      if (firstIndex !== undefined) {
        errors.push(
          `entry[${index}]: duplicate_receipt (sequence ${raw.seq} already used at entry[${firstIndex}])`,
        );
      } else {
        sequences.set(raw.seq, index);
      }
    }
    const expectedPrev = index === 0 ? null : prevHash;
    if (raw.prev_hash !== expectedPrev) {
      errors.push(`entry[${index}]: prev_hash mismatch`);
    }
    if (typeof raw.entry_hash !== "string" || !HEX64_RE.test(raw.entry_hash)) {
      errors.push(`entry[${index}]: invalid entry_hash`);
    }
    const receipt = raw.receipt;
    if (detectFormat(receipt) !== "canonical") {
      errors.push(`entry[${index}]: receipt is not canonical dirgha.receipt/v1`);
    } else {
      const expectedHash = chainEntryHash(
        typeof raw.seq === "number" ? raw.seq : index,
        typeof raw.prev_hash === "string" || raw.prev_hash === null
          ? (raw.prev_hash as string | null)
          : expectedPrev,
        receipt as CanonicalReceipt,
      );
      if (raw.entry_hash !== expectedHash) {
        errors.push(`entry[${index}]: entry_hash mismatch`);
      }
      const receiptResult = verifyReceipt(receipt, options);
      if (!receiptResult.ok) {
        errors.push(`entry[${index}]: receipt ${receiptResult.reason}`);
      } else if (receiptResult.state === "verified") {
        verified += 1;
      } else {
        errors.push(`entry[${index}]: receipt is ${receiptResult.state}`);
      }
      const nonce = (receipt as CanonicalReceipt).nonce;
      if (typeof nonce === "string" && nonce.length > 0) {
        const firstIndex = nonces.get(nonce);
        if (firstIndex !== undefined) {
          errors.push(
            `entry[${index}]: duplicate_receipt (receipt nonce already used at entry[${firstIndex}])`,
          );
        } else {
          nonces.set(nonce, index);
        }
      }
    }
    prevHash =
      typeof raw.entry_hash === "string" && HEX64_RE.test(raw.entry_hash)
        ? raw.entry_hash
        : null;
  }
  const ok = errors.length === 0 && verified === entries.length;
  return { ok, errors, verified, state: ok ? "verified" : "failed" };
}

/** Digest of a signed checkpoint (full canonical JSON including signature). */
export function checkpointDigest(checkpoint: UnsignedCheckpoint | ReceiptCheckpoint): string {
  return sha256Hex(canonicalizeJcs(checkpoint));
}

function validateAnchor(anchor: unknown): anchor is ReceiptAnchor {
  if (!isRecord(anchor)) return false;
  if (typeof anchor.scheme !== "string" || anchor.scheme.length === 0) return false;
  if (typeof anchor.reference !== "string" || anchor.reference.length === 0) return false;
  if (
    anchor.anchored_at !== undefined &&
    (typeof anchor.anchored_at !== "string" || anchor.anchored_at.length === 0)
  ) {
    return false;
  }
  return true;
}

export function createCheckpoint(
  entries: readonly ChainEntry[],
  options: CreateCheckpointOptions,
): UnsignedCheckpoint {
  if (!Array.isArray(entries)) throw new TypeError("entries must be an array");
  if (typeof options.keyId !== "string" || options.keyId.trim().length === 0) {
    throw new Error("keyId must be a non-empty string");
  }
  const epoch = options.epoch ?? 0;
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new Error("epoch must be a non-negative integer");
  }
  const issuedAt = options.issuedAt ?? new Date().toISOString();
  if (typeof issuedAt !== "string" || issuedAt.length === 0) {
    throw new Error("issuedAt must be a non-empty string");
  }
  let previous: string | null = null;
  if (options.previousCheckpoint) {
    previous = checkpointDigest(options.previousCheckpoint);
  } else if (options.previousCheckpointSha256 !== undefined && options.previousCheckpointSha256 !== null) {
    if (!HEX64_RE.test(options.previousCheckpointSha256)) {
      throw new Error("previousCheckpointSha256 must be 64 lowercase hex characters");
    }
    previous = options.previousCheckpointSha256;
  }
  const tree = new MerkleTree(entries.map(entryLeafBytes));
  const checkpoint: UnsignedCheckpoint = {
    schema: CHECKPOINT_SCHEMA,
    epoch,
    tree_size: entries.length,
    merkle_root: tree.rootHex(),
    issued_at: issuedAt,
    previous_checkpoint_sha256: previous,
    key_id: options.keyId,
    algorithm: ALGORITHM_ED25519,
  };
  if (options.anchor) {
    if (!validateAnchor(options.anchor)) throw new Error("invalid checkpoint anchor");
    checkpoint.anchor = options.anchor;
  }
  return checkpoint;
}

export function signCheckpoint(
  checkpoint: UnsignedCheckpoint,
  privateKey: CryptoKeyInput,
): ReceiptCheckpoint {
  if (!isRecord(checkpoint) || checkpoint.schema !== CHECKPOINT_SCHEMA) {
    throw new Error("unsupported checkpoint schema");
  }
  const body: UnsignedCheckpoint = { ...checkpoint };
  const signature = encodeBase64(
    signEd25519(Buffer.from(canonicalizeJcs(body), "utf8"), privateKey),
  );
  return { ...body, signature };
}

export function createSignedCheckpoint(
  entries: readonly ChainEntry[],
  privateKey: CryptoKeyInput,
  options: CreateCheckpointOptions,
): ReceiptCheckpoint {
  return signCheckpoint(createCheckpoint(entries, options), privateKey);
}

const CHECKPOINT_REQUIRED_FIELDS = [
  "schema",
  "epoch",
  "tree_size",
  "merkle_root",
  "issued_at",
  "previous_checkpoint_sha256",
  "key_id",
  "algorithm",
  "signature",
] as const;

const CHECKPOINT_ALLOWED_FIELDS = new Set<string>([
  ...CHECKPOINT_REQUIRED_FIELDS,
  "anchor",
]);

function failCheckpoint(reason: string, extra: Partial<CheckpointVerification> = {}): CheckpointVerification {
  return {
    ok: false,
    reason,
    trust: "untrusted",
    state: "failed",
    ...extra,
  };
}

/** Verify a signed checkpoint's shape, signature and key trust offline. */
export function verifyCheckpoint(
  checkpoint: unknown,
  options: CheckpointVerificationOptions = {},
): CheckpointVerification {
  if (!isRecord(checkpoint)) return failCheckpoint("malformed_checkpoint");
  const keys = Object.keys(checkpoint);
  if (
    CHECKPOINT_REQUIRED_FIELDS.some((field) => !(field in checkpoint)) ||
    keys.some((key) => !CHECKPOINT_ALLOWED_FIELDS.has(key))
  ) {
    return failCheckpoint("malformed_checkpoint");
  }
  if (checkpoint.schema !== CHECKPOINT_SCHEMA) {
    return failCheckpoint("unsupported_schema");
  }
  if (checkpoint.algorithm !== ALGORITHM_ED25519) {
    return failCheckpoint("unsupported_algorithm");
  }
  if (
    typeof checkpoint.epoch !== "number" ||
    !Number.isSafeInteger(checkpoint.epoch) ||
    checkpoint.epoch < 0
  ) {
    return failCheckpoint("malformed_checkpoint");
  }
  if (
    typeof checkpoint.tree_size !== "number" ||
    !Number.isSafeInteger(checkpoint.tree_size) ||
    checkpoint.tree_size < 0
  ) {
    return failCheckpoint("malformed_checkpoint");
  }
  if (typeof checkpoint.merkle_root !== "string" || !HEX64_RE.test(checkpoint.merkle_root)) {
    return failCheckpoint("malformed_checkpoint");
  }
  if (typeof checkpoint.issued_at !== "string" || checkpoint.issued_at.length === 0) {
    return failCheckpoint("malformed_checkpoint");
  }
  if (
    checkpoint.previous_checkpoint_sha256 !== null &&
    (typeof checkpoint.previous_checkpoint_sha256 !== "string" ||
      !HEX64_RE.test(checkpoint.previous_checkpoint_sha256))
  ) {
    return failCheckpoint("malformed_checkpoint");
  }
  if (typeof checkpoint.key_id !== "string" || checkpoint.key_id.trim().length === 0) {
    return failCheckpoint("malformed_checkpoint");
  }
  if (checkpoint.anchor !== undefined && !validateAnchor(checkpoint.anchor)) {
    return failCheckpoint("malformed_checkpoint");
  }
  const signatureText = checkpoint.signature;
  if (typeof signatureText !== "string" || !BASE64_SIGNATURE_RE.test(signatureText)) {
    return failCheckpoint("signature_invalid");
  }
  const signature = decodeBase64Strict(signatureText);
  if (signature === null || signature.length !== 64) {
    return failCheckpoint("signature_invalid");
  }
  const keyId = checkpoint.key_id;
  if (options.keyId !== undefined && options.keyId !== keyId) {
    return failCheckpoint("key_id_mismatch", { key_id: keyId });
  }
  const body: Record<string, unknown> = { ...checkpoint };
  delete body.signature;
  const trust = verifyEd25519WithTrust(
    Buffer.from(canonicalizeJcs(body), "utf8"),
    signature,
    keyId,
    options,
  );
  if (!trust.ok) {
    return failCheckpoint(trust.reason, {
      ...(trust.keyId !== undefined ? { key_id: trust.keyId } : { key_id: keyId }),
    });
  }
  return {
    ok: true,
    reason: "ok",
    key_id: trust.keyId ?? keyId,
    algorithm: ALGORITHM_ED25519,
    trust: trust.trust,
    state: "verified",
    tree_size: checkpoint.tree_size,
    merkle_root: checkpoint.merkle_root,
  };
}

/** Verify a sequence of checkpoints and their previous-digest links. */
export function verifyCheckpointChain(
  checkpoints: readonly unknown[],
  options: CheckpointVerificationOptions = {},
): CheckpointChainVerificationResult {
  if (!Array.isArray(checkpoints)) {
    return { ok: false, errors: ["checkpoints must be an array"], verified: 0, state: "failed" };
  }
  const errors: string[] = [];
  let verified = 0;
  let previous: ReceiptCheckpoint | null = null;
  for (let index = 0; index < checkpoints.length; index += 1) {
    const raw = checkpoints[index];
    const result = verifyCheckpoint(raw, options);
    if (!result.ok) {
      errors.push(`checkpoint[${index}]: ${result.reason}`);
      previous = null;
      continue;
    }
    const checkpoint = raw as ReceiptCheckpoint;
    if (previous !== null) {
      if (checkpoint.previous_checkpoint_sha256 !== checkpointDigest(previous)) {
        errors.push(`checkpoint[${index}]: previous_checkpoint_sha256 mismatch`);
      }
      if (checkpoint.epoch <= previous.epoch) {
        errors.push(`checkpoint[${index}]: epoch is not increasing`);
      }
      if (checkpoint.tree_size < previous.tree_size) {
        errors.push(`checkpoint[${index}]: tree_size shrank`);
      }
    }
    verified += 1;
    previous = checkpoint;
  }
  const ok = errors.length === 0 && verified === checkpoints.length;
  return { ok, errors, verified, state: ok ? "verified" : "failed" };
}

/**
 * Verify a ledger: hash chain, every receipt signature, optional signed
 * checkpoint (Merkle root + truncation) and optional anchor verifier.
 */
export function verifyLedger(
  entries: readonly unknown[],
  options: VerifyLedgerOptions = {},
): LedgerVerificationResult {
  const chain = verifyChain(entries, options);
  const errors = [...chain.errors];
  const total = Array.isArray(entries) ? entries.length : 0;
  let truncated = false;
  let checkpointResult: CheckpointVerification | undefined;
  let anchor: LedgerVerificationResult["anchor"];

  if (options.checkpoint) {
    const { checkpoint, anchorVerifier, ...trustOptions } = options;
    checkpointResult = verifyCheckpoint(checkpoint, trustOptions);
    if (!checkpointResult.ok) {
      errors.push(`checkpoint: ${checkpointResult.reason}`);
    } else {
      const covering = checkpoint as ReceiptCheckpoint;
      if (total < covering.tree_size) {
        truncated = true;
        errors.push(
          `truncated: checkpoint covers ${covering.tree_size} entries but only ${total} are present`,
        );
      } else {
        if (total > covering.tree_size) {
          errors.push(
            `total_exceeds_tree_size: checkpoint covers ${covering.tree_size} entries but ${total} are present`,
          );
        }
        const prefix = entries.slice(0, covering.tree_size) as ChainEntry[];
        const tree = new MerkleTree(prefix.map(entryLeafBytes));
        if (tree.rootHex() !== covering.merkle_root) {
          errors.push("checkpoint merkle_root mismatch");
        }
      }
      if (covering.anchor) {
        anchor = { present: true };
        if (anchorVerifier) {
          const valid = anchorVerifier(covering, covering.anchor);
          anchor.verified = valid;
          if (!valid) errors.push("checkpoint anchor verification failed");
        }
      } else {
        anchor = { present: false };
      }
    }
  }

  const ok = chain.ok && errors.length === 0;
  return {
    ok,
    errors,
    verified: chain.verified,
    total,
    truncated,
    truncation_unchecked: options.checkpoint == null,
    state: ok ? "verified" : "failed",
    chain,
    ...(checkpointResult !== undefined ? { checkpoint: checkpointResult } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
  };
}

export function buildInclusionProof(
  entries: readonly ChainEntry[],
  index: number,
): InclusionProofBundle {
  if (!Array.isArray(entries)) throw new TypeError("entries must be an array");
  if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
    throw new RangeError(`leaf index ${index} out of range for tree size ${entries.length}`);
  }
  const leaves = entries.map(entryLeafBytes);
  const tree = new MerkleTree(leaves);
  return {
    kind: "inclusion",
    tree_size: entries.length,
    index,
    leaf_hex: leaves[index]!.toString("hex"),
    root_hex: tree.rootHex(),
    proof: proofToHex(tree.inclusionProof(index)),
  };
}

export function verifyInclusionProofBundle(
  bundle: unknown,
  expectedRootHex?: string,
): boolean {
  try {
    if (!isRecord(bundle) || bundle.kind !== "inclusion") return false;
    if (typeof bundle.leaf_hex !== "string" || !/^(?:[a-f0-9]{2})*$/.test(bundle.leaf_hex)) {
      return false;
    }
    if (
      typeof bundle.tree_size !== "number" ||
      !Number.isInteger(bundle.tree_size) ||
      typeof bundle.index !== "number" ||
      !Number.isInteger(bundle.index)
    ) {
      return false;
    }
    if (typeof bundle.root_hex !== "string" || !HEX64_RE.test(bundle.root_hex)) return false;
    if (expectedRootHex !== undefined && bundle.root_hex !== expectedRootHex) return false;
    if (!Array.isArray(bundle.proof) || bundle.proof.some((item) => typeof item !== "string")) {
      return false;
    }
    const proof = proofFromHex(bundle.proof as string[]);
    return verifyInclusion(
      Buffer.from(bundle.leaf_hex, "hex"),
      bundle.index,
      bundle.tree_size,
      proof,
      bundle.root_hex,
    );
  } catch {
    return false;
  }
}

export function buildConsistencyProof(
  entries: readonly ChainEntry[],
  firstSize: number,
): ConsistencyProofBundle {
  if (!Array.isArray(entries)) throw new TypeError("entries must be an array");
  if (!Number.isInteger(firstSize) || firstSize < 1 || firstSize > entries.length) {
    throw new RangeError(`consistency target ${firstSize} outside 1..${entries.length}`);
  }
  const leaves = entries.map(entryLeafBytes);
  const firstTree = new MerkleTree(leaves.slice(0, firstSize));
  const secondTree = new MerkleTree(leaves);
  return {
    kind: "consistency",
    first_size: firstSize,
    second_size: entries.length,
    first_root_hex: firstTree.rootHex(),
    second_root_hex: secondTree.rootHex(),
    proof: proofToHex(secondTree.consistencyProof(firstSize)),
  };
}

export interface ConsistencyExpectation {
  firstSize: number;
  secondSize: number;
  firstRootHex: string;
  secondRootHex: string;
}

/**
 * Verify a consistency proof bundle against the sizes and roots the caller
 * expects. The bundle's self-reported sizes and roots are untrusted: a proof
 * for `(m, n+1)` can verify under a claimed `n` when the larger tree's root
 * is supplied (CR-01), so the expected values must come from signed
 * checkpoints (or another trusted source). Missing or malformed expectations
 * fail closed.
 */
export function verifyConsistencyProofBundle(
  bundle: unknown,
  expected: ConsistencyExpectation,
): boolean {
  try {
    if (!isRecord(expected)) return false;
    if (
      typeof expected.firstSize !== "number" ||
      !Number.isInteger(expected.firstSize) ||
      typeof expected.secondSize !== "number" ||
      !Number.isInteger(expected.secondSize)
    ) {
      return false;
    }
    if (typeof expected.firstRootHex !== "string" || !HEX64_RE.test(expected.firstRootHex)) {
      return false;
    }
    if (typeof expected.secondRootHex !== "string" || !HEX64_RE.test(expected.secondRootHex)) {
      return false;
    }
    if (!isRecord(bundle) || bundle.kind !== "consistency") return false;
    if (
      typeof bundle.first_size !== "number" ||
      !Number.isInteger(bundle.first_size) ||
      typeof bundle.second_size !== "number" ||
      !Number.isInteger(bundle.second_size)
    ) {
      return false;
    }
    if (typeof bundle.first_root_hex !== "string" || !HEX64_RE.test(bundle.first_root_hex)) {
      return false;
    }
    if (typeof bundle.second_root_hex !== "string" || !HEX64_RE.test(bundle.second_root_hex)) {
      return false;
    }
    if (bundle.first_size !== expected.firstSize) return false;
    if (bundle.second_size !== expected.secondSize) return false;
    if (bundle.first_root_hex !== expected.firstRootHex) return false;
    if (bundle.second_root_hex !== expected.secondRootHex) return false;
    if (!Array.isArray(bundle.proof) || bundle.proof.some((item) => typeof item !== "string")) {
      return false;
    }
    return verifyConsistency(
      bundle.first_size,
      bundle.second_size,
      proofFromHex(bundle.proof as string[]),
      bundle.first_root_hex,
      bundle.second_root_hex,
    );
  } catch {
    return false;
  }
}

/** Optional anchor hook for Dirgha Witness anchors (e.g. publish checkpoint root). */
export async function publishCheckpointAnchor(
  checkpoint: ReceiptCheckpoint,
  hook: AnchorHook,
): Promise<{ checkpoint_sha256: string; anchor: ReceiptAnchor | null }> {
  const anchor = await hook(checkpoint);
  return {
    checkpoint_sha256: checkpointDigest(checkpoint),
    anchor: anchor ?? null,
  };
}
