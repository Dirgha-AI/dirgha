//! Hybrid post-quantum channel: X25519 + ML-KEM-768 confidentiality inside Noise XXhfs and
//! ML-DSA-65 authentication on the static keys.
//!
//! Invariants:
//!
//! - one compiled-in suite name and one relay preamble, pinned together (`DIRGHA-RELAY/2`);
//! - both sides prove an ML-DSA static key bound to the handshake transcript;
//! - a tampered ML-KEM element (`e1` in msg1, `ekem1` in msg2) fails the handshake;
//! - a classical-only peer is refused, never downgraded;
//! - a classical-only key file is refused.

use dirgha_channel::{
    fingerprint_of_hybrid, ChannelKey, HostHandshake, OrchestratorHandshake, CHANNEL_PQ_PUBLIC_KEY_LEN,
    CHANNEL_PQ_SIGNATURE_LEN, NOISE_PATTERN, RELAY_PREAMBLE,
};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

struct Forwarded {
    host_to_orchestrator: Arc<Mutex<Vec<usize>>>,
    orchestrator_to_host: Arc<Mutex<Vec<usize>>>,
}

fn start_orchestrator(key: ChannelKey) -> (SocketAddr, thread::JoinHandle<Result<(), String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = thread::spawn(move || {
        let (stream, _) = listener.accept().map_err(|e| e.to_string())?;
        OrchestratorHandshake::new(&key)
            .map_err(|e| e.to_string())?
            .perform(stream)
            .map(|_| ())
            .map_err(|e| e.to_string())
    });
    (addr, handle)
}

fn forward(
    mut from: TcpStream,
    mut to: TcpStream,
    sizes: Arc<Mutex<Vec<usize>>>,
    tamper: Option<(usize, usize)>,
) {
    let mut index = 0usize;
    loop {
        let mut len = [0u8; 4];
        if from.read_exact(&mut len).is_err() {
            let _ = to.shutdown(std::net::Shutdown::Both);
            return;
        }
        let n = u32::from_be_bytes(len) as usize;
        let mut payload = vec![0u8; n];
        if from.read_exact(&mut payload).is_err() {
            let _ = to.shutdown(std::net::Shutdown::Both);
            return;
        }
        sizes.lock().unwrap().push(n);
        if let Some((frame, offset)) = tamper {
            if frame == index && offset < n {
                payload[offset] ^= 0x01;
            }
        }
        if to.write_all(&len).is_err() || to.write_all(&payload).is_err() {
            let _ = from.shutdown(std::net::Shutdown::Both);
            return;
        }
        index += 1;
    }
}

/// Loopback proxy that records every length-prefixed channel message and optionally flips one
/// byte in frame `index` of one direction (`host_to_orchestrator = true` flips the initiator's
/// frame, false the responder's).
fn start_proxy(
    orchestrator: SocketAddr,
    tamper: Option<(bool, usize, usize)>,
) -> (SocketAddr, Forwarded) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let forwarded =
        Forwarded { host_to_orchestrator: Arc::new(Mutex::new(Vec::new())), orchestrator_to_host: Arc::new(Mutex::new(Vec::new())) };
    let h2o = Arc::clone(&forwarded.host_to_orchestrator);
    let o2h = Arc::clone(&forwarded.orchestrator_to_host);
    thread::spawn(move || {
        let (host_side, _) = listener.accept().unwrap();
        let orch_side = TcpStream::connect(orchestrator).unwrap();
        let host_reader = host_side.try_clone().unwrap();
        let orch_writer = orch_side.try_clone().unwrap();
        let h_tamper = tamper.and_then(|(from_host, i, o)| from_host.then_some((i, o)));
        let o_tamper = tamper.and_then(|(from_host, i, o)| (!from_host).then_some((i, o)));
        let t = thread::spawn(move || forward(host_reader, orch_writer, h2o, h_tamper));
        forward(orch_side, host_side, o2h, o_tamper);
        let _ = t.join();
    });
    (addr, forwarded)
}

#[test]
fn suite_name_sizes_and_preambles_are_pinned() {
    assert_eq!(NOISE_PATTERN, "Noise_XXhfs_25519+MlKem768_ChaChaPoly_BLAKE2s");
    assert_eq!(CHANNEL_PQ_PUBLIC_KEY_LEN, 1952);
    assert_eq!(CHANNEL_PQ_SIGNATURE_LEN, 3309);
    assert_eq!(RELAY_PREAMBLE, "DIRGHA-RELAY/2");
    assert_eq!(dirgha_relay::RELAY_PREAMBLE, RELAY_PREAMBLE);
    assert_eq!(dirgha_channel::ROLE_HOST, "host");
}

#[test]
fn a_hybrid_handshake_authenticates_both_ml_dsa_keys() {
    let host_key = ChannelKey::generate().unwrap();
    let orchestrator_key = ChannelKey::generate().unwrap();

    let (addr, server) = start_orchestrator(orchestrator_key.clone());
    let stream = TcpStream::connect(addr).unwrap();
    let host = HostHandshake::new(&host_key).unwrap().perform(stream).unwrap();

    assert_eq!(host.peer_static(), orchestrator_key.public());
    assert_eq!(host.peer_pq_public(), orchestrator_key.pq_public());
    assert_eq!(host.peer_pq_public().len(), CHANNEL_PQ_PUBLIC_KEY_LEN);
    assert_eq!(host.peer_fingerprint(), orchestrator_key.fingerprint());
    server.join().unwrap().unwrap();
}

#[test]
fn handshake_message_sizes_are_the_hybrid_hfs_shape() {
    let host_key = ChannelKey::generate().unwrap();
    let orchestrator_key = ChannelKey::generate().unwrap();
    let (orch_addr, server) = start_orchestrator(orchestrator_key);
    let (proxy_addr, forwarded) = start_proxy(orch_addr, None);
    let stream = TcpStream::connect(proxy_addr).unwrap();
    let host = HostHandshake::new(&host_key).unwrap().perform(stream).unwrap();
    server.join().unwrap().unwrap();

    let h2o = forwarded.host_to_orchestrator.lock().unwrap().clone();
    let o2h = forwarded.orchestrator_to_host.lock().unwrap().clone();
    // XXhfs: msg1 = e (32) + e1 (1184) = 1216; msg2 = e (32) + ekem1 (1088 + 16 tag, encrypted
    // after ee) + s (32 + 16 tag) + payload tag (16) = 1200; msg3 = s (32 + 16 tag) + payload
    // tag (16) = 64. The ML-DSA auth leg is one transport message each direction: ML-DSA-65
    // public key (1952) + signature (3309) + AEAD tag (16) = 5277.
    assert_eq!(h2o, vec![1216, 64, CHANNEL_PQ_PUBLIC_KEY_LEN + CHANNEL_PQ_SIGNATURE_LEN + 16]);
    assert_eq!(o2h, vec![1200, CHANNEL_PQ_PUBLIC_KEY_LEN + CHANNEL_PQ_SIGNATURE_LEN + 16]);
    assert_eq!(host.peer_static().len(), 32);
}

#[test]
fn a_tampered_ml_kem_encapsulation_key_fails_the_handshake() {
    let host_key = ChannelKey::generate().unwrap();
    let orchestrator_key = ChannelKey::generate().unwrap();
    let (orch_addr, server) = start_orchestrator(orchestrator_key);
    // Offset 4 + 32 lands inside the initiator's ML-KEM-768 encapsulation key (`e1`).
    let (proxy_addr, _) = start_proxy(orch_addr, Some((true, 0, 4 + 32)));
    let stream = TcpStream::connect(proxy_addr).unwrap();
    let host = HostHandshake::new(&host_key).unwrap().perform(stream);
    assert!(host.is_err(), "a tampered e1 must not establish a channel");
    let served = server.join().unwrap();
    assert!(served.is_err(), "the responder must not establish a channel either");
}

#[test]
fn a_tampered_ml_kem_ciphertext_fails_the_handshake() {
    let host_key = ChannelKey::generate().unwrap();
    let orchestrator_key = ChannelKey::generate().unwrap();
    let (orch_addr, server) = start_orchestrator(orchestrator_key);
    // Offset 4 + 32 lands inside the responder's ML-KEM-768 ciphertext (`ekem1`).
    let (proxy_addr, _) = start_proxy(orch_addr, Some((false, 0, 4 + 32)));
    let stream = TcpStream::connect(proxy_addr).unwrap();
    let host = HostHandshake::new(&host_key).unwrap().perform(stream);
    assert!(host.is_err(), "a tampered ekem1 must not establish a channel");
    let served = server.join().unwrap();
    assert!(served.is_err(), "the responder must not establish a channel either");
}

#[test]
fn a_classical_only_peer_is_refused() {
    let host_key = ChannelKey::generate().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        // A classical Noise_XX_25519 msg1: a 32-byte X25519 ephemeral, length-prefixed.
        stream.write_all(&(32u32).to_be_bytes()).unwrap();
        stream.write_all(&[9u8; 32]).unwrap();
        stream.flush().unwrap();
        thread::sleep(Duration::from_millis(100));
    });
    let stream = TcpStream::connect(addr).unwrap();
    let host = HostHandshake::new(&host_key).unwrap().perform(stream);
    assert!(host.is_err(), "a 32-byte classical handshake message must fail the hybrid suite");
    server.join().unwrap();
}

#[test]
fn a_classical_only_key_file_is_refused() {
    let key = ChannelKey::generate().unwrap();
    let restored = ChannelKey::from_json(&key.to_json()).unwrap();
    assert_eq!(restored.fingerprint(), key.fingerprint());
    assert_eq!(restored.pq_public(), key.pq_public());

    let legacy = serde_json::json!({
        "private": hex::encode(key.public()),
        "public": hex::encode(key.public()),
    })
    .to_string();
    assert!(ChannelKey::from_json(&legacy).is_err(), "classical-only key JSON must be refused");

    let mut tampered: serde_json::Value = serde_json::from_str(&key.to_json()).unwrap();
    let other = ChannelKey::generate().unwrap();
    tampered["pq_public"] = serde_json::Value::String(hex::encode(other.pq_public()));
    assert!(
        ChannelKey::from_json(&tampered.to_string()).is_err(),
        "a public key that does not match its seed must be refused"
    );
}

#[test]
fn the_fingerprint_covers_both_halves_of_the_identity() {
    let a = ChannelKey::generate().unwrap();
    let b = ChannelKey::generate().unwrap();
    assert_eq!(a.fingerprint().len(), 35);
    assert_ne!(a.fingerprint(), b.fingerprint());
    assert_eq!(a.fingerprint(), fingerprint_of_hybrid(a.public(), a.pq_public()));
    assert_ne!(
        fingerprint_of_hybrid(a.public(), b.pq_public()),
        fingerprint_of_hybrid(a.public(), a.pq_public()),
        "swapping the ML-DSA half must change the fingerprint"
    );
}

#[test]
fn a_tampered_ml_dsa_signature_fails_the_authentication_leg() {
    let host_key = ChannelKey::generate().unwrap();
    let orchestrator_key = ChannelKey::generate().unwrap();
    let (orch_addr, server) = start_orchestrator(orchestrator_key);
    // Host-to-orchestrator frame 2 is the host's authentication message; flip a bit in the
    // signature that follows the 1952-byte ML-DSA-65 public key.
    let (proxy_addr, _) =
        start_proxy(orch_addr, Some((true, 2, 4 + CHANNEL_PQ_PUBLIC_KEY_LEN + 10)));
    let stream = TcpStream::connect(proxy_addr).unwrap();
    let host = HostHandshake::new(&host_key).unwrap().perform(stream);
    assert!(host.is_err(), "a forged ML-DSA signature must not authenticate the channel");
    let served = server.join().unwrap();
    assert!(served.is_err(), "the responder must reject the forged signature");
}
