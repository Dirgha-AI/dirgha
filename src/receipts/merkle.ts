/**
 * RFC 6962 / RFC 9162 Merkle tree over ordered receipt-ledger entries.
 *
 * Domain separation matches Certificate Transparency:
 *   leaf hash  = SHA256(0x00 || leaf_bytes)
 *   node hash  = SHA256(0x01 || left || right)
 *   empty tree = SHA256("")
 *
 * The split rule is the largest power of two strictly below n, so roots,
 * inclusion paths and consistency proofs match independent implementations.
 * Inclusion proofs are leaf-to-root sibling hashes; consistency proofs follow
 * the canonical RFC 6962 PROOF/SUBPROOF recursion.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";

export const LEAF_PREFIX = Buffer.from([0x00]);
export const NODE_PREFIX = Buffer.from([0x01]);
export const EMPTY_ROOT = createHash("sha256").update(Buffer.alloc(0)).digest();

export function leafHash(data: Buffer | Uint8Array | string): Buffer {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return createHash("sha256").update(LEAF_PREFIX).update(bytes).digest();
}

export function nodeHash(left: Buffer | Uint8Array, right: Buffer | Uint8Array): Buffer {
  return createHash("sha256")
    .update(NODE_PREFIX)
    .update(Buffer.from(left))
    .update(Buffer.from(right))
    .digest();
}

function splitIndex(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

function rootToBuffer(root: Buffer | Uint8Array | string): Buffer | null {
  if (typeof root === "string") {
    if (!/^[a-f0-9]{64}$/.test(root)) return null;
    return Buffer.from(root, "hex");
  }
  if (!(root instanceof Uint8Array) || root.length !== 32) return null;
  return Buffer.from(root);
}

function proofToBuffers(proof: readonly (Buffer | Uint8Array)[]): Buffer[] | null {
  if (!Array.isArray(proof)) return null;
  const out: Buffer[] = [];
  for (const element of proof) {
    if (!(element instanceof Uint8Array) || element.length !== 32) return null;
    out.push(Buffer.from(element));
  }
  return out;
}

/** Immutable RFC 6962 tree over ordered leaf bytes. */
export class MerkleTree {
  private readonly hashes: Buffer[];
  private readonly nodes = new Map<string, Buffer>();
  private readonly rootValue: Buffer;

  constructor(leaves: readonly (Buffer | Uint8Array | string)[]) {
    this.hashes = leaves.map((leaf) => leafHash(leaf));
    this.rootValue = this.build(0, this.hashes.length);
  }

  static fromLeaves(leaves: readonly (Buffer | Uint8Array | string)[]): MerkleTree {
    return new MerkleTree(leaves);
  }

  private nodeKey(lo: number, hi: number): string {
    return `${lo}:${hi}`;
  }

  private build(lo: number, hi: number): Buffer {
    const size = hi - lo;
    if (size === 0) return EMPTY_ROOT;
    if (size === 1) return this.hashes[lo]!;
    const k = splitIndex(size);
    const mid = lo + k;
    const node = nodeHash(this.build(lo, mid), this.build(mid, hi));
    this.nodes.set(this.nodeKey(lo, hi), node);
    return node;
  }

  private subtreeHash(lo: number, hi: number): Buffer {
    if (hi - lo === 1) return this.hashes[lo]!;
    const node = this.nodes.get(this.nodeKey(lo, hi));
    if (!node) throw new Error("missing Merkle subtree");
    return node;
  }

  get treeSize(): number {
    return this.hashes.length;
  }

  root(): Buffer {
    return this.rootValue;
  }

  rootHex(): string {
    return this.rootValue.toString("hex");
  }

  leafHashHex(index: number): string {
    if (!Number.isInteger(index) || index < 0 || index >= this.hashes.length) {
      throw new RangeError(
        `leaf index ${index} out of range for tree size ${this.hashes.length}`,
      );
    }
    return this.hashes[index]!.toString("hex");
  }

  inclusionProof(index: number): Buffer[] {
    if (!Number.isInteger(index) || index < 0 || index >= this.hashes.length) {
      throw new RangeError(
        `leaf index ${index} out of range for tree size ${this.hashes.length}`,
      );
    }
    return this.path(0, this.hashes.length, index);
  }

  private path(lo: number, hi: number, index: number): Buffer[] {
    if (hi - lo === 1) return [];
    const k = splitIndex(hi - lo);
    const mid = lo + k;
    if (index < mid) {
      return [...this.path(lo, mid, index), this.subtreeHash(mid, hi)];
    }
    return [...this.path(mid, hi, index), this.subtreeHash(lo, mid)];
  }

  consistencyProof(m: number): Buffer[] {
    const n = this.hashes.length;
    if (!Number.isInteger(m) || m < 1 || m > n) {
      throw new RangeError(`consistency target ${m} outside 1..${n}`);
    }
    if (m === n) return [];
    return this.subproof(m, 0, n, true);
  }

  private subproof(m: number, lo: number, hi: number, complete: boolean): Buffer[] {
    const size = hi - lo;
    if (m === size) {
      if (complete) return [];
      return [this.subtreeHash(lo, hi)];
    }
    const k = splitIndex(size);
    const mid = lo + k;
    if (m <= k) {
      return [...this.subproof(m, lo, mid, complete), this.subtreeHash(mid, hi)];
    }
    return [
      ...this.subproof(m - k, mid, hi, false),
      this.subtreeHash(lo, mid),
    ];
  }
}

export function merkleRoot(leaves: readonly (Buffer | Uint8Array | string)[]): Buffer {
  return MerkleTree.fromLeaves(leaves).root();
}

export function inclusionProof(leaves: readonly (Buffer | Uint8Array | string)[], index: number): Buffer[] {
  return MerkleTree.fromLeaves(leaves).inclusionProof(index);
}

export function consistencyProof(leaves: readonly (Buffer | Uint8Array | string)[], m: number): Buffer[] {
  return MerkleTree.fromLeaves(leaves).consistencyProof(m);
}

/**
 * Verify `leaf` is the `index`-th of `size` leaves under `root`.
 * Never throws; malformed input or a wrong root returns false.
 */
export function verifyInclusion(
  leaf: Buffer | Uint8Array | string,
  index: number,
  size: number,
  proof: readonly (Buffer | Uint8Array)[],
  root: Buffer | Uint8Array | string,
): boolean {
  try {
    if (!Number.isInteger(size) || size <= 0) return false;
    if (!Number.isInteger(index) || index < 0 || index >= size) return false;
    const rootBytes = rootToBuffer(root);
    if (rootBytes === null) return false;
    const proofBytes = proofToBuffers(proof);
    if (proofBytes === null) return false;
    const leafBytes = typeof leaf === "string" ? Buffer.from(leaf, "utf8") : Buffer.from(leaf);
    const leafDigest = leafHash(leafBytes);
    let consumed = 0;

    const take = (): Buffer | null => {
      if (consumed >= proofBytes.length) return null;
      const node = proofBytes[consumed]!;
      consumed += 1;
      return node;
    };

    const walk = (leafIndex: number, treeSize: number): Buffer | null => {
      if (treeSize === 1) return leafDigest;
      const k = splitIndex(treeSize);
      if (leafIndex < k) {
        const left = walk(leafIndex, k);
        if (left === null) return null;
        const right = take();
        if (right === null) return null;
        return nodeHash(left, right);
      }
      const right = walk(leafIndex - k, treeSize - k);
      if (right === null) return null;
      const left = take();
      if (left === null) return null;
      return nodeHash(left, right);
    };

    const computed = walk(index, size);
    if (computed === null) return false;
    if (consumed !== proofBytes.length) return false;
    return computed.equals(rootBytes);
  } catch {
    return false;
  }
}

function subproofLength(m: number, size: number, complete: boolean): number {
  if (m === size) return complete ? 0 : 1;
  const k = splitIndex(size);
  if (m <= k) return subproofLength(m, k, complete) + 1;
  return subproofLength(m - k, size - k, false) + 1;
}

/**
 * Number of nodes in the canonical RFC 6962 consistency proof for `(m, n)`.
 * The verifier uses it to bind the claimed tree sizes to the proof shape: a
 * proof with a different length cannot be for these sizes.
 */
export function consistencyProofLength(m: number, n: number): number {
  if (!Number.isInteger(m) || !Number.isInteger(n) || m < 0 || n < 0 || m > n) {
    throw new RangeError(`invalid consistency range ${m}..${n}`);
  }
  if (m === 0 || m === n) return 0;
  return subproofLength(m, n, true);
}

/**
 * Verify a consistency proof between tree sizes `m` and `n` (`m <= n`).
 * Re-derives both roots instead of trusting the supplied pair. Never throws.
 *
 * The proof length binds the claimed sizes to the proof shape, but two
 * different sizes can share the same shape (for example `(5, 10)` and
 * `(5, 11)` both have a five-node proof with the same combination pattern).
 * A proof for the larger tree therefore verifies under the smaller claimed
 * size when the larger tree's root is supplied. `n` is not authenticated by
 * this function alone: callers must take the sizes and roots from a signed
 * checkpoint (or verify a bundle with `verifyConsistencyProofBundle` and the
 * expected checkpoint values).
 */
export function verifyConsistency(
  m: number,
  n: number,
  proof: readonly (Buffer | Uint8Array)[],
  firstRoot: Buffer | Uint8Array | string,
  secondRoot: Buffer | Uint8Array | string,
): boolean {
  try {
    if (!Number.isInteger(m) || !Number.isInteger(n) || m < 0 || n < 0 || m > n) {
      return false;
    }
    const first = rootToBuffer(firstRoot);
    const second = rootToBuffer(secondRoot);
    if (first === null || second === null) return false;
    const proofBytes = proofToBuffers(proof);
    if (proofBytes === null) return false;
    if (proofBytes.length !== consistencyProofLength(m, n)) return false;
    if (m === n) {
      if (proofBytes.length !== 0) return false;
      return first.equals(second);
    }
    if (m === 0) {
      if (proofBytes.length !== 0) return false;
      return first.equals(EMPTY_ROOT);
    }
    if (proofBytes.length === 0) return false;

    const nodes = [...proofBytes];
    if ((m & (m - 1)) === 0) nodes.unshift(first);
    let fn = m - 1;
    let sn = n - 1;
    while ((fn & 1) === 1) {
      fn >>>= 1;
      sn >>>= 1;
    }
    let frontier = nodes[0]!;
    let subtree = nodes[0]!;
    for (let i = 1; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      if (sn === 0) return false;
      if ((fn & 1) === 1 || fn === sn) {
        frontier = nodeHash(node, frontier);
        subtree = nodeHash(node, subtree);
        while ((fn & 1) === 0 && fn !== 0) {
          fn >>>= 1;
          sn >>>= 1;
        }
      } else {
        subtree = nodeHash(subtree, node);
      }
      fn >>>= 1;
      sn >>>= 1;
    }
    if (sn !== 0) return false;
    return frontier.equals(first) && subtree.equals(second);
  } catch {
    return false;
  }
}

export function proofToHex(proof: readonly (Buffer | Uint8Array)[]): string[] {
  return proof.map((node) => Buffer.from(node).toString("hex"));
}

export function proofFromHex(proof: readonly string[]): Buffer[] {
  return proof.map((hex) => {
    if (typeof hex !== "string" || !/^[a-f0-9]{64}$/.test(hex)) {
      throw new Error("proof element must be 32 bytes lowercase hex");
    }
    return Buffer.from(hex, "hex");
  });
}
