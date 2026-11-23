//! Wire protocol and binary frame serialization for zero-copy tensor activation transfers.

use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use thiserror::Error;

pub const DIRGHA_MAGIC: u32 = 0x44495247; // 'DIRG'
pub const PROTOCOL_VERSION: u16 = 1;
pub const HEADER_SIZE: usize = 70;
pub const LENGTH_PREFIX_SIZE: usize = 4; // u32 big-endian total frame length

/// Maximum single frame payload size (64 MB). Frames larger than this are
/// rejected to bound memory allocation on untrusted connections.
pub const MAX_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum TransportError {
    #[error("Invalid magic number: expected 0x{DIRGHA_MAGIC:08X}, got 0x{0:08X}")]
    InvalidMagic(u32),
    #[error("Unsupported protocol version: {0}")]
    UnsupportedVersion(u16),
    #[error("Packet length mismatch: expected {expected}, actual {actual}")]
    LengthMismatch { expected: usize, actual: usize },
    #[error("Checksum verification failed")]
    ChecksumFailed,
    #[error("Serialization error: {0}")]
    Serialization(String),
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Payload too large: {0} bytes (max {MAX_PAYLOAD_BYTES})")]
    PayloadTooLarge(usize),
    #[error("Connection closed")]
    ConnectionClosed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum PacketType {
    Handshake = 1,
    Ping = 2,
    ActivationForward = 3,
    ActivationResult = 4,
    Error = 5,
}

impl TryFrom<u8> for PacketType {
    type Error = TransportError;

    fn try_from(val: u8) -> Result<Self, TransportError> {
        match val {
            1 => Ok(PacketType::Handshake),
            2 => Ok(PacketType::Ping),
            3 => Ok(PacketType::ActivationForward),
            4 => Ok(PacketType::ActivationResult),
            5 => Ok(PacketType::Error),
            _ => Err(TransportError::Serialization(format!("Unknown packet type {}", val))),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TensorFrame {
    pub packet_type: PacketType,
    pub session_id: u64,
    pub sequence_nonce: u64,
    pub step_index: u32,
    pub layer_index: u16,
    pub hidden_dimension: u32,
    pub tensor_payload: Vec<u8>,
}

impl TensorFrame {
    /// Encodes a tensor activation frame into wire binary format:
    /// [Magic: 4B][Ver: 2B][Type: 1B][Reserved: 1B][Session: 8B][SeqNonce: 8B][Step: 4B][Layer: 2B][HiddenDim: 4B][PayloadLen: 4B][Blake3: 32B][Payload: NB]
    pub fn encode(&self) -> Vec<u8> {
        let payload_len = self.tensor_payload.len() as u32;
        let mut buf = Vec::with_capacity(HEADER_SIZE + self.tensor_payload.len());

        buf.extend_from_slice(&DIRGHA_MAGIC.to_be_bytes());
        buf.extend_from_slice(&PROTOCOL_VERSION.to_be_bytes());
        buf.push(self.packet_type as u8);
        buf.push(0); // Reserved
        buf.extend_from_slice(&self.session_id.to_be_bytes());
        buf.extend_from_slice(&self.sequence_nonce.to_be_bytes());
        buf.extend_from_slice(&self.step_index.to_be_bytes());
        buf.extend_from_slice(&self.layer_index.to_be_bytes());
        buf.extend_from_slice(&self.hidden_dimension.to_be_bytes());
        buf.extend_from_slice(&payload_len.to_be_bytes());

        // Full 32-byte Blake3 checksum across header metadata (0..38) and payload
        let mut hasher = blake3::Hasher::new();
        hasher.update(&buf[..38]);
        hasher.update(&self.tensor_payload);
        let hash = hasher.finalize();
        buf.extend_from_slice(hash.as_bytes());

        buf.extend_from_slice(&self.tensor_payload);
        buf
    }

    /// Decodes a tensor activation frame from wire binary format.
    pub fn decode(bytes: &[u8]) -> Result<Self, TransportError> {
        if bytes.len() < HEADER_SIZE {
            return Err(TransportError::LengthMismatch {
                expected: HEADER_SIZE,
                actual: bytes.len(),
            });
        }

        let magic = u32::from_be_bytes(bytes[0..4].try_into().unwrap());
        if magic != DIRGHA_MAGIC {
            return Err(TransportError::InvalidMagic(magic));
        }

        let ver = u16::from_be_bytes(bytes[4..6].try_into().unwrap());
        if ver != PROTOCOL_VERSION {
            return Err(TransportError::UnsupportedVersion(ver));
        }

        let packet_type = PacketType::try_from(bytes[6])?;
        let session_id = u64::from_be_bytes(bytes[8..16].try_into().unwrap());
        let sequence_nonce = u64::from_be_bytes(bytes[16..24].try_into().unwrap());
        let step_index = u32::from_be_bytes(bytes[24..28].try_into().unwrap());
        let layer_index = u16::from_be_bytes(bytes[28..30].try_into().unwrap());
        let hidden_dimension = u32::from_be_bytes(bytes[30..34].try_into().unwrap());
        let payload_len = u32::from_be_bytes(bytes[34..38].try_into().unwrap()) as usize;
        let expected_checksum = &bytes[38..70];

        if bytes.len() < HEADER_SIZE + payload_len {
            return Err(TransportError::LengthMismatch {
                expected: HEADER_SIZE + payload_len,
                actual: bytes.len(),
            });
        }

        let payload = bytes[HEADER_SIZE..HEADER_SIZE + payload_len].to_vec();
        let mut hasher = blake3::Hasher::new();
        hasher.update(&bytes[..38]);
        hasher.update(&payload);
        let hash = hasher.finalize();

        if hash.as_bytes() != expected_checksum {
            return Err(TransportError::ChecksumFailed);
        }

        Ok(Self {
            packet_type,
            session_id,
            sequence_nonce,
            step_index,
            layer_index,
            hidden_dimension,
            tensor_payload: payload,
        })
    }
}

// ---------------------------------------------------------------------------
// TCP transport layer: length-prefixed framing over TensorFrame.
// Uses std::net only -- no async runtime dependency and no new crates, which
// keeps the GNU Windows toolchain buildable without dlltool. One blocking
// thread owns each peer connection.
// ---------------------------------------------------------------------------

use std::net::{SocketAddr, TcpListener, TcpStream};
use std::time::Duration;

/// Default socket timeout for a peer connection.
pub const PEER_TIMEOUT: Duration = Duration::from_secs(30);

/// Sends a `TensorFrame` using length-prefixed framing:
/// `[u32 BE: total frame bytes][70-byte header][payload]`.
/// Uses `write_all` so short writes cannot corrupt the stream.
///
/// Returns the total number of bytes written, including the 4-byte prefix.
pub fn send_frame<W: Write + ?Sized>(
    writer: &mut W,
    frame: &TensorFrame,
) -> Result<usize, TransportError> {
    let encoded = frame.encode();
    let total_len = encoded.len() as u32;
    writer.write_all(&total_len.to_be_bytes())?;
    writer.write_all(&encoded)?;
    Ok(LENGTH_PREFIX_SIZE + encoded.len())
}

/// Receives one `TensorFrame` from a blocking stream.
///
/// Validates the advertised length before allocating, so an untrusted peer
/// cannot force an unbounded allocation.
pub fn recv_frame<R: Read + ?Sized>(reader: &mut R) -> Result<TensorFrame, TransportError> {
    let mut len_buf = [0u8; LENGTH_PREFIX_SIZE];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
            return Err(TransportError::ConnectionClosed)
        }
        Err(e) => return Err(TransportError::Io(e)),
    }

    let total_len = u32::from_be_bytes(len_buf) as usize;
    if total_len < HEADER_SIZE {
        return Err(TransportError::LengthMismatch {
            expected: HEADER_SIZE,
            actual: total_len,
        });
    }
    if total_len > HEADER_SIZE + MAX_PAYLOAD_BYTES {
        return Err(TransportError::PayloadTooLarge(total_len));
    }

    let mut frame_buf = vec![0u8; total_len];
    match reader.read_exact(&mut frame_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
            return Err(TransportError::ConnectionClosed)
        }
        Err(e) => return Err(TransportError::Io(e)),
    }
    TensorFrame::decode(&frame_buf)
}

/// Blocking TCP listener for inbound cluster peer connections.
pub struct TcpAcceptor {
    listener: TcpListener,
}

impl TcpAcceptor {
    /// Binds to `addr` (e.g. `127.0.0.1:54125`) and starts listening.
    pub fn bind(addr: &str) -> Result<Self, TransportError> {
        Ok(Self {
            listener: TcpListener::bind(addr)?,
        })
    }

    pub fn local_addr(&self) -> Result<SocketAddr, TransportError> {
        Ok(self.listener.local_addr()?)
    }

    /// Accepts the next peer and applies the standard read timeout.
    pub fn accept(&self) -> Result<TcpStream, TransportError> {
        let (stream, _peer) = self.listener.accept()?;
        stream.set_read_timeout(Some(PEER_TIMEOUT))?;
        Ok(stream)
    }
}

/// Connects to a remote peer with the standard read timeout applied.
pub fn connect(addr: &str) -> Result<TcpStream, TransportError> {
    let stream = TcpStream::connect(addr)?;
    stream.set_read_timeout(Some(PEER_TIMEOUT))?;
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn test_tensor_frame_roundtrip() {
        let fake_activation = vec![0xAB; 16384]; // 16 KB simulated hidden state
        let frame = TensorFrame {
            packet_type: PacketType::ActivationForward,
            session_id: 123456789,
            sequence_nonce: 101,
            step_index: 42,
            layer_index: 26,
            hidden_dimension: 8192,
            tensor_payload: fake_activation,
        };

        let encoded = frame.encode();
        assert_eq!(encoded.len(), HEADER_SIZE + 16384);

        let decoded = TensorFrame::decode(&encoded).expect("decode must succeed");
        assert_eq!(decoded.packet_type, PacketType::ActivationForward);
        assert_eq!(decoded.session_id, 123456789);
        assert_eq!(decoded.sequence_nonce, 101);
        assert_eq!(decoded.step_index, 42);
        assert_eq!(decoded.layer_index, 26);
        assert_eq!(decoded.hidden_dimension, 8192);
        assert_eq!(decoded.tensor_payload.len(), 16384);
    }

    #[test]
    fn test_tampered_frame_detection() {
        let frame = TensorFrame {
            packet_type: PacketType::ActivationForward,
            session_id: 123456789,
            sequence_nonce: 1,
            step_index: 1,
            layer_index: 0,
            hidden_dimension: 4096,
            tensor_payload: vec![1, 2, 3, 4],
        };
        let mut encoded = frame.encode();
        encoded[16] ^= 0xFF; // sequence nonce in header
        assert!(matches!(
            TensorFrame::decode(&encoded),
            Err(TransportError::ChecksumFailed)
        ));

        let mut encoded2 = frame.encode();
        encoded2[HEADER_SIZE] ^= 0xFF; // payload
        assert!(matches!(
            TensorFrame::decode(&encoded2),
            Err(TransportError::ChecksumFailed)
        ));
    }

    #[test]
    fn test_tcp_send_recv_frame_roundtrip() {
        let acceptor = TcpAcceptor::bind("127.0.0.1:0").expect("bind must succeed");
        let addr = acceptor.local_addr().expect("local addr");

        let frame = TensorFrame {
            packet_type: PacketType::ActivationForward,
            session_id: 999,
            sequence_nonce: 7,
            step_index: 3,
            layer_index: 12,
            hidden_dimension: 8192,
            tensor_payload: vec![0xCD; 16384],
        };

        let server = thread::spawn(move || {
            let mut stream = acceptor.accept().expect("accept must succeed");
            recv_frame(&mut stream).expect("recv must succeed")
        });

        let mut stream = connect(&addr.to_string()).expect("connect must succeed");
        let written = send_frame(&mut stream, &frame).expect("send must succeed");
        assert_eq!(written, LENGTH_PREFIX_SIZE + HEADER_SIZE + 16384);

        let received = server.join().expect("server thread must not panic");
        assert_eq!(received, frame);
    }

    #[test]
    fn test_tcp_payload_too_large_rejected() {
        let acceptor = TcpAcceptor::bind("127.0.0.1:0").expect("bind must succeed");
        let addr = acceptor.local_addr().expect("local addr");

        let server = thread::spawn(move || {
            let mut stream = acceptor.accept().expect("accept must succeed");
            recv_frame(&mut stream)
        });

        let mut stream = connect(&addr.to_string()).expect("connect must succeed");
        let huge_len = (HEADER_SIZE + MAX_PAYLOAD_BYTES + 1) as u32;
        stream
            .write_all(&huge_len.to_be_bytes())
            .expect("write length prefix");

        let result = server.join().expect("server thread must not panic");
        assert!(matches!(result, Err(TransportError::PayloadTooLarge(_))));
    }

    #[test]
    fn test_tcp_clean_close_is_connection_closed() {
        let acceptor = TcpAcceptor::bind("127.0.0.1:0").expect("bind must succeed");
        let addr = acceptor.local_addr().expect("local addr");
        let server = thread::spawn(move || {
            let mut stream = acceptor.accept().expect("accept must succeed");
            recv_frame(&mut stream)
        });
        drop(connect(&addr.to_string()).expect("connect must succeed"));
        let result = server.join().expect("server thread must not panic");
        assert!(matches!(result, Err(TransportError::ConnectionClosed)));
    }
}
