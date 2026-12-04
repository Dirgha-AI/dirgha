//! Session establishment tested from the outside: two real keys, a real TCP connection, the real
//! Noise handshake, and the policy that sits on top of it.
//!
//! The invariants here are the ones a relay cannot break and a bug would hide:
//!
//! - `a_pinned_peer_authenticates_and_its_session_id_is_single_use`
//! - `a_wrong_host_key_fails_the_pin_even_though_the_handshake_succeeds`
//! - `a_rotation_moves_the_pin_and_the_old_key_stops_being_accepted`
//! - `a_revoked_peer_is_refused_even_while_the_pairing_record_still_names_it`
//! - `try_recv_returns_none_when_nothing_arrived_and_still_reassembles_the_frame`

use dirgha_channel::{
    Channel, ChannelKey, ChannelRole, ChannelTrust, Frame, FrameKind, HostHandshake, HostPins, OrchestratorHandshake,
    PairingCheck, PairingFile, PinCheck, ReplayGuard, SessionHello, SessionId,
};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

struct Pair {
    host: Channel<TcpStream>,
    orchestrator: Channel<TcpStream>,
}

fn connected(host_key: &ChannelKey, orchestrator_key: &ChannelKey) -> Pair {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let host_key = host_key.clone();
    let orchestrator_key = orchestrator_key.clone();

    let server = std::thread::spawn(move || {
        let (stream, _) = listener.accept().unwrap();
        HostHandshake::new(&host_key).unwrap().perform(stream).unwrap()
    });
    let stream = TcpStream::connect(addr).unwrap();
    let orchestrator = OrchestratorHandshake::new(&orchestrator_key).unwrap().perform(stream).unwrap();
    let host = server.join().unwrap();
    Pair { host, orchestrator }
}

fn exchange_sessions(pair: &mut Pair, host_key: &ChannelKey, orchestrator_key: &ChannelKey) -> (String, String) {
    let host_session = SessionId::generate().unwrap();
    pair.host
        .send(&SessionHello::new(ChannelRole::Host, &host_session, &host_key.fingerprint()).frame())
        .unwrap();
    let orchestrator_session = SessionId::generate().unwrap();
    pair.orchestrator
        .send(&SessionHello::new(ChannelRole::Orchestrator, &orchestrator_session, &orchestrator_key.fingerprint()).frame())
        .unwrap();

    let observed = SessionHello::from_frame(&pair.orchestrator.recv().unwrap()).unwrap();
    assert_eq!(observed.id().unwrap(), host_session);
    assert_eq!(observed.role().unwrap(), ChannelRole::Host);
    assert_eq!(observed.fingerprint(), dirgha_channel::normalize_fingerprint(&host_key.fingerprint()));

    let observed = SessionHello::from_frame(&pair.host.recv().unwrap()).unwrap();
    assert_eq!(observed.id().unwrap(), orchestrator_session);
    assert_eq!(observed.role().unwrap(), ChannelRole::Orchestrator);

    (host_session.as_str().to_string(), orchestrator_session.as_str().to_string())
}

#[test]
fn a_pinned_peer_authenticates_and_its_session_id_is_single_use() {
    let host_key = ChannelKey::generate().unwrap();
    let orchestrator_key = ChannelKey::generate().unwrap();

    // The orchestrator pins the host before it dials. Nothing about the handshake is trusted until
    // the fingerprint it produced matches this value.
    let mut pins = HostPins::default();
    pins.pin(&host_key.fingerprint(), "workshop-3", 1_700_000_000);

    let mut pair = connected(&host_key, &orchestrator_key);
    assert_eq!(pins.check(pair.orchestrator.peer_fingerprint()), PinCheck::Pinned);
    assert!(pins.verify_peer(pair.orchestrator.peer_fingerprint(), false).is_ok());
    let (host_session, orchestrator_session) = exchange_sessions(&mut pair, &host_key, &orchestrator_key);

    // A one-frame action in each direction, so the session is doing something and not just named.
    pair.orchestrator.send(&Frame::new(FrameKind::Action, b"{\"action_id\":\"a1\"}".to_vec())).unwrap();
    assert_eq!(pair.host.recv().unwrap().kind, FrameKind::Action);
    pair.host.send(&Frame::error("REPLAY_ACTION", "already admitted")).unwrap();
    let refusal = pair.orchestrator.recv().unwrap();
    assert_eq!(refusal.error_code().as_deref(), Some("REPLAY_ACTION"));

    // Both guards now know both ids. Re-presenting either is a replay, not a new session.
    let mut guard = ReplayGuard::new(&host_key.fingerprint());
    guard.admit_session(&orchestrator_session).unwrap();
    assert!(guard.admit_session(&orchestrator_session).is_err());
    let mut guard = ReplayGuard::new(&orchestrator_key.fingerprint());
    guard.admit_session(&host_session).unwrap();
    assert!(guard.admit_session(&host_session).is_err());
}

#[test]
fn a_wrong_host_key_fails_the_pin_even_though_the_handshake_succeeds() {
    let pinned_host = ChannelKey::generate().unwrap();
    let impostor = ChannelKey::generate().unwrap();
    let orchestrator_key = ChannelKey::generate().unwrap();

    let mut pins = HostPins::default();
    pins.pin(&pinned_host.fingerprint(), "workshop-3", 1);

    // Noise `XX` authenticates *whoever* holds a static key; it cannot know which one was pinned.
    // That is the pin's whole job, and it runs after the handshake on purpose.
    let pair = connected(&impostor, &orchestrator_key);
    let observed = dirgha_channel::normalize_fingerprint(pair.orchestrator.peer_fingerprint());
    assert_eq!(pins.check(&observed), PinCheck::Unknown);
    let error = pins.verify_peer(&observed, false).unwrap_err();
    assert!(error.to_string().contains("PAIRING_REQUIRED"), "{error}");
    assert_ne!(observed, dirgha_channel::normalize_fingerprint(&pinned_host.fingerprint()));
    assert_eq!(
        observed,
        dirgha_channel::normalize_fingerprint(&impostor.fingerprint()),
        "the handshake did authenticate the impostor, which is exactly why the pin has to run"
    );

    // A pin mismatch is refused, never prompted: there is no code path here that asks.
    let unpaired = PairingFile::default();
    assert_eq!(unpaired.check(pair.host.peer_fingerprint()), PairingCheck::FirstContact);
}

#[test]
fn a_rotation_moves_the_pin_and_the_old_key_stops_being_accepted() {
    let mut trust = ChannelTrust::default();
    let first = ChannelKey::generate().unwrap();
    trust.adopt(&first);

    let mut pins = HostPins::default();
    pins.pin(&first.fingerprint(), "workshop-3", 1);
    assert_eq!(pins.check(&first.fingerprint()), PinCheck::Pinned);

    let second = trust.rotate(2_000).unwrap();
    assert!(trust.is_retired(&first.fingerprint()));
    assert!(trust.is_active(&second.fingerprint()));

    // Until the orchestrator is told, the old pin refuses the rotated host: a rotation is visible.
    assert!(pins.verify_peer(&second.fingerprint(), false).is_err());

    assert!(pins.rotate(&first.fingerprint(), &second.fingerprint(), "workshop-3", 2_001));
    assert!(pins.verify_peer(&second.fingerprint(), false).is_ok());
    assert!(
        pins.verify_peer(&first.fingerprint(), true).is_err(),
        "the retired key must be withdrawn even under trust-on-first-use"
    );

    // And the rotated host really does present the new key on the wire.
    let orchestrator_key = ChannelKey::generate().unwrap();
    let mut pair = connected(&second, &orchestrator_key);
    assert_eq!(
        dirgha_channel::normalize_fingerprint(pair.orchestrator.peer_fingerprint()),
        dirgha_channel::normalize_fingerprint(&second.fingerprint())
    );
    let frame = {
        let session = SessionId::generate().unwrap();
        pair.host
            .send(&SessionHello::new(ChannelRole::Host, &session, &second.fingerprint()).frame())
            .unwrap();
        pair.orchestrator.recv().unwrap()
    };
    let hello = SessionHello::from_frame(&frame).unwrap();
    assert_eq!(hello.fingerprint(), dirgha_channel::normalize_fingerprint(&second.fingerprint()));
}

#[test]
fn a_revoked_peer_is_refused_even_while_the_pairing_record_still_names_it() {
    let orchestrator_key = ChannelKey::generate().unwrap();
    let dir = std::env::temp_dir().join(format!("dirgha-revoke-{}", std::process::id()));
    let path = PairingFile::path_in(&dir);
    let mut pairing = PairingFile::default();
    pairing.record(&orchestrator_key.fingerprint(), "orchestrator", 10).unwrap();
    pairing.save(&path).unwrap();
    assert_eq!(PairingFile::load(&path).unwrap().check(&orchestrator_key.fingerprint()), PairingCheck::Paired);

    let mut trust = ChannelTrust::default();
    assert!(trust.check_peer(&orchestrator_key.fingerprint()).is_ok());
    trust.revoke(&orchestrator_key.fingerprint(), "operator withdrew it", 20);

    let error = trust.check_peer(&orchestrator_key.fingerprint()).unwrap_err();
    let message = error.to_string();
    assert!(message.starts_with("PEER_REVOKED"), "{message}");
    assert!(message.contains("operator withdrew it"), "{message}");
    assert!(
        PairingFile::load(&path).unwrap().check(&orchestrator_key.fingerprint()) == PairingCheck::Paired,
        "the pairing record is untouched; revocation is the stronger statement"
    );
    let _ = std::fs::remove_file(path);
}

#[test]
fn try_recv_returns_none_when_nothing_arrived_and_still_reassembles_the_frame() {
    let host_key = ChannelKey::generate().unwrap();
    let orchestrator_key = ChannelKey::generate().unwrap();
    let mut pair = connected(&host_key, &orchestrator_key);

    // Nothing has been sent yet. A read timeout must surface as "nothing yet", not as an error and
    // not as lost framing.
    pair.orchestrator.io_mut().set_read_timeout(Some(Duration::from_millis(40))).unwrap();
    for _ in 0..3 {
        assert!(pair.orchestrator.try_recv().unwrap().is_none());
    }

    let body = vec![b'z'; 300_000];
    pair.host.send(&Frame::new(FrameKind::Observation, body.clone())).unwrap();

    let mut seen = 0usize;
    let frame = loop {
        match pair.orchestrator.try_recv().unwrap() {
            Some(frame) => break frame,
            None => {
                seen += 1;
                assert!(seen < 100_000, "the frame never completed");
            }
        }
    };
    assert_eq!(frame.kind, FrameKind::Observation);
    assert_eq!(frame.body, body, "a polled reader must reassemble exactly what was written");

    // `recv` is the blocking spelling of the same reader and still blocks for a whole frame.
    pair.host.send(&Frame::error("DONE", "stop")).unwrap();
    assert_eq!(pair.orchestrator.recv().unwrap().error_code().as_deref(), Some("DONE"));

    // A half-close is an error, not a silent `None`: the caller has to be able to tell "wait" from
    // "gone", because one of those has to cancel a running command.
    pair.host.into_io().shutdown(std::net::Shutdown::Both).unwrap();
    pair.orchestrator.io_mut().set_read_timeout(Some(Duration::from_millis(40))).unwrap();
    let mut closed = false;
    for _ in 0..50 {
        match pair.orchestrator.try_recv() {
            Ok(Some(_)) => continue,
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => {
                closed = true;
                break;
            }
        }
    }
    assert!(closed, "a closed peer must be reported as an error so the caller can cancel work");
}
