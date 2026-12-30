use crate::{Frame, FrameKind, MAX_FRAME_BYTES};
use serde_json::json;
use dirgha_core::{MlDsaSigningKey, SignatureAlg};
use snow::params::{CipherChoice, DHChoice, HashChoice, NoiseParams};
use snow::resolvers::{BoxedCryptoResolver, CryptoResolver, DefaultResolver, FallbackResolver};
use snow::types::{Cipher, Dh, Hash, Random};
use snow::{Builder, HandshakeState, TransportState};
use std::io::{Read, Write};
use thiserror::Error;

/// The one handshake suite this channel speaks: Noise `XXhfs` with the hybrid X25519 +
/// ML-KEM-768 key exchange (FIPS 203) over ChaChaPoly/BLAKE2s. One compiled-in suite, no
/// fallback: a peer speaking the old classical suite is refused at the handshake.
pub const NOISE_PATTERN: &str = "Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s";
/// ML-DSA parameter set for the channel's post-quantum static-key authentication.
pub const CHANNEL_PQ_ALG: SignatureAlg = SignatureAlg::MlDsa65;
/// Encoded ML-DSA-65 public-key length (FIPS 204 pkEncode).
pub const CHANNEL_PQ_PUBLIC_KEY_LEN: usize = dirgha_core::ML_DSA_65_PUBLIC_KEY_LEN;
/// Encoded ML-DSA-65 signature length (FIPS 204 sigEncode).
pub const CHANNEL_PQ_SIGNATURE_LEN: usize = dirgha_core::ML_DSA_65_SIGNATURE_LEN;
/// Domain label hashed into the channel identity fingerprint, so a fingerprint can never be
/// confused with a bare X25519 key hash.
const CHANNEL_IDENTITY_LABEL: &[u8] = b"dirgha.channel-identity/x25519+ml-dsa-65/v1";
/// Domain label signed by each side's post-quantum authentication message.
const CHANNEL_AUTH_LABEL: &[u8] = b"dirgha.channel-auth/x25519+ml-dsa-65/v1";
const AUTH_ROLE_INITIATOR: &[u8] = b"initiator";
const AUTH_ROLE_RESPONDER: &[u8] = b"responder";
/// A single Noise message, and therefore the most plaintext one chunk can carry.
const MAX_NOISE_MESSAGE: usize = 65_535;
/// Chunk size: `MAX_NOISE_MESSAGE` minus the two-byte chunk header and the 16-byte tag.
const MAX_CHUNK: usize = MAX_NOISE_MESSAGE - 32;
/// Bytes of BLAKE3 over the static public key shown to a human.
const FINGERPRINT_HEX: usize = 32;

#[derive(Debug, Error)]
pub enum ChannelError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("NOISE_CONFIG: {0}")]
    Config(String),
    #[error("NOISE_HANDSHAKE: {0}")]
    Handshake(String),
    #[error("NOISE_TRANSPORT: {0}")]
    Transport(String),
    #[error("NOISE_AUTH: {0}")]
    Authentication(String),
    #[error("FRAME_INVALID: {0}")]
    Frame(String),
    #[error("PAIRING_REQUIRED: no pairing record names this orchestrator (observed fingerprint {observed})")]
    Unpaired { observed: String },
    #[error("PAIRING_MISMATCH: paired fingerprint is {known} but the peer presented {observed}; both are printed and the connection is closed, never prompted")]
    PairingMismatch { known: String, observed: String },
    #[error("PEER_REVOKED: peer {fingerprint} was revoked at {at_unix} ({reason}) and is refused before any frame is read")]
    Revoked { fingerprint: String, reason: String, at_unix: u64 },
    #[error("SESSION_INVALID: {0}")]
    Session(String),
    #[error("REPLAY_REFUSED: {0}")]
    Replay(String),
}

/// A human-comparable fingerprint: BLAKE3 of the static public key, in four groups of eight hex
/// characters. Short enough to read down a phone line, long enough that guessing is not a thing.
pub fn fingerprint_of(public_key: &[u8]) -> String {
    let digest = blake3::hash(public_key).to_hex().to_string();
    let head = &digest[..FINGERPRINT_HEX];
    format!("{}-{}-{}-{}", &head[0..8], &head[8..16], &head[16..24], &head[24..32])
}

/// Fingerprint of a hybrid channel identity: BLAKE3 over a domain label followed by the
/// X25519 static public key and the ML-DSA-65 static public key. Both halves are covered, so a
/// paired fingerprint pins the classical and the post-quantum key together.
pub fn fingerprint_of_hybrid(x25519_public: &[u8], pq_public: &[u8]) -> String {
    let mut material =
        Vec::with_capacity(CHANNEL_IDENTITY_LABEL.len() + x25519_public.len() + pq_public.len());
    material.extend_from_slice(CHANNEL_IDENTITY_LABEL);
    material.extend_from_slice(x25519_public);
    material.extend_from_slice(pq_public);
    fingerprint_of(&material)
}

/// The channel's static hybrid identity: an X25519 keypair for the Noise handshake plus an
/// ML-DSA-65 keypair whose signature over the handshake transcript is the post-quantum
/// authentication leg. Not K1 and not K2: this key authenticates the transport.
#[derive(Clone)]
pub struct ChannelKey {
    private: Vec<u8>,
    public: Vec<u8>,
    pq_seed: [u8; 32],
    pq_public: Vec<u8>,
}

impl ChannelKey {
    pub fn generate() -> Result<Self, ChannelError> {
        let builder = Builder::with_resolver(params()?, resolver());
        let keypair = builder.generate_keypair().map_err(|e| ChannelError::Config(e.to_string()))?;
        let mut pq_seed = [0u8; 32];
        dirgha_core::fill_os_random_bytes(&mut pq_seed)
            .map_err(|e| ChannelError::Config(format!("OS randomness unavailable: {e}")))?;
        let pq_public = pq_signing_key(&pq_seed)?.public_key_bytes().to_vec();
        Self::from_parts(keypair.private, keypair.public, &pq_seed, pq_public)
    }

    fn from_parts(
        private: Vec<u8>,
        public: Vec<u8>,
        pq_seed: &[u8; 32],
        pq_public: Vec<u8>,
    ) -> Result<Self, ChannelError> {
        if private.len() != 32 || public.len() != 32 {
            return Err(ChannelError::Config("channel key halves must be 32 bytes".to_string()));
        }
        if pq_public.len() != CHANNEL_PQ_PUBLIC_KEY_LEN {
            return Err(ChannelError::Config(format!(
                "channel ML-DSA public key must be {CHANNEL_PQ_PUBLIC_KEY_LEN} bytes"
            )));
        }
        let derived = pq_signing_key(pq_seed)?.public_key_bytes().to_vec();
        if derived != pq_public {
            return Err(ChannelError::Config(
                "channel ML-DSA public key does not match its seed".to_string(),
            ));
        }
        Ok(Self { private, public, pq_seed: *pq_seed, pq_public })
    }

    pub fn public(&self) -> &[u8] {
        &self.public
    }

    fn private(&self) -> &[u8] {
        &self.private
    }

    /// The ML-DSA-65 public key half of the channel identity.
    pub fn pq_public(&self) -> &[u8] {
        &self.pq_public
    }

    pub fn fingerprint(&self) -> String {
        fingerprint_of_hybrid(&self.public, &self.pq_public)
    }

    /// Persisted as hex fields so the host can print its fingerprint while it is at rest.
    pub fn to_json(&self) -> String {
        json!({
            "private": hex::encode(&self.private),
            "public": hex::encode(&self.public),
            "pq_seed": hex::encode(self.pq_seed),
            "pq_public": hex::encode(&self.pq_public),
        })
        .to_string()
    }

    pub fn from_json(raw: &str) -> Result<Self, ChannelError> {
        let value: serde_json::Value = serde_json::from_str(raw).map_err(|e| ChannelError::Config(e.to_string()))?;
        let field = |name: &str| -> Result<Vec<u8>, ChannelError> {
            let text = value.get(name).and_then(|v| v.as_str()).ok_or_else(|| {
                ChannelError::Config(format!(
                    "channel key is missing '{name}' (classical-only keys are refused: issue a hybrid key)"
                ))
            })?;
            hex::decode(text).map_err(|e| ChannelError::Config(e.to_string()))
        };
        let pq_seed: [u8; 32] = field("pq_seed")?
            .try_into()
            .map_err(|_| ChannelError::Config("channel pq_seed must be 32 bytes".to_string()))?;
        Self::from_parts(field("private")?, field("public")?, &pq_seed, field("pq_public")?)
    }
}

fn pq_signing_key(seed: &[u8; 32]) -> Result<MlDsaSigningKey, ChannelError> {
    MlDsaSigningKey::from_seed(CHANNEL_PQ_ALG, seed).map_err(|e| ChannelError::Config(e.to_string()))
}

/// The host half of the handshake. The host dials, so it speaks first.
pub struct HostHandshake {
    state: HandshakeState,
    key: ChannelKey,
}

impl HostHandshake {
    pub fn new(key: &ChannelKey) -> Result<Self, ChannelError> {
        let builder = Builder::with_resolver(params()?, resolver())
            .local_private_key(key.private())
            .map_err(handshake_err)?;
        let state = builder.build_initiator().map_err(handshake_err)?;
        Ok(Self { state, key: key.clone() })
    }

    /// Run `XXhfs` over an already connected stream, then the ML-DSA authentication leg, and
    /// hand back the established channel.
    pub fn perform<S: Read + Write>(mut self, mut io: S) -> Result<Channel<S>, ChannelError> {
        let mut buf = vec![0u8; MAX_NOISE_MESSAGE];
        let len = self.state.write_message(&[], &mut buf).map_err(handshake_err)?;
        write_message(&mut io, &buf[..len])?;

        let second = read_message(&mut io)?;
        self.state.read_message(&second, &mut buf).map_err(handshake_err)?;

        let len = self.state.write_message(&[], &mut buf).map_err(handshake_err)?;
        write_message(&mut io, &buf[..len])?;

        self.finish(io)
    }

    fn finish<S: Read + Write>(self, mut io: S) -> Result<Channel<S>, ChannelError> {
        let peer = self
            .state
            .get_remote_static()
            .ok_or_else(|| ChannelError::Handshake("handshake finished without a peer static key".to_string()))?
            .to_vec();
        let handshake_hash = self.state.get_handshake_hash().to_vec();
        let mut transport = self.state.into_transport_mode().map_err(handshake_err)?;
        let peer_pq_public = exchange_auth(
            &mut io,
            &mut transport,
            true,
            &handshake_hash,
            self.key.public(),
            &peer,
            &self.key,
        )?;
        Ok(Channel::new(io, transport, peer, peer_pq_public))
    }
}

/// The orchestrator half of the handshake.
pub struct OrchestratorHandshake {
    state: HandshakeState,
    key: ChannelKey,
}

impl OrchestratorHandshake {
    pub fn new(key: &ChannelKey) -> Result<Self, ChannelError> {
        let builder = Builder::with_resolver(params()?, resolver())
            .local_private_key(key.private())
            .map_err(handshake_err)?;
        let state = builder.build_responder().map_err(handshake_err)?;
        Ok(Self { state, key: key.clone() })
    }

    pub fn perform<S: Read + Write>(mut self, mut io: S) -> Result<Channel<S>, ChannelError> {
        let mut buf = vec![0u8; MAX_NOISE_MESSAGE];

        let first = read_message(&mut io)?;
        self.state.read_message(&first, &mut buf).map_err(handshake_err)?;

        let len = self.state.write_message(&[], &mut buf).map_err(handshake_err)?;
        write_message(&mut io, &buf[..len])?;

        let third = read_message(&mut io)?;
        self.state.read_message(&third, &mut buf).map_err(handshake_err)?;

        let peer = self
            .state
            .get_remote_static()
            .ok_or_else(|| ChannelError::Handshake("handshake finished without a peer static key".to_string()))?
            .to_vec();
        let handshake_hash = self.state.get_handshake_hash().to_vec();
        let mut transport = self.state.into_transport_mode().map_err(handshake_err)?;
        let peer_pq_public = exchange_auth(
            &mut io,
            &mut transport,
            false,
            &handshake_hash,
            &peer,
            self.key.public(),
            &self.key,
        )?;
        Ok(Channel::new(io, transport, peer, peer_pq_public))
    }
}

/// The post-quantum authentication leg run inside the Noise transport, right after the hybrid
/// handshake and before any frame is accepted.
///
/// Each side sends its ML-DSA-65 public key and a signature over a transcript that binds the
/// Noise handshake hash (which covers both X25519 static keys, both ephemerals and the ML-KEM
/// elements), both X25519 static keys, the signer's ML-DSA key and a role tag. A party without
/// the static ML-DSA key cannot complete the leg, and a spliced handshake has different hashes
/// on the two halves, so signatures never verify across a man in the middle.
fn exchange_auth<S: Read + Write>(
    io: &mut S,
    transport: &mut TransportState,
    is_initiator: bool,
    handshake_hash: &[u8],
    initiator_static: &[u8],
    responder_static: &[u8],
    local: &ChannelKey,
) -> Result<Vec<u8>, ChannelError> {
    let local_role = if is_initiator { AUTH_ROLE_INITIATOR } else { AUTH_ROLE_RESPONDER };
    let peer_role = if is_initiator { AUTH_ROLE_RESPONDER } else { AUTH_ROLE_INITIATOR };

    let signing = pq_signing_key(&local.pq_seed)?;
    let transcript = auth_transcript(
        local_role,
        handshake_hash,
        initiator_static,
        responder_static,
        signing.public_key_bytes(),
    );
    let signature = signing
        .sign(&transcript)
        .map_err(|e| ChannelError::Authentication(format!("ML-DSA signing failed: {e}")))?;
    let mut own_message = Vec::with_capacity(CHANNEL_PQ_PUBLIC_KEY_LEN + CHANNEL_PQ_SIGNATURE_LEN);
    own_message.extend_from_slice(signing.public_key_bytes());
    own_message.extend_from_slice(&signature);

    let send = |io: &mut S, transport: &mut TransportState| -> Result<(), ChannelError> {
        let mut buf = vec![0u8; MAX_NOISE_MESSAGE];
        let len = transport.write_message(&own_message, &mut buf).map_err(transport_err)?;
        write_message(io, &buf[..len])
    };
    let receive = |io: &mut S, transport: &mut TransportState| -> Result<Vec<u8>, ChannelError> {
        let ciphertext = read_message(io)?;
        let mut plain = vec![0u8; MAX_NOISE_MESSAGE];
        let len = transport.read_message(&ciphertext, &mut plain).map_err(transport_err)?;
        plain.truncate(len);
        Ok(plain)
    };

    let verify_peer = |peer_message: Vec<u8>| -> Result<Vec<u8>, ChannelError> {
        if peer_message.len() != CHANNEL_PQ_PUBLIC_KEY_LEN + CHANNEL_PQ_SIGNATURE_LEN {
            return Err(ChannelError::Authentication(format!(
                "authentication message is {} bytes, expected {} (ML-DSA-65 key + signature)",
                peer_message.len(),
                CHANNEL_PQ_PUBLIC_KEY_LEN + CHANNEL_PQ_SIGNATURE_LEN
            )));
        }
        let (peer_pq_public, peer_signature) = peer_message.split_at(CHANNEL_PQ_PUBLIC_KEY_LEN);
        let peer_transcript = auth_transcript(
            peer_role,
            handshake_hash,
            initiator_static,
            responder_static,
            peer_pq_public,
        );
        if !dirgha_core::verify_ml_dsa_signature(
            CHANNEL_PQ_ALG,
            peer_pq_public,
            &peer_transcript,
            peer_signature,
            b"",
        ) {
            return Err(ChannelError::Authentication(
                "peer ML-DSA-65 signature over the handshake transcript did not verify".to_string(),
            ));
        }
        Ok(peer_pq_public.to_vec())
    };

    // The responder verifies the initiator's proof before answering. A forged initiator
    // therefore gets no reply at all, and the responder never writes an authentication
    // message into a channel whose owner is not reading one (on Windows, an anonymous pipe
    // holds only 4 KiB, so an unread 5 KiB reply deadlocks the handshake).
    if is_initiator {
        send(io, transport)?;
        let reply = receive(io, transport)?;
        verify_peer(reply)
    } else {
        let request = receive(io, transport)?;
        let peer_pq_public = verify_peer(request)?;
        send(io, transport)?;
        Ok(peer_pq_public)
    }
}

fn auth_transcript(
    role: &[u8],
    handshake_hash: &[u8],
    initiator_static: &[u8],
    responder_static: &[u8],
    signer_pq_public: &[u8],
) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(CHANNEL_AUTH_LABEL);
    out.push(0);
    out.extend_from_slice(role);
    out.push(0);
    out.extend_from_slice(handshake_hash);
    out.extend_from_slice(initiator_static);
    out.extend_from_slice(responder_static);
    out.extend_from_slice(signer_pq_public);
    out
}

/// An established channel: everything sent through it is a Noise transport message.
pub struct Channel<S: Read + Write> {
    io: S,
    transport: TransportState,
    peer_static: Vec<u8>,
    peer_pq_public: Vec<u8>,
    peer_fingerprint: String,
    /// Ciphertext read from the socket but not yet consumed as a message. Kept so a read that
    /// times out mid-message resumes exactly where it stopped instead of losing framing.
    rx: Vec<u8>,
    /// The chunks of a frame whose final chunk has not arrived yet.
    pending: Option<PendingFrame>,
}

#[derive(Default)]
struct PendingFrame {
    kind: Option<FrameKind>,
    body: Vec<u8>,
}

impl<S: Read + Write> Channel<S> {
    fn new(io: S, transport: TransportState, peer_static: Vec<u8>, peer_pq_public: Vec<u8>) -> Self {
        let peer_fingerprint = fingerprint_of_hybrid(&peer_static, &peer_pq_public);
        Self { io, transport, peer_static, peer_pq_public, peer_fingerprint, rx: Vec::new(), pending: None }
    }

    pub fn peer_fingerprint(&self) -> &str {
        &self.peer_fingerprint
    }

    pub fn peer_static(&self) -> &[u8] {
        &self.peer_static
    }

    /// The peer's ML-DSA-65 public key, proven by the authentication leg.
    pub fn peer_pq_public(&self) -> &[u8] {
        &self.peer_pq_public
    }

    /// The socket, for the two things a caller must set itself: a read timeout, and nothing else.
    /// A timeout is what makes [`Channel::try_recv`] return `Ok(None)` instead of blocking, which
    /// is how a host notices a dead peer while a command is still running. Set it *after* the
    /// handshake: the handshake reads with `read_exact`, which must not be interrupted.
    pub fn io_mut(&mut self) -> &mut S {
        &mut self.io
    }

    /// Bytes already read but not yet turned into a frame. Zero between frames.
    pub fn buffered_bytes(&self) -> usize {
        self.rx.len()
    }

    /// Send one logical frame, chunked to fit a Noise message.
    pub fn send(&mut self, frame: &Frame) -> Result<(), ChannelError> {
        if frame.body.len() > MAX_FRAME_BYTES {
            return Err(ChannelError::Frame(format!(
                "frame body of {} bytes exceeds the {MAX_FRAME_BYTES}-byte cap",
                frame.body.len()
            )));
        }
        let mut rest = frame.body.as_slice();
        let mut buf = vec![0u8; MAX_NOISE_MESSAGE];
        loop {
            let take = rest.len().min(MAX_CHUNK);
            let (chunk, tail) = rest.split_at(take);
            let more = !tail.is_empty();

            let mut plain = Vec::with_capacity(2 + take);
            plain.push(frame.kind.as_u8());
            plain.push(u8::from(more));
            plain.extend_from_slice(chunk);

            let len = self.transport.write_message(&plain, &mut buf).map_err(transport_err)?;
            write_message(&mut self.io, &buf[..len])?;

            if !more {
                return Ok(());
            }
            rest = tail;
        }
    }

    /// Give the stream back. A caller that has just written a refusal uses this to half-close
    /// and drain, so the peer reads the frame instead of a reset. Any bytes buffered mid-frame are
    /// discarded with the channel.
    pub fn into_io(self) -> S {
        self.io
    }

    /// Receive one logical frame, reassembling its chunks. Blocks until a whole frame arrives.
    pub fn recv(&mut self) -> Result<Frame, ChannelError> {
        loop {
            if let Some(frame) = self.try_recv()? {
                return Ok(frame);
            }
        }
    }

    /// Receive one logical frame if one is complete, `Ok(None)` if the socket has nothing yet.
    ///
    /// When the socket carries a read timeout, a timeout surfaces as `Ok(None)` — never as an
    /// error and never as lost bytes: partial messages and partial frames are kept in `rx` and
    /// `pending`. A closed peer is `Err(ChannelError::Io(_))` with `UnexpectedEof`.
    pub fn try_recv(&mut self) -> Result<Option<Frame>, ChannelError> {
        loop {
            let ciphertext = match self.next_message()? {
                Some(message) => message,
                None => return Ok(None),
            };
            let mut plain = vec![0u8; ciphertext.len()];
            let len = self.transport.read_message(&ciphertext, &mut plain).map_err(transport_err)?;
            plain.truncate(len);
            if plain.len() < 2 {
                return Err(ChannelError::Frame("chunk header truncated".to_string()));
            }

            let chunk_kind = FrameKind::from_u8(plain[0])
                .ok_or_else(|| ChannelError::Frame(format!("unknown frame kind {}", plain[0])))?;
            let pending = self.pending.get_or_insert_with(PendingFrame::default);
            match pending.kind {
                Some(seen) if seen != chunk_kind => {
                    return Err(ChannelError::Frame("chunks of one frame disagreed on its kind".to_string()))
                }
                _ => pending.kind = Some(chunk_kind),
            }

            if pending.body.len() + (plain.len() - 2) > MAX_FRAME_BYTES {
                return Err(ChannelError::Frame("frame exceeds the size cap".to_string()));
            }
            pending.body.extend_from_slice(&plain[2..]);

            if plain[1] == 0 {
                let done = self.pending.take().unwrap_or_default();
                return Ok(Some(Frame { kind: done.kind.unwrap_or(chunk_kind), body: done.body }));
            }
        }
    }

    /// Pull one length-prefixed Noise message out of `rx`, or `Ok(None)` if the socket has nothing
    /// more for now. A timeout leaves `rx` untouched at whatever prefix arrived.
    fn next_message(&mut self) -> Result<Option<Vec<u8>>, ChannelError> {
        if self.rx.len() < 4 && !self.fill(4)? {
            return Ok(None);
        }
        let len = u32::from_be_bytes([self.rx[0], self.rx[1], self.rx[2], self.rx[3]]) as usize;
        if len == 0 || len > MAX_NOISE_MESSAGE {
            return Err(ChannelError::Frame(format!("channel message length {len} out of range")));
        }
        if self.rx.len() < 4 + len && !self.fill(4 + len)? {
            return Ok(None);
        }
        let mut rest = self.rx.split_off(4);
        let tail = rest.split_off(len);
        self.rx = tail;
        Ok(Some(rest))
    }

    /// Read until `needed` bytes are buffered. Returns false when the socket timed out first.
    fn fill(&mut self, needed: usize) -> Result<bool, ChannelError> {
        let mut buf = [0u8; 8 * 1024];
        while self.rx.len() < needed {
            match self.io.read(&mut buf) {
                Ok(0) => {
                    return Err(ChannelError::Io(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "the peer closed the channel",
                    )))
                }
                Ok(read) => self.rx.extend_from_slice(&buf[..read]),
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        || error.kind() == std::io::ErrorKind::TimedOut =>
                {
                    return Ok(false)
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(ChannelError::Io(error)),
            }
        }
        Ok(true)
    }
}

/// Entropy for ephemeral keypairs and static key generation, taken from the OS through
/// `dirgha-core` rather than through snow's `getrandom` backend. That backend needs `dlltool` on
/// windows-gnu, which this project does not require of a build machine; the RNG is the only piece
/// that needs replacing, and `FallbackResolver` keeps snow's own primitives for everything else.
struct OsEntropyResolver;

impl CryptoResolver for OsEntropyResolver {
    fn resolve_rng(&self) -> Option<Box<dyn Random>> {
        Some(Box::new(OsEntropy))
    }

    fn resolve_dh(&self, _choice: &DHChoice) -> Option<Box<dyn Dh>> {
        None
    }

    fn resolve_hash(&self, _choice: &HashChoice) -> Option<Box<dyn Hash>> {
        None
    }

    fn resolve_cipher(&self, _choice: &CipherChoice) -> Option<Box<dyn Cipher>> {
        None
    }
}

struct OsEntropy;

impl Random for OsEntropy {
    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), snow::Error> {
        dirgha_core::fill_os_random_bytes(dest).map_err(|_| snow::Error::Rng)
    }
}

fn resolver() -> BoxedCryptoResolver {
    Box::new(FallbackResolver::new(Box::new(OsEntropyResolver), Box::new(DefaultResolver)))
}

fn params() -> Result<NoiseParams, ChannelError> {
    NOISE_PATTERN
        .parse()
        .map_err(|e: snow::Error| ChannelError::Config(e.to_string()))
}

fn handshake_err(error: snow::Error) -> ChannelError {
    ChannelError::Handshake(error.to_string())
}

fn transport_err(error: snow::Error) -> ChannelError {
    ChannelError::Transport(error.to_string())
}

fn write_message<S: Write>(io: &mut S, bytes: &[u8]) -> Result<(), ChannelError> {
    io.write_all(&(bytes.len() as u32).to_be_bytes())?;
    io.write_all(bytes)?;
    io.flush()?;
    Ok(())
}

fn read_message<S: Read>(io: &mut S) -> Result<Vec<u8>, ChannelError> {
    let mut len = [0u8; 4];
    io.read_exact(&mut len)?;
    let len = u32::from_be_bytes(len) as usize;
    if len == 0 || len > MAX_NOISE_MESSAGE {
        return Err(ChannelError::Frame(format!("channel message length {len} out of range")));
    }
    let mut buf = vec![0u8; len];
    io.read_exact(&mut buf)?;
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprints_are_grouped_and_stable() {
        let key = ChannelKey::generate().unwrap();
        let fingerprint = key.fingerprint();
        assert_eq!(fingerprint.len(), 35, "{fingerprint}");
        assert_eq!(fingerprint.matches('-').count(), 3);
        assert_eq!(fingerprint, fingerprint_of_hybrid(key.public(), key.pq_public()));
        assert_eq!(key.pq_public().len(), CHANNEL_PQ_PUBLIC_KEY_LEN);
        assert_ne!(fingerprint, ChannelKey::generate().unwrap().fingerprint());
    }

    #[test]
    fn a_channel_key_round_trips_through_json() {
        let key = ChannelKey::generate().unwrap();
        let restored = ChannelKey::from_json(&key.to_json()).unwrap();
        assert_eq!(restored.fingerprint(), key.fingerprint());
        assert!(ChannelKey::from_json("{}").is_err());
    }

    struct Duplex {
        reader: std::io::PipeReader,
        writer: std::io::PipeWriter,
    }

    impl Read for Duplex {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.reader.read(buf)
        }
    }

    impl Write for Duplex {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.writer.write(buf)
        }
        fn flush(&mut self) -> std::io::Result<()> {
            self.writer.flush()
        }
    }

    fn in_memory_handshake() -> (TransportState, TransportState, Vec<u8>, Vec<u8>) {
        let host_key = ChannelKey::generate().unwrap();
        let orch_key = ChannelKey::generate().unwrap();
        let mut host = Builder::with_resolver(params().unwrap(), resolver())
            .local_private_key(host_key.private())
            .unwrap()
            .build_initiator()
            .unwrap();
        let mut orch = Builder::with_resolver(params().unwrap(), resolver())
            .local_private_key(orch_key.private())
            .unwrap()
            .build_responder()
            .unwrap();
        let mut buf = vec![0u8; MAX_NOISE_MESSAGE];
        let mut out = vec![0u8; MAX_NOISE_MESSAGE];
        let len = host.write_message(&[], &mut buf).unwrap();
        orch.read_message(&buf[..len], &mut out).unwrap();
        let len = orch.write_message(&[], &mut buf).unwrap();
        host.read_message(&buf[..len], &mut out).unwrap();
        let len = host.write_message(&[], &mut buf).unwrap();
        orch.read_message(&buf[..len], &mut out).unwrap();
        let host_hash = host.get_handshake_hash().to_vec();
        let orch_hash = orch.get_handshake_hash().to_vec();
        assert_eq!(host_hash, orch_hash, "both sides must hash the same transcript");
        (
            host.into_transport_mode().unwrap(),
            orch.into_transport_mode().unwrap(),
            host_hash,
            orch_hash,
        )
    }

    #[test]
    fn exchange_auth_rejects_a_forged_ml_dsa_signature() {
        let host_key = ChannelKey::generate().unwrap();
        let orch_key = ChannelKey::generate().unwrap();
        let (mut host_transport, mut orch_transport, host_hash, orch_hash) = in_memory_handshake();

        let (h_r, o_w) = std::io::pipe().unwrap();
        let (o_r, h_w) = std::io::pipe().unwrap();
        let mut host_io = Duplex { reader: h_r, writer: h_w };
        let mut orch_io = Duplex { reader: o_r, writer: o_w };

        let orch_key_for_thread = orch_key.clone();
        let host_public = host_key.public().to_vec();
        let responder = std::thread::spawn(move || {
            exchange_auth(
                &mut orch_io,
                &mut orch_transport,
                false,
                &orch_hash,
                &host_public,
                orch_key_for_thread.public(),
                &orch_key_for_thread,
            )
            .map(|_| ())
        });

        // The initiator presents an ML-DSA key with a signature that does not verify
        // over the transcript; the responder must reject it in the ML-DSA check.
        let forger = MlDsaSigningKey::from_seed(CHANNEL_PQ_ALG, &[9u8; 32]).unwrap();
        let transcript = auth_transcript(
            AUTH_ROLE_INITIATOR,
            &host_hash,
            host_key.public(),
            orch_key.public(),
            forger.public_key_bytes(),
        );
        let mut signature = forger.sign(&transcript).unwrap();
        signature[0] ^= 0x01;
        let mut forged = forger.public_key_bytes().to_vec();
        forged.extend_from_slice(&signature);
        let mut cipher = vec![0u8; MAX_NOISE_MESSAGE];
        let len = host_transport.write_message(&forged, &mut cipher).unwrap();
        write_message(&mut host_io, &cipher[..len]).unwrap();

        let result = responder.join().unwrap();
        match result {
            Err(ChannelError::Authentication(message)) => {
                assert!(message.contains("did not verify"), "unexpected message: {message}")
            }
            other => panic!("expected a NOISE_AUTH refusal, got {other:?}"),
        }
    }

    #[test]
    fn a_real_classical_snow_peer_cannot_complete_the_hybrid_handshake() {
        use std::net::{TcpListener, TcpStream};

        let orch_key = ChannelKey::generate().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            OrchestratorHandshake::new(&orch_key).unwrap().perform(stream).map(|_| ())
        });

        let host_key = ChannelKey::generate().unwrap();
        let classical: NoiseParams = "Noise_XX_25519_ChaChaPoly_BLAKE2s".parse().unwrap();
        let mut host = Builder::with_resolver(classical, resolver())
            .local_private_key(host_key.private())
            .unwrap()
            .build_initiator()
            .unwrap();
        let mut stream = TcpStream::connect(addr).unwrap();
        let mut buf = vec![0u8; MAX_NOISE_MESSAGE];
        let len = host.write_message(&[], &mut buf).unwrap();
        write_message(&mut stream, &buf[..len]).unwrap();
        let mut length = [0u8; 4];
        assert!(
            stream.read_exact(&mut length).is_err(),
            "the hybrid orchestrator must close on a classical msg1, not answer it"
        );
        assert!(server.join().unwrap().is_err());
    }

    #[test]
    fn a_large_frame_is_chunked_and_reassembled() {
        use std::net::{TcpListener, TcpStream};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let host_key = ChannelKey::generate().unwrap();
        let orchestrator_key = ChannelKey::generate().unwrap();
        let host_fingerprint = host_key.fingerprint();
        let orchestrator_fingerprint = orchestrator_key.fingerprint();

        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut channel = OrchestratorHandshake::new(&orchestrator_key).unwrap().perform(stream).unwrap();
            assert_eq!(channel.peer_fingerprint(), host_fingerprint);
            let frame = channel.recv().unwrap();
            assert_eq!(frame.kind, FrameKind::Action);
            channel.send(&Frame::new(FrameKind::Observation, frame.body)).unwrap();
        });

        let stream = TcpStream::connect(addr).unwrap();
        let mut channel = HostHandshake::new(&host_key).unwrap().perform(stream).unwrap();
        assert_eq!(channel.peer_fingerprint(), orchestrator_fingerprint);

        let body = vec![b'x'; 300_000];
        channel.send(&Frame::new(FrameKind::Action, body.clone())).unwrap();
        let echoed = channel.recv().unwrap();
        assert_eq!(echoed.kind, FrameKind::Observation);
        assert_eq!(echoed.body.len(), body.len());
        assert_eq!(echoed.body, body);
        server.join().unwrap();
    }
}
