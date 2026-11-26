//! P2P worker ring plumbing over the signed TCP frame transport.
//!
//! The transport and Ed25519 handshake are real. Inference is NOT: a caller
//! supplies the layer-slice function (`F: Fn(&[u8]) -> Vec<u8>`). Until a real
//! GGUF backend exists, pass an echo closure and label the result a simulation.

use crate::transport::{
    connect, recv_frame, send_frame, PacketType, TensorFrame, TransportError, TcpAcceptor,
};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use std::collections::BTreeSet;
use std::net::TcpStream;

/// Builds the handshake payload: `node_id:pubkey_hex:sig_hex`.
pub fn handshake_payload(node_id: &str, key: &SigningKey) -> Vec<u8> {
    let sig: Signature = key.sign(node_id.as_bytes());
    format!("{}:{}:{}", node_id, hex::encode(key.verifying_key().as_bytes()),
            hex::encode(sig.to_bytes())).into_bytes()
}

/// Verifies a peer handshake and returns its node id.
pub fn verify_handshake(payload: &[u8], trusted: &BTreeSet<[u8; 32]>)
    -> Result<String, TransportError> {
    let text = std::str::from_utf8(payload)
        .map_err(|e| TransportError::Serialization(e.to_string()))?;
    let parts: Vec<&str> = text.split(':').collect();
    if parts.len() != 3 || parts[0].is_empty() {
        return Err(TransportError::Serialization("bad handshake".into()));
    }
    let key_bytes = hex::decode(parts[1]).map_err(|e| TransportError::Serialization(e.to_string()))?;
    let key_arr: [u8; 32] = key_bytes.try_into()
        .map_err(|_| TransportError::Serialization("bad pubkey".into()))?;
    if !trusted.contains(&key_arr) {
        return Err(TransportError::Serialization("untrusted peer key".into()));
    }
    let sig_bytes = hex::decode(parts[2]).map_err(|e| TransportError::Serialization(e.to_string()))?;
    let sig_arr: [u8; 64] = sig_bytes.try_into()
        .map_err(|_| TransportError::Serialization("bad signature".into()))?;
    VerifyingKey::from_bytes(&key_arr)
        .map_err(|e| TransportError::Serialization(e.to_string()))?
        .verify(parts[0].as_bytes(), &Signature::from_bytes(&sig_arr))
        .map_err(|e| TransportError::Serialization(e.to_string()))?;
    Ok(parts[0].to_string())
}

fn frame(packet_type: PacketType, session_id: u64, nonce: u64, payload: Vec<u8>) -> TensorFrame {
    TensorFrame { packet_type, session_id, sequence_nonce: nonce,
                  step_index: 0, layer_index: 0, hidden_dimension: 0,
                  tensor_payload: payload }
}

/// Opens an outbound connection, performs a mutual handshake, returns the stream.
pub fn open_outbound(addr: &str, node_id: &str, key: &SigningKey,
                     trusted: &BTreeSet<[u8; 32]>) -> Result<(TcpStream, String), TransportError> {
    let mut stream = connect(addr)?;
    send_frame(&mut stream, &frame(PacketType::Handshake, 0, 0,
                                   handshake_payload(node_id, key)))?;
    let reply = recv_frame(&mut stream)?;
    let peer = verify_handshake(&reply.tensor_payload, trusted)?;
    Ok((stream, peer))
}

/// Forwards one activation chunk downstream and waits for the result.
pub fn forward_chunk(stream: &mut TcpStream, session_id: u64, nonce: u64,
                     activation: Vec<u8>) -> Result<Vec<u8>, TransportError> {
    send_frame(stream, &frame(PacketType::ActivationForward, session_id, nonce, activation))?;
    let reply = recv_frame(stream)?;
    if reply.packet_type != PacketType::ActivationResult {
        return Err(TransportError::Serialization("expected ActivationResult".into()));
    }
    Ok(reply.tensor_payload)
}

fn serve_acceptor<F>(acceptor: TcpAcceptor, node_id: &str, key: &SigningKey,
                     trusted: &BTreeSet<[u8; 32]>, execute: F) -> Result<(), TransportError>
where F: Fn(&[u8]) -> Vec<u8> {
    let mut stream = acceptor.accept()?;
    let hello = recv_frame(&mut stream)?;
    let peer = verify_handshake(&hello.tensor_payload, trusted)?;
    let _ = peer; // logged by caller in a later revision
    send_frame(&mut stream, &frame(PacketType::Handshake, hello.session_id,
                                   hello.sequence_nonce, handshake_payload(node_id, key)))?;
    let activation = recv_frame(&mut stream)?;
    let result = execute(&activation.tensor_payload);
    send_frame(&mut stream, &frame(PacketType::ActivationResult,
                                   activation.session_id, activation.sequence_nonce, result))?;
    Ok(())
}

/// Serves one verified peer, executing `execute` as the layer slice.
pub fn serve_once<F>(addr: &str, node_id: &str, key: &SigningKey,
                     trusted: &BTreeSet<[u8; 32]>, execute: F) -> Result<(), TransportError>
where F: Fn(&[u8]) -> Vec<u8> {
    serve_acceptor(TcpAcceptor::bind(addr)?, node_id, key, trusted, execute)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    fn trusted_for(key: &SigningKey) -> BTreeSet<[u8; 32]> {
        [*key.verifying_key().as_bytes()].into_iter().collect()
    }

    #[test]
    fn handshake_roundtrip() {
        let a = SigningKey::from_bytes(&[0x31; 32]);
        let b = SigningKey::from_bytes(&[0x32; 32]);
        let payload = handshake_payload("node-a", &a);
        let trusted = trusted_for(&a);
        assert_eq!(verify_handshake(&payload, &trusted).unwrap(), "node-a");
        let wrong = trusted_for(&b);
        assert!(verify_handshake(&payload, &wrong).is_err());
    }

    #[test]
    fn worker_ring_with_injected_echo_inference() {
        let a = SigningKey::from_bytes(&[0x41; 32]);
        let b = SigningKey::from_bytes(&[0x42; 32]);
        let trusted_a = trusted_for(&a);
        let trusted_b = trusted_for(&b);
        let acceptor = TcpAcceptor::bind("127.0.0.1:0").expect("bind");
        let addr = acceptor.local_addr().expect("addr");

        let server = thread::spawn(move || {
            // This closure is the simulated layer slice. Replace with a real backend.
            // The server must trust the CLIENT key; the client trusts the SERVER key.
            serve_acceptor(acceptor, "node-b", &b, &trusted_a, |x| {
                let mut out = x.to_vec();
                out.push(0xFF);
                out
            })
        });

        let (mut stream, peer) = open_outbound(&addr.to_string(), "node-a", &a, &trusted_b)
            .expect("handshake");
        assert_eq!(peer, "node-b");
        let result = forward_chunk(&mut stream, 7, 1, vec![1, 2, 3]).expect("forward");
        assert_eq!(result, vec![1, 2, 3, 0xFF]);
        server.join().expect("server thread").expect("serve");
    }
}
