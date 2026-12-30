//! `dirgha-channel` — the encrypted channel a Dirgha host dials out on.
//!
//! The host opens one outbound TCP connection to a relay and runs a Noise `XXhfs` handshake through
//! it, with the hybrid X25519 + ML-KEM-768 key exchange, followed by an ML-DSA-65 authentication
//! leg over the handshake transcript. The relay splices bytes and holds no key; everything after
//! the routing preamble is a Noise transport message, so the relay cannot read a verb, a command
//! or an observation.
//!
//! `XXhfs` is chosen because both sides transmit a static public key inside the handshake: the
//! host learns the orchestrator's identity and the orchestrator learns the host's, and neither is
//! visible to the relay. Identity is a hybrid key — a 32-byte X25519 public key plus an ML-DSA-65
//! public key — not a certificate name, so the thing a human compares out of band (a BLAKE3
//! fingerprint over both keys) is exactly the thing the handshake authenticated: there is no CA,
//! no hostname and no expiry to get wrong, and both confidentiality and authentication are
//! post-quantum hybrid.
//!
//! Two keys, again on purpose: this channel key authenticates the *transport*. It is not K1 (the
//! host identity that signs receipts) and not K2 (the operator credential that signs action
//! envelopes). Compromising one does not confer the other.

mod frame;
mod noise;
mod pairing;
mod session;
mod trust;

pub use frame::{Frame, FrameKind, MAX_FRAME_BYTES};
pub use noise::{
    fingerprint_of, fingerprint_of_hybrid, Channel, ChannelError, ChannelKey, HostHandshake,
    OrchestratorHandshake, CHANNEL_PQ_ALG, CHANNEL_PQ_PUBLIC_KEY_LEN, CHANNEL_PQ_SIGNATURE_LEN,
    NOISE_PATTERN,
};
pub use pairing::{display_fingerprint, normalize_fingerprint, PairingCheck, PairingFile, PairingRecord, PAIRING_SCHEMA};
pub use session::{
    ChannelRole, ReplayGuard, SessionHello, SessionId, MAX_TRACKED_ACTIONS, MAX_TRACKED_SESSIONS, SESSION_ID_HEX,
    SESSION_SCHEMA,
};
pub use trust::{
    ChannelTrust, HostPin, HostPins, PinCheck, RetiredKey, Revocation, MAX_RETIRED_KEYS, MAX_REVOCATIONS, PIN_SCHEMA,
    TRUST_SCHEMA,
};

/// The line each side sends in the clear before the handshake: `DIRGHA-RELAY/2 <slot> <role>`.
/// A slot routes one host connection to one orchestrator connection; it is not a payload.
/// Version 2 marks the hybrid X25519 + ML-KEM-768 suite: a version-1 peer is refused at the
/// preamble, never offered a classical fallback.
pub const RELAY_PREAMBLE: &str = "DIRGHA-RELAY/2";
/// The roles a relay pairs.
pub const ROLE_HOST: &str = "host";
/// The orchestrator side of a pair.
pub const ROLE_ORCHESTRATOR: &str = "orchestrator";
