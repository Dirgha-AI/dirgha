//! RFC 6962 / RFC 9162 Merkle tree over ordered receipt-ledger entries.
//!
//! Rust mirror of `src/receipts/merkle.ts`. Domain separation matches
//! Certificate Transparency, not Bitcoin's pairwise duplication:
//!
//! ```text
//! leaf hash  = SHA256(0x00 || leaf_bytes)
//! node hash  = SHA256(0x01 || left || right)
//! empty tree = SHA256("")
//! split at the largest power of two strictly below n
//! ```
//!
//! The tree never duplicates an odd trailing leaf. A three-leaf tree is
//! `node(leaf0, node(leaf1, leaf2))`, not `node(node(leaf0, leaf1), node(leaf2,
//! leaf2))`; the shared chain/Merkle corpus pins that difference.
//!
//! Inclusion proofs are leaf-to-root sibling hashes and consistency proofs
//! follow the canonical RFC 6962 `PROOF` / `SUBPROOF` recursion, so roots and
//! proofs match independent implementations. Every verifier returns `false` on
//! malformed input instead of panicking.

use sha2::{Digest, Sha256};
use std::collections::HashMap;

/// Leaf domain-separation prefix.
pub const LEAF_PREFIX: u8 = 0x00;
/// Internal-node domain-separation prefix.
pub const NODE_PREFIX: u8 = 0x01;

/// `SHA256("")`, the root of an empty tree.
pub fn empty_root() -> [u8; 32] {
    Sha256::digest([]).into()
}

/// `SHA256(0x00 || bytes)`.
pub fn leaf_hash(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update([LEAF_PREFIX]);
    hasher.update(bytes);
    hasher.finalize().into()
}

/// `SHA256(0x01 || left || right)`.
pub fn node_hash(left: &[u8; 32], right: &[u8; 32]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update([NODE_PREFIX]);
    hasher.update(left);
    hasher.update(right);
    hasher.finalize().into()
}

/// Largest power of two strictly below `n`.
fn split_index(n: usize) -> usize {
    let mut k = 1usize;
    while k * 2 < n {
        k *= 2;
    }
    k
}

/// Immutable RFC 6962 tree over ordered leaf bytes.
#[derive(Debug, Clone)]
pub struct MerkleTree {
    hashes: Vec<[u8; 32]>,
    nodes: HashMap<(usize, usize), [u8; 32]>,
    root: [u8; 32],
}

impl MerkleTree {
    /// Build a tree over ordered leaf bytes.
    pub fn new<T: AsRef<[u8]>>(leaves: &[T]) -> Self {
        let hashes: Vec<[u8; 32]> = leaves.iter().map(|leaf| leaf_hash(leaf.as_ref())).collect();
        let mut tree = Self {
            hashes,
            nodes: HashMap::new(),
            root: empty_root(),
        };
        tree.root = tree.build(0, tree.hashes.len());
        tree
    }

    fn build(&mut self, lo: usize, hi: usize) -> [u8; 32] {
        let size = hi - lo;
        if size == 0 {
            return empty_root();
        }
        if size == 1 {
            return self.hashes[lo];
        }
        let mid = lo + split_index(size);
        let node = node_hash(&self.build(lo, mid), &self.build(mid, hi));
        self.nodes.insert((lo, hi), node);
        node
    }

    fn subtree_hash(&self, lo: usize, hi: usize) -> [u8; 32] {
        if hi - lo == 1 {
            return self.hashes[lo];
        }
        self.nodes
            .get(&(lo, hi))
            .copied()
            .expect("every multi-leaf subtree is built")
    }

    /// Number of leaves.
    pub fn tree_size(&self) -> usize {
        self.hashes.len()
    }

    /// Root bytes.
    pub fn root(&self) -> [u8; 32] {
        self.root
    }

    /// Root as lowercase hex.
    pub fn root_hex(&self) -> String {
        hex::encode(self.root)
    }

    /// Domain-separated hash of one leaf, as lowercase hex.
    pub fn leaf_hash_hex(&self, index: usize) -> Option<String> {
        self.hashes.get(index).map(hex::encode)
    }

    /// Leaf-to-root sibling hashes for `index`.
    pub fn inclusion_proof(&self, index: usize) -> Option<Vec<[u8; 32]>> {
        if index >= self.hashes.len() {
            return None;
        }
        Some(self.path(0, self.hashes.len(), index))
    }

    fn path(&self, lo: usize, hi: usize, index: usize) -> Vec<[u8; 32]> {
        if hi - lo == 1 {
            return Vec::new();
        }
        let mid = lo + split_index(hi - lo);
        let mut proof = if index < mid {
            self.path(lo, mid, index)
        } else {
            self.path(mid, hi, index)
        };
        proof.push(if index < mid {
            self.subtree_hash(mid, hi)
        } else {
            self.subtree_hash(lo, mid)
        });
        proof
    }

    /// RFC 6962 consistency proof between `first_size` and the tree size.
    pub fn consistency_proof(&self, first_size: usize) -> Option<Vec<[u8; 32]>> {
        let n = self.hashes.len();
        if first_size < 1 || first_size > n {
            return None;
        }
        if first_size == n {
            return Some(Vec::new());
        }
        Some(self.subproof(first_size, 0, n, true))
    }

    fn subproof(&self, m: usize, lo: usize, hi: usize, complete: bool) -> Vec<[u8; 32]> {
        let size = hi - lo;
        if m == size {
            return if complete {
                Vec::new()
            } else {
                vec![self.subtree_hash(lo, hi)]
            };
        }
        let mid = lo + split_index(size);
        if m <= mid - lo {
            let mut proof = self.subproof(m, lo, mid, complete);
            proof.push(self.subtree_hash(mid, hi));
            proof
        } else {
            let mut proof = self.subproof(m - (mid - lo), mid, hi, false);
            proof.push(self.subtree_hash(lo, mid));
            proof
        }
    }
}

/// Root of the tree over `leaves`.
pub fn merkle_root<T: AsRef<[u8]>>(leaves: &[T]) -> [u8; 32] {
    MerkleTree::new(leaves).root()
}

/// Sibling path for `index`.
pub fn inclusion_proof<T: AsRef<[u8]>>(leaves: &[T], index: usize) -> Option<Vec<[u8; 32]>> {
    MerkleTree::new(leaves).inclusion_proof(index)
}

/// RFC 6962 consistency proof between `first_size` and all leaves.
pub fn consistency_proof<T: AsRef<[u8]>>(
    leaves: &[T],
    first_size: usize,
) -> Option<Vec<[u8; 32]>> {
    MerkleTree::new(leaves).consistency_proof(first_size)
}

fn root_from_hex(value: &str) -> Option<[u8; 32]> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return None;
    }
    let bytes = hex::decode(value).ok()?;
    bytes.try_into().ok()
}

/// Verify that `leaf` is the `index`-th of `size` leaves under `root_hex`.
///
/// Malformed input, an inconsistent proof length or a wrong root returns
/// `false`; this function never panics.
pub fn verify_inclusion(
    leaf: &[u8],
    index: usize,
    size: usize,
    proof: &[[u8; 32]],
    root_hex: &str,
) -> bool {
    if size == 0 || index >= size {
        return false;
    }
    let Some(root) = root_from_hex(root_hex) else {
        return false;
    };
    let leaf_digest = leaf_hash(leaf);
    let mut consumed = 0usize;

    fn walk(
        leaf_index: usize,
        tree_size: usize,
        leaf_digest: &[u8; 32],
        proof: &[[u8; 32]],
        consumed: &mut usize,
    ) -> Option<[u8; 32]> {
        if tree_size == 1 {
            return Some(*leaf_digest);
        }
        let k = split_index(tree_size);
        if leaf_index < k {
            let left = walk(leaf_index, k, leaf_digest, proof, consumed)?;
            let right = *proof.get(*consumed)?;
            *consumed += 1;
            Some(node_hash(&left, &right))
        } else {
            let right = walk(leaf_index - k, tree_size - k, leaf_digest, proof, consumed)?;
            let left = *proof.get(*consumed)?;
            *consumed += 1;
            Some(node_hash(&left, &right))
        }
    }

    let Some(computed) = walk(index, size, &leaf_digest, proof, &mut consumed) else {
        return false;
    };
    consumed == proof.len() && computed == root
}

/// Verify an RFC 6962 consistency proof between sizes `m` and `n`.
///
/// Both roots are re-derived from the proof instead of trusted, mirroring
/// `verifyConsistency` in `src/receipts/merkle.ts`. An empty proof is only
/// valid for `m == n`.
pub fn verify_consistency(
    m: usize,
    n: usize,
    proof: &[[u8; 32]],
    first_root_hex: &str,
    second_root_hex: &str,
) -> bool {
    if m > n {
        return false;
    }
    let Some(first) = root_from_hex(first_root_hex) else {
        return false;
    };
    let Some(second) = root_from_hex(second_root_hex) else {
        return false;
    };
    if m == n {
        return proof.is_empty() && first == second;
    }
    if m == 0 {
        return proof.is_empty() && first == empty_root();
    }
    if proof.is_empty() {
        return false;
    }

    let mut nodes = proof.to_vec();
    if m & (m - 1) == 0 {
        nodes.insert(0, first);
    }
    let mut fn_index = m - 1;
    let mut sn_index = n - 1;
    while fn_index & 1 == 1 {
        fn_index >>= 1;
        sn_index >>= 1;
    }
    let mut frontier = nodes[0];
    let mut subtree = nodes[0];
    for node in &nodes[1..] {
        if sn_index == 0 {
            return false;
        }
        if fn_index & 1 == 1 || fn_index == sn_index {
            frontier = node_hash(node, &frontier);
            subtree = node_hash(node, &subtree);
            while fn_index & 1 == 0 && fn_index != 0 {
                fn_index >>= 1;
                sn_index >>= 1;
            }
        } else {
            subtree = node_hash(&subtree, node);
        }
        fn_index >>= 1;
        sn_index >>= 1;
    }
    sn_index == 0 && frontier == first && subtree == second
}

/// Lowercase hex for a sibling path.
pub fn proof_to_hex(proof: &[[u8; 32]]) -> Vec<String> {
    proof.iter().map(hex::encode).collect()
}

/// Parse 32-byte lowercase-hex path elements; malformed input is `None`.
pub fn proof_from_hex(proof: &[String]) -> Option<Vec<[u8; 32]>> {
    proof.iter().map(|node| root_from_hex(node)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEAVES_HEX: [&str; 8] = [
        "",
        "00",
        "10",
        "2021",
        "3031",
        "40414243",
        "5051525354555657",
        "606162636465666768696a6b6c6d6e6f",
    ];
    const ROOTS: [&str; 8] = [
        "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
        "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
        "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
        "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
        "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
        "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
        "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
        "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
    ];

    fn leaves(size: usize) -> Vec<Vec<u8>> {
        LEAVES_HEX[..size]
            .iter()
            .map(|value| hex::decode(value).unwrap())
            .collect()
    }

    #[test]
    fn matches_rfc6962_known_roots_without_odd_leaf_duplication() {
        assert_eq!(
            hex::encode(empty_root()),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        for size in 1..=8 {
            assert_eq!(
                MerkleTree::new(&leaves(size)).root_hex(),
                ROOTS[size - 1],
                "size {size}"
            );
        }
        // Three leaves split at 2 (largest power of two below 3), never at 1.
        let three = leaves(3);
        let split_two = node_hash(
            &node_hash(&leaf_hash(&three[0]), &leaf_hash(&three[1])),
            &leaf_hash(&three[2]),
        );
        let bitcoin_style = node_hash(
            &node_hash(&leaf_hash(&three[0]), &leaf_hash(&three[1])),
            &node_hash(&leaf_hash(&three[2]), &leaf_hash(&three[2])),
        );
        assert_eq!(merkle_root(&three), split_two);
        assert_ne!(merkle_root(&three), bitcoin_style);
    }

    #[test]
    fn inclusion_and_consistency_proofs_round_trip_and_reject_tampering() {
        let all = leaves(5);
        let root = merkle_root(&all);
        for index in 0..all.len() {
            let proof = MerkleTree::new(&all).inclusion_proof(index).unwrap();
            assert!(verify_inclusion(
                &all[index],
                index,
                all.len(),
                &proof,
                &hex::encode(root)
            ));
            let mut broken = proof.clone();
            broken[0][0] ^= 0x01;
            assert!(!verify_inclusion(
                &all[index],
                index,
                all.len(),
                &broken,
                &hex::encode(root)
            ));
            let mut short = proof.clone();
            short.pop();
            assert!(!verify_inclusion(
                &all[index],
                index,
                all.len(),
                &short,
                &hex::encode(root)
            ));
        }
        let first = merkle_root(&all[..2]);
        let proof = MerkleTree::new(&all).consistency_proof(2).unwrap();
        assert!(verify_consistency(
            2,
            all.len(),
            &proof,
            &hex::encode(first),
            &hex::encode(root)
        ));
        assert!(!verify_consistency(
            3,
            all.len(),
            &proof,
            &hex::encode(first),
            &hex::encode(root)
        ));
        assert!(verify_consistency(
            0,
            0,
            &[],
            &hex::encode(empty_root()),
            &hex::encode(empty_root())
        ));
    }
}
