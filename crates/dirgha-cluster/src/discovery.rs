//! Cluster discovery, node hardware profiling, and cryptographic membership handshake.

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use std::collections::BTreeSet;
use std::net::{SocketAddr, UdpSocket};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug, Error)]
pub enum DiscoveryError {
    #[error("Node verification failed: {0}")]
    VerificationFailed(String),
    #[error("Invalid token format")]
    InvalidTokenFormat,
    #[error("Node not found in topology: {0}")]
    NodeNotFound(String),
    #[error("Token expired")]
    TokenExpired,
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Serialization error: {0}")]
    Serialization(String),
    #[error("Invalid announcement: {0}")]
    InvalidAnnouncement(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ComputeBackend {
    Metal,
    Cuda,
    Rocm,
    Cpu,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClusterNode {
    pub node_id: String,
    pub name: String,
    pub addr: String,
    pub available_memory_bytes: u64,
    pub backend: ComputeBackend,
    pub pubkey_fingerprint: String,
    pub last_seen_unix_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClusterTopology {
    pub cluster_id: String,
    pub cluster_name: String,
    pub leader_node_id: String,
    pub nodes: Vec<ClusterNode>,
    pub created_at_unix_ms: u64,
}

impl ClusterTopology {
    pub fn new(cluster_name: &str, leader: ClusterNode) -> Self {
        let cluster_id = format!("cluster_{}", &blake3::hash(cluster_name.as_bytes()).to_hex().as_str()[..16]);
        let leader_id = leader.node_id.clone();
        let created_at_unix_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        Self {
            cluster_id,
            cluster_name: cluster_name.to_string(),
            leader_node_id: leader_id,
            nodes: vec![leader],
            created_at_unix_ms,
        }
    }

    pub fn total_cluster_memory(&self) -> u64 {
        self.nodes.iter().map(|n| n.available_memory_bytes).sum()
    }

    pub fn add_or_update_node(&mut self, node: ClusterNode) {
        if let Some(existing) = self.nodes.iter_mut().find(|n| n.node_id == node.node_id) {
            *existing = node;
        } else {
            self.nodes.push(node);
        }
    }

    pub fn remove_node(&mut self, node_id: &str) -> bool {
        let prev_len = self.nodes.len();
        self.nodes.retain(|n| n.node_id != node_id);
        self.nodes.len() < prev_len
    }
}

pub struct ClusterAuth;

impl ClusterAuth {
    pub fn generate_join_token(signing_key: &SigningKey, cluster_id: &str, expire_unix_sec: u64) -> String {
        let msg = format!("{}:{}", cluster_id, expire_unix_sec);
        let sig: Signature = signing_key.sign(msg.as_bytes());
        let pubkey_hex = hex::encode(signing_key.verifying_key().as_bytes());
        let sig_hex = hex::encode(sig.to_bytes());
        format!("dirgha-join_{}:{}:{}:{}", cluster_id, expire_unix_sec, pubkey_hex, sig_hex)
    }

    pub fn verify_join_token(
        token: &str,
        expected_cluster_id: &str,
        current_unix_sec: u64,
        trusted_leader_pubkey: Option<&[u8; 32]>,
    ) -> Result<(), DiscoveryError> {
        let trimmed = token.strip_prefix("dirgha-join_").ok_or(DiscoveryError::InvalidTokenFormat)?;
        let parts: Vec<&str> = trimmed.split(':').collect();
        if parts.len() != 4 {
            return Err(DiscoveryError::InvalidTokenFormat);
        }

        let cluster_id = parts[0];
        let expire_sec: u64 = parts[1].parse().map_err(|_| DiscoveryError::InvalidTokenFormat)?;
        let pubkey_hex = parts[2];
        let sig_hex = parts[3];

        if cluster_id != expected_cluster_id {
            return Err(DiscoveryError::VerificationFailed("Cluster ID mismatch".into()));
        }
        if current_unix_sec > expire_sec {
            return Err(DiscoveryError::VerificationFailed("Token expired".into()));
        }

        let pubkey_bytes = hex::decode(pubkey_hex).map_err(|_| DiscoveryError::InvalidTokenFormat)?;
        let pubkey_arr: [u8; 32] = pubkey_bytes.try_into().map_err(|_| DiscoveryError::InvalidTokenFormat)?;

        if let Some(trusted) = trusted_leader_pubkey
            && &pubkey_arr != trusted
        {
            return Err(DiscoveryError::VerificationFailed("Untrusted leader public key".into()));
        }
        let verifying_key = VerifyingKey::from_bytes(&pubkey_arr).map_err(|e| DiscoveryError::VerificationFailed(e.to_string()))?;

        let sig_bytes = hex::decode(sig_hex).map_err(|_| DiscoveryError::InvalidTokenFormat)?;
        let sig_arr: [u8; 64] = sig_bytes.try_into().map_err(|_| DiscoveryError::InvalidTokenFormat)?;
        let signature = Signature::from_bytes(&sig_arr);

        let msg = format!("{}:{}", cluster_id, expire_sec);
        verifying_key.verify(msg.as_bytes(), &signature)
            .map_err(|e| DiscoveryError::VerificationFailed(format!("Signature invalid: {}", e)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_join_token_lifecycle() {
        let key_bytes = [0x42u8; 32];
        let signing_key = SigningKey::from_bytes(&key_bytes);
        let pubkey = *signing_key.verifying_key().as_bytes();
        let cluster_id = "cluster_12345678abcdef";
        let expire_sec = 2000000000;

        let token = ClusterAuth::generate_join_token(&signing_key, cluster_id, expire_sec);
        assert!(token.starts_with("dirgha-join_cluster_12345678abcdef:"));

        // Valid verification with trusted key
        assert!(ClusterAuth::verify_join_token(&token, cluster_id, 1999999999, Some(&pubkey)).is_ok());

        // Valid verification without explicit trusted key
        assert!(ClusterAuth::verify_join_token(&token, cluster_id, 1999999999, None).is_ok());

        // Expired token rejection
        assert!(ClusterAuth::verify_join_token(&token, cluster_id, 2000000001, Some(&pubkey)).is_err());

        // Cluster ID mismatch rejection
        assert!(ClusterAuth::verify_join_token(&token, "cluster_other", 1999999999, Some(&pubkey)).is_err());

        // Untrusted leader key rejection
        let fake_key = [0x99; 32];
        assert!(ClusterAuth::verify_join_token(&token, cluster_id, 1999999999, Some(&fake_key)).is_err());
    }
}


// ---------------------------------------------------------------------------
// Signed UDP discovery on port 54124 (std::net, no external crates).
// ---------------------------------------------------------------------------

pub const DISCOVERY_PORT: u16 = 54124;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveryAnnouncement {
    pub node: ClusterNode,
    pub cluster_id: String,
    pub expire_unix_sec: u64,
    pub pubkey_hex: String,
    pub signature_hex: String,
}

impl ClusterAuth {
    /// Signs `node_id:addr:cluster_id:expiry` with the node's Ed25519 key.
    pub fn sign_announcement(
        signing_key: &SigningKey,
        node: &ClusterNode,
        cluster_id: &str,
        expire_unix_sec: u64,
    ) -> DiscoveryAnnouncement {
        let msg = format!("{}:{}:{}:{}", node.node_id, node.addr, cluster_id, expire_unix_sec);
        let sig: Signature = signing_key.sign(msg.as_bytes());
        DiscoveryAnnouncement {
            node: node.clone(),
            cluster_id: cluster_id.to_string(),
            expire_unix_sec,
            pubkey_hex: hex::encode(signing_key.verifying_key().as_bytes()),
            signature_hex: hex::encode(sig.to_bytes()),
        }
    }

    /// Verifies signature, expiry and (optionally) a trusted-pubkey allowlist.
    pub fn verify_announcement(
        announcement: &DiscoveryAnnouncement,
        trusted_keys: Option<&BTreeSet<[u8; 32]>>,
    ) -> Result<(), DiscoveryError> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
        if now > announcement.expire_unix_sec {
            return Err(DiscoveryError::InvalidAnnouncement("expired".into()));
        }
        let key_bytes = hex::decode(&announcement.pubkey_hex)
            .map_err(|e| DiscoveryError::InvalidAnnouncement(e.to_string()))?;
        let key_arr: [u8; 32] = key_bytes.try_into()
            .map_err(|_| DiscoveryError::InvalidAnnouncement("bad pubkey length".into()))?;
        if let Some(trusted) = trusted_keys {
            if !trusted.contains(&key_arr) {
                return Err(DiscoveryError::InvalidAnnouncement("untrusted node key".into()));
            }
        }
        let verifying = VerifyingKey::from_bytes(&key_arr)
            .map_err(|e| DiscoveryError::InvalidAnnouncement(e.to_string()))?;
        let sig_bytes = hex::decode(&announcement.signature_hex)
            .map_err(|e| DiscoveryError::InvalidAnnouncement(e.to_string()))?;
        let sig_arr: [u8; 64] = sig_bytes.try_into()
            .map_err(|_| DiscoveryError::InvalidAnnouncement("bad signature length".into()))?;
        let msg = format!("{}:{}:{}:{}", announcement.node.node_id, announcement.node.addr,
                          announcement.cluster_id, announcement.expire_unix_sec);
        verifying.verify(msg.as_bytes(), &Signature::from_bytes(&sig_arr))
            .map_err(|e| DiscoveryError::InvalidAnnouncement(format!("bad signature: {}", e)))
    }
}

/// UDP discovery service bound to `addr` (use `0.0.0.0:54124` on a LAN node).
pub struct DiscoveryService {
    socket: UdpSocket,
    trusted_keys: BTreeSet<[u8; 32]>,
}

impl DiscoveryService {
    pub fn bind(addr: &str, trusted_keys: BTreeSet<[u8; 32]>) -> Result<Self, DiscoveryError> {
        let socket = UdpSocket::bind(addr)?;
        socket.set_read_timeout(Some(Duration::from_secs(2)))?;
        socket.set_broadcast(true)?;
        Ok(Self { socket, trusted_keys })
    }

    /// Broadcasts a signed announcement to the local network.
    pub fn announce(&self, announcement: &DiscoveryAnnouncement) -> Result<(), DiscoveryError> {
        let bytes = serde_json::to_vec(announcement)
            .map_err(|e| DiscoveryError::Serialization(e.to_string()))?;
        self.socket.send_to(&bytes, ("255.255.255.255", DISCOVERY_PORT))?;
        Ok(())
    }

    /// Receives and verifies the next announcement.
    pub fn recv_announcement(&self) -> Result<(DiscoveryAnnouncement, SocketAddr), DiscoveryError> {
        let mut buf = [0u8; 8192];
        let (len, from) = self.socket.recv_from(&mut buf)?;
        let announcement: DiscoveryAnnouncement = serde_json::from_slice(&buf[..len])
            .map_err(|e| DiscoveryError::Serialization(e.to_string()))?;
        ClusterAuth::verify_announcement(&announcement, Some(&self.trusted_keys))?;
        Ok((announcement, from))
    }
}

#[cfg(test)]
mod discovery_udp_tests {
    use super::*;

    fn node() -> ClusterNode {
        ClusterNode {
            node_id: "node-a".into(), name: "A".into(), addr: "127.0.0.1:54125".into(),
            available_memory_bytes: 8 * 1024 * 1024 * 1024, backend: ComputeBackend::Cpu,
            pubkey_fingerprint: "test".into(),
            last_seen_unix_ms: 0,
        }
    }

    #[test]
    fn signed_announcement_verification() {
        let key = SigningKey::from_bytes(&[0x11; 32]);
        let trusted: BTreeSet<[u8; 32]> = [*key.verifying_key().as_bytes()].into_iter().collect();
        let ann = ClusterAuth::sign_announcement(&key, &node(), "cluster_test", 2000000000);
        assert!(ClusterAuth::verify_announcement(&ann, Some(&trusted)).is_ok());
        let other: BTreeSet<[u8; 32]> = [[0x77; 32]].into_iter().collect();
        assert!(ClusterAuth::verify_announcement(&ann, Some(&other)).is_err());
        let mut tampered = ann.clone();
        tampered.node.addr = "127.0.0.1:9999".into();
        assert!(ClusterAuth::verify_announcement(&tampered, Some(&trusted)).is_err());
    }

    #[test]
    fn udp_loopback_announcement() {
        let key = SigningKey::from_bytes(&[0x22; 32]);
        let trusted: BTreeSet<[u8; 32]> = [*key.verifying_key().as_bytes()].into_iter().collect();
        let ann = ClusterAuth::sign_announcement(&key, &node(), "cluster_test", 2000000000);
        let service = DiscoveryService::bind("127.0.0.1:0", trusted).expect("bind");
        let port = service.socket.local_addr().expect("addr").port();
        let sender = UdpSocket::bind("127.0.0.1:0").expect("sender");
        let bytes = serde_json::to_vec(&ann).expect("serialize");
        sender.send_to(&bytes, ("127.0.0.1", port)).expect("send");
        let (received, _) = service.recv_announcement().expect("recv");
        assert_eq!(received.node.node_id, "node-a");
    }
}
