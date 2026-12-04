use crate::{Frame, FrameKind, MAX_FRAME_BYTES};
use serde_json::json;
use snow::params::{CipherChoice, DHChoice, HashChoice, NoiseParams};
use snow::resolvers::{BoxedCryptoResolver, CryptoResolver, DefaultResolver, FallbackResolver};
use snow::types::{Cipher, Dh, Hash, Random};
use snow::{Builder, HandshakeState, TransportState};
use std::io::{Read, Write};
use thiserror::Error;

/// The one handshake suite this channel speaks.
pub const NOISE_PATTERN: &str = "Noise_XX_25519_ChaChaPoly_BLAKE2s";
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

/// The channel's static X25519 keypair. Not K1 and not K2: this key authenticates the transport.
#[derive(Clone)]
pub struct ChannelKey {
    private: Vec<u8>,
    public: Vec<u8>,
}

impl ChannelKey {
    pub fn generate() -> Result<Self, ChannelError> {
        let builder = Builder::with_resolver(params()?, resolver());
        let keypair = builder.generate_keypair().map_err(|e| ChannelError::Config(e.to_string()))?;
        Ok(Self { private: keypair.private, public: keypair.public })
    }

    pub fn from_parts(private: Vec<u8>, public: Vec<u8>) -> Result<Self, ChannelError> {
        if private.len() != 32 || public.len() != 32 {
            return Err(ChannelError::Config("channel key halves must be 32 bytes".to_string()));
        }
        Ok(Self { private, public })
    }

    pub fn public(&self) -> &[u8] {
        &self.public
    }

    fn private(&self) -> &[u8] {
        &self.private
    }

    pub fn fingerprint(&self) -> String {
        fingerprint_of(&self.public)
    }

    /// Persisted as hex halves so the host can print its fingerprint while it is at rest.
    pub fn to_json(&self) -> String {
        json!({ "private": hex::encode(&self.private), "public": hex::encode(&self.public) }).to_string()
    }

    pub fn from_json(raw: &str) -> Result<Self, ChannelError> {
        let value: serde_json::Value = serde_json::from_str(raw).map_err(|e| ChannelError::Config(e.to_string()))?;
        let field = |name: &str| -> Result<Vec<u8>, ChannelError> {
            let text = value
                .get(name)
                .and_then(|v| v.as_str())
                .ok_or_else(|| ChannelError::Config(format!("channel key is missing '{name}'")))?;
            hex::decode(text).map_err(|e| ChannelError::Config(e.to_string()))
        };
        Self::from_parts(field("private")?, field("public")?)
    }
}

/// The host half of the handshake. The host dials, so it speaks first.
pub struct HostHandshake {
    state: HandshakeState,
}

impl HostHandshake {
    pub fn new(key: &ChannelKey) -> Result<Self, ChannelError> {
        let builder = Builder::with_resolver(params()?, resolver())
            .local_private_key(key.private())
            .map_err(handshake_err)?;
        let state = builder.build_initiator().map_err(handshake_err)?;
        Ok(Self { state })
    }

    /// Run `XX` over an already connected stream and hand back the established channel.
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

    fn finish<S: Read + Write>(self, io: S) -> Result<Channel<S>, ChannelError> {
        let peer = self
            .state
            .get_remote_static()
            .ok_or_else(|| ChannelError::Handshake("handshake finished without a peer static key".to_string()))?
            .to_vec();
        let transport = self.state.into_transport_mode().map_err(handshake_err)?;
        Ok(Channel::new(io, transport, peer))
    }
}

/// The orchestrator half of the handshake.
pub struct OrchestratorHandshake {
    state: HandshakeState,
}

impl OrchestratorHandshake {
    pub fn new(key: &ChannelKey) -> Result<Self, ChannelError> {
        let builder = Builder::with_resolver(params()?, resolver())
            .local_private_key(key.private())
            .map_err(handshake_err)?;
        let state = builder.build_responder().map_err(handshake_err)?;
        Ok(Self { state })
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
        let transport = self.state.into_transport_mode().map_err(handshake_err)?;
        Ok(Channel::new(io, transport, peer))
    }
}

/// An established channel: everything sent through it is a Noise transport message.
pub struct Channel<S: Read + Write> {
    io: S,
    transport: TransportState,
    peer_static: Vec<u8>,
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
    fn new(io: S, transport: TransportState, peer_static: Vec<u8>) -> Self {
        let peer_fingerprint = fingerprint_of(&peer_static);
        Self { io, transport, peer_static, peer_fingerprint, rx: Vec::new(), pending: None }
    }

    pub fn peer_fingerprint(&self) -> &str {
        &self.peer_fingerprint
    }

    pub fn peer_static(&self) -> &[u8] {
        &self.peer_static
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
        assert_eq!(fingerprint, fingerprint_of(key.public()));
        assert_ne!(fingerprint, ChannelKey::generate().unwrap().fingerprint());
    }

    #[test]
    fn a_channel_key_round_trips_through_json() {
        let key = ChannelKey::generate().unwrap();
        let restored = ChannelKey::from_json(&key.to_json()).unwrap();
        assert_eq!(restored.fingerprint(), key.fingerprint());
        assert!(ChannelKey::from_json("{}").is_err());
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
