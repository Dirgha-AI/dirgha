/**
 * RFC 6962 / 9162 Merkle known-answer vectors and malformed-proof rejection.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  EMPTY_ROOT,
  MerkleTree,
  consistencyProofLength,
  leafHash,
  merkleRoot,
  nodeHash,
  proofFromHex,
  proofToHex,
  verifyConsistency,
  verifyInclusion,
} from "../index.js";

const LEAVES_HEX = [
  "",
  "00",
  "10",
  "2021",
  "3031",
  "40414243",
  "5051525354555657",
  "606162636465666768696a6b6c6d6e6f",
];
const LEAVES = LEAVES_HEX.map((value) => Buffer.from(value, "hex"));
const LEAF_HASHES = [
  "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
  "96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7",
  "0298d122906dcfc10892cb53a73992fc5b9f493ea4c9badb27b791b4127a7fe7",
  "07506a85fd9dd2f120eb694f86011e5bb4662e5c415a62917033d4a9624487e7",
  "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
  "4271a26be0d8a84f0bd54c8c302e7cb3a3b5d1fa6780a40bcce2873477dab658",
  "b08693ec2e721597130641e8211e7eedccb4c26413963eee6c1e2ed16ffb1a5f",
  "46f6ffadd3d06a09ff3c5860d2755c8b9819db7df44251788c7d8e3180de8eb1",
];
const ROOTS = [
  "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
  "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
  "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
  "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
  "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
  "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
  "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
  "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
];
const INCLUSION_VECTORS: Array<[number, number, string[]]> = [
  [1, 0, []],
  [2, 0, ["96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7"]],
  [2, 1, ["6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d"]],
  [3, 2, ["fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125"]],
  [
    5,
    1,
    [
      "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
      "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
      "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
    ],
  ],
  [
    8,
    0,
    [
      "96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7",
      "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
      "6b47aaf29ee3c2af9af889bc1fb9254dabd31177f16232dd6aab035ca39bf6e4",
    ],
  ],
  [
    8,
    5,
    [
      "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
      "ca854ea128ed050b41b35ffc1b87b8eb2bde461e9e3b5596ece6b9d5975a0ae0",
      "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
    ],
  ],
];
const CONSISTENCY_VECTORS: Array<[number, number, string[]]> = [
  [1, 1, []],
  [1, 2, ["96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7"]],
  [
    1,
    8,
    [
      "96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7",
      "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
      "6b47aaf29ee3c2af9af889bc1fb9254dabd31177f16232dd6aab035ca39bf6e4",
    ],
  ],
  [2, 4, ["5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e"]],
  [
    2,
    5,
    [
      "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
      "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
    ],
  ],
  [4, 8, ["6b47aaf29ee3c2af9af889bc1fb9254dabd31177f16232dd6aab035ca39bf6e4"]],
  [
    6,
    8,
    [
      "0ebc5d3437fbe2db158b9f126a1d118e308181031d0a949f8dededebc558ef6a",
      "ca854ea128ed050b41b35ffc1b87b8eb2bde461e9e3b5596ece6b9d5975a0ae0",
      "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
    ],
  ],
];

describe("RFC 6962 Merkle tree", () => {
  it("matches the empty root and domain-separated leaf hashes", () => {
    expect(EMPTY_ROOT.toString("hex")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(new MerkleTree([]).rootHex()).toBe(EMPTY_ROOT.toString("hex"));
    const tree = new MerkleTree(LEAVES);
    for (let index = 0; index < LEAF_HASHES.length; index += 1) {
      expect(tree.leafHashHex(index)).toBe(LEAF_HASHES[index]);
      expect(leafHash(LEAVES[index]!).toString("hex")).toBe(LEAF_HASHES[index]);
    }
    expect(nodeHash(Buffer.alloc(32), Buffer.alloc(32)).length).toBe(32);
  });

  it("matches known roots for sizes 1..8", () => {
    for (let size = 1; size <= 8; size += 1) {
      const tree = new MerkleTree(LEAVES.slice(0, size));
      expect(tree.rootHex()).toBe(ROOTS[size - 1]);
      expect(merkleRoot(LEAVES.slice(0, size)).toString("hex")).toBe(ROOTS[size - 1]);
    }
  });

  it("matches inclusion proof vectors and verifies them", () => {
    for (const [size, index, expected] of INCLUSION_VECTORS) {
      const tree = new MerkleTree(LEAVES.slice(0, size));
      const proof = tree.inclusionProof(index);
      expect(proofToHex(proof)).toEqual(expected);
      expect(
        verifyInclusion(
          LEAVES[index]!,
          index,
          size,
          proofFromHex(expected),
          ROOTS[size - 1]!,
        ),
      ).toBe(true);
    }
  });

  it("matches consistency proof vectors and verifies them", () => {
    for (const [m, n, expected] of CONSISTENCY_VECTORS) {
      const tree = new MerkleTree(LEAVES.slice(0, n));
      const proof = tree.consistencyProof(m);
      expect(proofToHex(proof)).toEqual(expected);
      expect(
        verifyConsistency(m, n, proofFromHex(expected), ROOTS[m - 1]!, ROOTS[n - 1]!),
      ).toBe(true);
    }
  });

  it("rejects tampered leaves, proofs, roots and malformed shapes", () => {
    for (const [size, index, expected] of INCLUSION_VECTORS) {
      if (expected.length === 0) continue;
      const proof = proofFromHex(expected);
      const root = ROOTS[size - 1]!;
      for (let position = 0; position < proof.length; position += 1) {
        const broken = proof.map((node) => Buffer.from(node));
        broken[position]![0] ^= 0x01;
        expect(verifyInclusion(LEAVES[index]!, index, size, broken, root)).toBe(false);
      }
      const changedLeaf = Buffer.concat([LEAVES[index]!, Buffer.from("!")]);
      expect(verifyInclusion(changedLeaf, index, size, proof, root)).toBe(false);
      expect(verifyInclusion(LEAVES[index]!, index, size, proof, "00".repeat(32))).toBe(false);
      expect(verifyInclusion(LEAVES[index]!, size, size, proof, root)).toBe(false);
      expect(verifyInclusion(LEAVES[index]!, index, size, proof.slice(0, -1), root)).toBe(false);
      expect(
        verifyInclusion(LEAVES[index]!, index, size, [...proof, Buffer.alloc(32)], root),
      ).toBe(false);
      expect(
        verifyInclusion(LEAVES[index]!, index, size, [Buffer.alloc(31)], root),
      ).toBe(false);
    }

    for (const [m, n, expected] of CONSISTENCY_VECTORS) {
      if (expected.length === 0) continue;
      const proof = proofFromHex(expected);
      const first = ROOTS[m - 1]!;
      const second = ROOTS[n - 1]!;
      for (let position = 0; position < proof.length; position += 1) {
        const broken = proof.map((node) => Buffer.from(node));
        broken[position]![0] ^= 0x80;
        expect(verifyConsistency(m, n, broken, first, second)).toBe(false);
      }
      expect(verifyConsistency(m, n, proof, "00".repeat(32), second)).toBe(false);
      expect(verifyConsistency(m, n, proof, first, "00".repeat(32))).toBe(false);
      expect(verifyConsistency(n, m, proof, first, second)).toBe(false);
    }

    expect(verifyConsistency(0, 0, [], EMPTY_ROOT, EMPTY_ROOT)).toBe(true);
    expect(verifyConsistency(1, 1, [Buffer.alloc(32)], ROOTS[0]!, ROOTS[0]!)).toBe(false);
    expect(verifyInclusion(LEAVES[0]!, 0, 0, [], ROOTS[0]!)).toBe(false);
  });

  it("binds the claimed tree sizes to the canonical proof length", () => {
    const leaves = Array.from({ length: 33 }, (_, index) => Buffer.from(`leaf-${index}`));
    for (let n = 1; n <= 33; n += 1) {
      const tree = new MerkleTree(leaves.slice(0, n));
      for (let m = 1; m <= n; m += 1) {
        const proof = tree.consistencyProof(m);
        expect(proof.length).toBe(consistencyProofLength(m, n));
        expect(
          verifyConsistency(m, n, proof, new MerkleTree(leaves.slice(0, m)).root(), tree.root()),
        ).toBe(true);
      }
    }
    expect(consistencyProofLength(0, 0)).toBe(0);
    expect(consistencyProofLength(5, 5)).toBe(0);
    expect(() => consistencyProofLength(6, 5)).toThrow(RangeError);

    // A proof whose length does not match the claimed sizes is rejected.
    const tree5 = new MerkleTree(leaves.slice(0, 5));
    const proof24 = new MerkleTree(leaves.slice(0, 4)).consistencyProof(2);
    expect(proof24.length).toBe(1);
    expect(consistencyProofLength(2, 5)).toBe(2);
    expect(
      verifyConsistency(
        2,
        5,
        proof24,
        new MerkleTree(leaves.slice(0, 2)).root(),
        tree5.root(),
      ),
    ).toBe(false);
  });

  it("documents the shape collision: (5, 10) and (5, 11) share a proof shape", () => {
    const leaves = Array.from({ length: 11 }, (_, index) => Buffer.from(`leaf-${index}`));
    const tree = new MerkleTree(leaves);
    const proof = tree.consistencyProof(5);
    const root5 = new MerkleTree(leaves.slice(0, 5)).root();
    const root10 = new MerkleTree(leaves.slice(0, 10)).root();
    const root11 = tree.root();
    expect(proof.length).toBe(consistencyProofLength(5, 10));
    expect(proof.length).toBe(consistencyProofLength(5, 11));
    // The proof authenticates the roots it was built for; the claimed size
    // alone does not authenticate n when the shapes collide. Callers take n
    // and the roots from a signed checkpoint (verifyConsistencyProofBundle).
    expect(verifyConsistency(5, 11, proof, root5, root11)).toBe(true);
    expect(verifyConsistency(5, 10, proof, root5, root10)).toBe(false);
    expect(verifyConsistency(5, 10, proof, root5, root11)).toBe(true);
  });
});
