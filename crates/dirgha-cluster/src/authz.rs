//! Enterprise authorization for `dirgha cluster`: RBAC roles, OIDC identity
//! mapping and role-bound peer enrollment.
//!
//! Builds on [`crate::discovery::ClusterAuth`]'s signed join tokens: a peer
//! first presents a valid join token, then its identity (OIDC claims or a
//! local role binding) is resolved to an [`RbacRole`] which gates the
//! operations the peer may invoke on the cluster.

use crate::discovery::DiscoveryError;
use ed25519_dalek::{Signature, SigningKey, Signer, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};

/// Coarse RBAC roles for cluster operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RbacRole {
    /// Run inference through the cluster; may not change topology.
    Inference,
    /// Join/partition nodes and rebalance layers, but not administer auth.
    Operator,
    /// Full control: auth administration, policy changes, node removal.
    Admin,
}

impl RbacRole {
    /// Whether this role may perform the named operation.
    pub fn allows(&self, operation: RbacOperation) -> bool {
        match operation {
            RbacOperation::RunInference => true,
            RbacOperation::RebalancePartition => *self >= RbacRole::Operator,
            RbacOperation::JoinNode | RbacOperation::RemoveNode | RbacOperation::ManageAuth => {
                *self >= RbacRole::Admin
            }
        }
    }
}

/// Operations gated by [`RbacRole`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RbacOperation {
    RunInference,
    RebalancePartition,
    JoinNode,
    RemoveNode,
    ManageAuth,
}

/// The minimum remaining time-to-live an OIDC identity must have to be
/// accepted (avoids granting a long role to an about-to-expiry token).
const MIN_IDENTITY_TTL_SEC: u64 = 30;

/// Validated OIDC ID-token claims for a cluster peer.
///
/// The transport layer verifies the JWT signature against the issuer's JWKS
/// before constructing this value; here we validate the claim payload
/// (issuer, audience, subject, expiry) and map it to an [`RbacRole`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OidcIdentity {
    pub issuer: String,
    pub audience: String,
    pub subject: String,
    pub email: Option<String>,
    /// Unix seconds at which the token expires.
    pub expires_unix_sec: u64,
    /// Cluster role assigned by the organization's claim-to-role mapping.
    pub role: RbacRole,
}

impl OidcIdentity {
    /// Validate claims against the expected issuer/audience at `now_unix_sec`.
    pub fn validate(
        &self,
        expected_issuer: &str,
        expected_audience: &str,
        now_unix_sec: u64,
    ) -> Result<(), DiscoveryError> {
        if self.issuer != expected_issuer {
            return Err(DiscoveryError::InvalidTokenFormat);
        }
        if self.audience != expected_audience {
            return Err(DiscoveryError::InvalidTokenFormat);
        }
        if self.expires_unix_sec <= now_unix_sec.saturating_add(MIN_IDENTITY_TTL_SEC) {
            return Err(DiscoveryError::TokenExpired);
        }
        if self.subject.is_empty() {
            return Err(DiscoveryError::InvalidTokenFormat);
        }
        Ok(())
    }

    pub fn role(&self) -> RbacRole {
        self.role
    }
}

/// A role binding for peers that authenticate locally (no OIDC issuer),
/// signed by the cluster administrator's Ed25519 key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoleBinding {
    /// Peer identity, typically its Ed25519 public key, hex-encoded.
    pub peer_pubkey_hex: String,
    pub role: RbacRole,
    /// Unix seconds at which the binding expires.
    pub expires_unix_sec: u64,
    /// Hex-encoded Ed25519 signature over the BLAKE3 digest of the binding.
    pub admin_sig_hex: String,
}

impl RoleBinding {
    fn binding_material(&self) -> String {
        format!(
            "DIRGHA-RBAC:{}:{}:{}",
            self.peer_pubkey_hex, self.role_namespace(), self.expires_unix_sec
        )
    }

    fn role_namespace(&self) -> String {
        serde_json::to_string(&self.role).unwrap_or_default()
    }

    /// Sign the binding with the administrator's key.
    pub fn sign_with(mut self, admin_key: &SigningKey) -> Self {
        let digest = blake3::hash(self.binding_material().as_bytes());
        let sig = admin_key.sign(digest.as_bytes());
        self.admin_sig_hex = hex::encode(sig.to_bytes());
        self
    }
    /// Verify the signature with the administrator's trusted key and the
    /// binding's expiry at `now_unix_sec`.
    pub fn verify(
        &self,
        admin_key: &VerifyingKey,
        now_unix_sec: u64,
    ) -> Result<(), DiscoveryError> {
        if self.expires_unix_sec <= now_unix_sec {
            return Err(DiscoveryError::TokenExpired);
        }
        let expected = blake3::hash(self.binding_material().as_bytes());
        let Ok(sig_bytes) = hex::decode(&self.admin_sig_hex) else {
            return Err(DiscoveryError::InvalidTokenFormat);
        };
        let Ok(sig_arr): Result<[u8; 64], _> = sig_bytes.try_into() else {
            return Err(DiscoveryError::InvalidTokenFormat);
        };
        admin_key
            .verify(expected.as_bytes(), &Signature::from_bytes(&sig_arr))
            .map_err(|_| DiscoveryError::InvalidTokenFormat)
    }
}

/// Resolve the effective role for an enrolled peer: OIDC identity first
/// (when present), otherwise the administrator's signed role binding.
pub fn resolve_peer_role(
    identity: Option<&OidcIdentity>,
    binding: Option<&RoleBinding>,
    expected_issuer: &str,
    expected_audience: &str,
    admin_key: &VerifyingKey,
    now_unix_sec: u64,
) -> Result<RbacRole, DiscoveryError> {
    match (identity, binding) {
        (Some(id), _) => {
            id.validate(expected_issuer, expected_audience, now_unix_sec)?;
            Ok(id.role())
        }
        (None, Some(b)) => {
            b.verify(admin_key, now_unix_sec)?;
            Ok(b.role)
        }
        (None, None) => Err(DiscoveryError::InvalidTokenFormat),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::SigningKey;

    fn identity(expires_unix_sec: u64, role: RbacRole) -> OidcIdentity {
        OidcIdentity {
            issuer: "https://sso.example.com".into(),
            audience: "dirgha-cluster".into(),
            subject: "user-42".into(),
            email: Some("user@example.com".into()),
            expires_unix_sec,
            role,
        }
    }

    #[test]
    fn rbac_role_ordering_and_permissions() {
        assert!(RbacRole::Inference.allows(RbacOperation::RunInference));
        assert!(!RbacRole::Inference.allows(RbacOperation::RebalancePartition));
        assert!(RbacRole::Operator.allows(RbacOperation::RebalancePartition));
        assert!(!RbacRole::Operator.allows(RbacOperation::JoinNode));
        assert!(RbacRole::Admin.allows(RbacOperation::ManageAuth));
    }

    #[test]
    fn oidc_identity_validates_issuer_audience_expiry() {
        let id = identity(2_000_000, RbacRole::Operator);
        assert!(id.validate("https://sso.example.com", "dirgha-cluster", 1_000_000).is_ok());
        assert!(id.validate("https://other.example.com", "dirgha-cluster", 1_000_000).is_err());
        assert!(id.validate("https://sso.example.com", "other-app", 1_000_000).is_err());
        // Expired or about to expire is rejected.
        assert!(id.validate("https://sso.example.com", "dirgha-cluster", 1_999_990).is_err());
    }

    fn test_key(seed: u8) -> SigningKey {
        let mut bytes = [0u8; 32];
        bytes[0] = seed;
        SigningKey::from_bytes(&bytes)
    }

    #[test]
    fn role_binding_signs_and_verifies() {
        let admin = test_key(1);
        let binding = RoleBinding {
            peer_pubkey_hex: "ab".repeat(32),
            role: RbacRole::Operator,
            expires_unix_sec: 2_000_000,
            admin_sig_hex: String::new(),
        }
        .sign_with(&admin);
        assert!(binding.verify(&admin.verifying_key(), 1_000_000).is_ok());
        assert!(binding.verify(&admin.verifying_key(), 2_000_000).is_err());

        // Tampered role invalidates the signature.
        let mut forged = binding.clone();
        forged.role = RbacRole::Admin;
        assert!(forged.verify(&admin.verifying_key(), 1_000_000).is_err());
        assert_ne!(test_key(3).verifying_key(), admin.verifying_key());
    }

    #[test]
    fn resolve_prefers_oidc_then_binding_then_error() {
        let admin = test_key(2);
        let id = identity(2_000_000, RbacRole::Operator);
        let binding = RoleBinding {
            peer_pubkey_hex: "cd".repeat(32),
            role: RbacRole::Inference,
            expires_unix_sec: 2_000_000,
            admin_sig_hex: String::new(),
        }
        .sign_with(&admin);

        assert_eq!(
            resolve_peer_role(
                Some(&id),
                Some(&binding),
                "https://sso.example.com",
                "dirgha-cluster",
                &admin.verifying_key(),
                1_000_000,
            )
            .unwrap(),
            RbacRole::Operator
        );
        assert_eq!(
            resolve_peer_role(
                None,
                Some(&binding),
                "https://sso.example.com",
                "dirgha-cluster",
                &admin.verifying_key(),
                1_000_000,
            )
            .unwrap(),
            RbacRole::Inference
        );
        assert!(resolve_peer_role(
            None,
            None,
            "https://sso.example.com",
            "dirgha-cluster",
            &admin.verifying_key(),
            1_000_000,
        )
        .is_err());
    }
}
