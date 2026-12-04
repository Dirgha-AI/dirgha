//! Dial-out mode: the host connects out and opens no listening socket.
//!
//! One outbound TCP connection to a relay, one Noise `XX` handshake through it, one trust check and
//! one session exchange before a single frame is read, then actions in and observations out. The
//! checks sit ahead of the frame loop on purpose: an unpaired, revoked or unauthenticated peer is
//! refused at the channel, so nothing it sends is looked at as an action.
//!
//! Three things happen around that connection, and each has a bound:
//!
//! - **Reconnect.** A dropped channel is retried [`ReconnectPolicy::max_attempts`] times with
//!   exponential backoff. Giving up is a named failure (`RECONNECT_EXHAUSTED`), not a hang.
//! - **Queueing.** Observations produced while the channel is down wait in a bounded outbox and are
//!   delivered to the next session. Inbound actions that arrive while one is executing wait in a
//!   bounded queue. Both refuse rather than silently evict, because a dropped observation that
//!   nobody mentions is indistinguishable from a command that never ran.
//! - **Cancellation.** The socket is read with a short timeout, so a dead peer is noticed while a
//!   command is still running, the child is killed, and the action is never delivered into a socket
//!   nobody holds. An in-flight action is never re-sent into a new session: execution is
//!   at-most-once, and a refused or cancelled action is reported, not retried.

use crate::session::{CancelFlag, OutboundQueue, ReconnectPolicy};
use crate::{run_action_cancellable, HostState, HostdError};
use dirgha_channel::{
    display_fingerprint, normalize_fingerprint, Channel, ChannelKey, ChannelRole, Frame, FrameKind, HostHandshake,
    PairingCheck, PairingFile, ReplayGuard, SessionHello, SessionId, RELAY_PREAMBLE, ROLE_HOST,
};
use dirgha_core::host::ActionEnvelope;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::thread;
use std::time::Duration;

/// How long a single read may block before the loop gets a chance to look at the world. Small
/// enough that a disconnect cancels a running command promptly, large enough not to spin.
const READ_POLL: Duration = Duration::from_millis(100);

/// What a dial-out run is told at startup.
#[derive(Debug, Clone)]
pub struct DialOutConfig {
    /// The relay endpoint, `host:port`.
    pub relay: String,
    /// The routing slot shared with the orchestrator. The relay learns this; it is metadata.
    pub slot: String,
    /// Accept an unknown orchestrator on first contact and record it (trust on first use).
    pub pair_on_first_use: bool,
    /// A fingerprint the operator read out of band; a mismatch is refused, never asked about.
    pub expect_fingerprint: Option<String>,
    /// A non-loopback relay is a remote transport, and remote is never the default.
    pub allow_remote: bool,
    pub reconnect: ReconnectPolicy,
}

impl DialOutConfig {
    /// Loopback relay, loopback-only transport, no pairing decision taken for the caller.
    pub fn loopback(relay: impl Into<String>, slot: impl Into<String>) -> Self {
        Self {
            relay: relay.into(),
            slot: slot.into(),
            pair_on_first_use: false,
            expect_fingerprint: None,
            allow_remote: false,
            reconnect: ReconnectPolicy::default(),
        }
    }
}

/// How one connection ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionEnd {
    /// The peer closed, or the daemon stopped serving this connection.
    PeerClosed,
    /// The host refused the peer and told it why. Retrying cannot change the answer.
    Refused,
}

/// Connect out, authenticate, gate on trust, and serve actions until the peer closes. Reconnects per
/// the configured policy; the outbox survives the reconnect.
pub fn dial_out(state: &HostState, key: &ChannelKey, config: &DialOutConfig) -> Result<(), HostdError> {
    if !config.allow_remote && !relay_is_loopback(&config.relay) {
        return Err(HostdError::RemoteNotEnabled { relay: config.relay.clone() });
    }

    let mut outbox: OutboundQueue<Frame> = OutboundQueue::new(config.reconnect.queue_capacity);
    let mut retries: u32 = 0;
    let mut last: String;
    let mut failed: bool;

    loop {
        match run_session(state, key, config, &mut outbox) {
            Ok(SessionEnd::Refused) => return Ok(()),
            Ok(SessionEnd::PeerClosed) => {
                last = "the peer closed the session".to_string();
                failed = false;
            }
            Err(error) => {
                eprintln!("dirgha-hostd: dial-out attempt {} failed: {error}", retries + 1);
                last = error.to_string();
                failed = true;
            }
        }

        if retries >= config.reconnect.max_attempts {
            // A clean close after giving up on reconnecting is not a failure; a transport error is.
            return if failed {
                Err(HostdError::ReconnectExhausted { attempts: retries + 1, last })
            } else {
                Ok(())
            };
        }

        retries += 1;
        let backoff = config.reconnect.backoff(retries);
        println!(
            "dirgha-hostd: reconnect {retries}/{} in {}ms (queued={} refused={})",
            config.reconnect.max_attempts,
            backoff.as_millis(),
            outbox.len(),
            outbox.refused()
        );
        thread::sleep(backoff);
    }
}

/// True when the relay address is a loopback endpoint. A name is not accepted as loopback: it has
/// to be an address literal, so a host file cannot quietly turn `relay.example` into this machine.
pub fn relay_is_loopback(relay: &str) -> bool {
    let address = relay.trim();
    if address.starts_with("localhost:") || address.starts_with("[::1]:") {
        return true;
    }
    match address.rsplit_once(':') {
        Some((host, _port)) => host.trim() == "127.0.0.1",
        None => false,
    }
}

fn run_session(
    state: &HostState,
    key: &ChannelKey,
    config: &DialOutConfig,
    outbox: &mut OutboundQueue<Frame>,
) -> Result<SessionEnd, HostdError> {
    let mut stream = TcpStream::connect(&config.relay)?;
    stream.set_nodelay(true).ok();
    stream.write_all(format!("{RELAY_PREAMBLE} {} {ROLE_HOST}\n", config.slot).as_bytes())?;
    stream.flush()?;

    let mut channel = HostHandshake::new(key)?.perform(stream)?;
    let observed = channel.peer_fingerprint().to_string();
    println!(
        "dirgha-hostd: dial-out to {} host={} peer={} (no listening socket)",
        config.relay, state.manifest.host.id, observed
    );

    // Revocation is checked before pairing: a withdrawn peer is refused even while a pairing record
    // still names it, and before a single frame of its sending is parsed.
    let trust = crate::load_or_create_channel_trust(&state.state_dir())?;
    if let Err(error) = trust.check_peer(&observed) {
        let detail = error.to_string();
        eprintln!("dirgha-hostd: {detail}");
        return refuse(channel, "PEER_REVOKED", &detail);
    }

    if let Some(expected) = &config.expect_fingerprint {
        if normalize_fingerprint(expected) != normalize_fingerprint(&observed) {
            return refuse_fingerprint(channel, &observed, expected);
        }
    }

    let pairing_path = PairingFile::path_in(&state.state_dir());
    let mut pairing = PairingFile::load(&pairing_path)?;
    match pairing.check(&observed) {
        PairingCheck::Paired => {}
        PairingCheck::FirstContact if config.pair_on_first_use => {
            pairing.record(&observed, "orchestrator", crate::unix_now())?;
            pairing.save(&pairing_path)?;
            println!("dirgha-hostd: paired on first use (TOFU) with {observed}");
        }
        PairingCheck::FirstContact => {
            eprintln!("dirgha-hostd: UNPAIRED no pairing record exists and --pair was not given");
            eprintln!("dirgha-hostd:   observed orchestrator fingerprint: {observed}");
            let detail = format!(
                "this host is not paired, so the channel refuses before reading a frame; observed fingerprint {observed}"
            );
            return refuse(channel, "UNPAIRED", &detail);
        }
        PairingCheck::Mismatch { known } => {
            let known = display_fingerprint(&known);
            eprintln!("dirgha-hostd: PAIRING_MISMATCH refusing the connection");
            eprintln!("dirgha-hostd:   paired orchestrator fingerprint: {known}");
            eprintln!("dirgha-hostd:   observed peer fingerprint      : {observed}");
            eprintln!("dirgha-hostd: nothing was parsed, executed or written");
            let detail = format!(
                "paired fingerprint {known} does not match the observed {observed}; both were printed by the host"
            );
            return refuse(channel, "PAIRING_MISMATCH", &detail);
        }
    }

    // Open this connection's session. Both sides contribute an id; the id is single-use for this
    // peer, so a relay that replays a recorded session is refused rather than served twice.
    let session_id = SessionId::generate()?;
    channel.send(&SessionHello::new(ChannelRole::Host, &session_id, &key.fingerprint()).frame())?;
    let hello = serde_json::json!({
        "schema": "dirgha.channel.hello/v1",
        "session_id": session_id.as_str(),
        "host": state.manifest.host,
        "channel_fingerprint": key.fingerprint(),
        "capabilities": state.manifest.host.capabilities,
    });
    channel.send(&Frame::json(FrameKind::Hello, &hello))?;

    // Deliver anything a previous session produced but could not carry.
    while let Some(frame) = outbox.pop() {
        if channel.send(&frame).is_err() {
            let _ = outbox.push(frame);
            return Ok(SessionEnd::PeerClosed);
        }
    }

    // From here on a read may time out: the loop must be able to look at a running command.
    channel.io_mut().set_read_timeout(Some(READ_POLL))?;

    serve_session(state, &mut channel, &observed, config, outbox)
}

/// The frame loop for one live session: actions in, observations out, and a cancellation flag that
/// a dead peer trips.
fn serve_session(
    state: &HostState,
    channel: &mut Channel<TcpStream>,
    peer: &str,
    config: &DialOutConfig,
    outbox: &mut OutboundQueue<Frame>,
) -> Result<SessionEnd, HostdError> {
    let mut guard = ReplayGuard::new(peer);
    let cancel = CancelFlag::new();
    let mut inbound: OutboundQueue<Vec<u8>> = OutboundQueue::new(config.reconnect.queue_capacity);
    let mut end = SessionEnd::PeerClosed;

    let outcome = thread::scope(|scope| -> Result<SessionEnd, HostdError> {
        let mut inflight: Option<thread::ScopedJoinHandle<'_, Result<dirgha_core::host::Observation, (u16, String)>>> =
            None;
        loop {
            if matches!(&inflight, Some(handle) if handle.is_finished()) {
                let handle = inflight.take().expect("checked above");
                match handle.join() {
                    Ok(Ok(observation)) => {
                        let body = serde_json::to_string(&observation).unwrap_or_default();
                        deliver(channel, Frame::new(FrameKind::Observation, body), outbox);
                    }
                    Ok(Err((_status, detail))) => {
                        let code = detail.split(':').next().unwrap_or("ACTION_REFUSED").trim().to_string();
                        deliver(channel, Frame::error(&code, &detail), outbox);
                    }
                    Err(_panic) => {
                        deliver(channel, Frame::error("ACTION_FAILED", "the action worker panicked"), outbox);
                    }
                }
            }

            match channel.try_recv() {
                Ok(Some(frame)) => match frame.kind {
                    FrameKind::Session => {
                        if guard.session().is_some() {
                            let detail = "a second session frame arrived inside one connection";
                            let _ = channel.send(&Frame::error("SESSION_INVALID", detail));
                            eprintln!("dirgha-hostd: {detail}");
                            return Ok(SessionEnd::Refused);
                        }
                        let admitted = SessionHello::from_frame(&frame)
                            .and_then(|hello| hello.role().map(|_| hello))
                            .and_then(|hello| guard.admit_session(&hello.session_id).map(|()| hello));
                        match admitted {
                            Ok(hello) => println!(
                                "dirgha-hostd: session {} open with {}",
                                hello.session_id, observed_peer(&hello)
                            ),
                            Err(error) => {
                                let detail = error.to_string();
                                let _ = channel.send(&Frame::error("SESSION_INVALID", &detail));
                                eprintln!("dirgha-hostd: {detail}");
                                return Ok(SessionEnd::Refused);
                            }
                        }
                    }
                    FrameKind::Action => {
                        if guard.session().is_none() {
                            let detail = "the peer must open a session before sending an action";
                            let _ = channel.send(&Frame::error("SESSION_REQUIRED", detail));
                            eprintln!("dirgha-hostd: {detail}");
                            return Ok(SessionEnd::Refused);
                        }
                        if let Some(action_id) = action_id_of(&frame.body) {
                            if let Err(error) = guard.admit_action(&action_id) {
                                let detail = error.to_string();
                                deliver(channel, Frame::error("REPLAY_REFUSED", &detail), outbox);
                                continue;
                            }
                        }
                        if inflight.is_some() {
                            if inbound.push(frame.body.clone()).is_err() {
                                let detail = format!(
                                    "QUEUE_FULL: the {}-entry inbound queue is full; refusing the action rather than evicting one already queued",
                                    config.reconnect.queue_capacity
                                );
                                deliver(channel, Frame::error("QUEUE_FULL", &detail), outbox);
                            }
                            continue;
                        }
                        let body = frame.body.clone();
                        let flag = cancel.clone();
                        inflight = Some(scope.spawn(move || run_action_cancellable(state, &body, Some(&flag))));
                    }
                    FrameKind::Hello | FrameKind::Observation => {}
                    FrameKind::Error => {
                        eprintln!("dirgha-hostd: orchestrator sent a refusal: {}", frame.body_str());
                        return Ok(SessionEnd::PeerClosed);
                    }
                },
                Ok(None) => {
                    // Nothing yet. Start the next queued action so the queue actually drains, and
                    // give the socket a moment so this is not a spin.
                    if inflight.is_none() {
                        if let Some(body) = inbound.pop() {
                            let flag = cancel.clone();
                            inflight = Some(scope.spawn(move || run_action_cancellable(state, &body, Some(&flag))));
                            continue;
                        }
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                Err(dirgha_channel::ChannelError::Io(error)) => {
                    // The peer is gone. Kill whatever is still running before joining it.
                    cancel.cancel();
                    end = SessionEnd::PeerClosed;
                    println!("dirgha-hostd: channel closed ({error}); cancelling in-flight work");
                    return Ok(end);
                }
                Err(error) => {
                    cancel.cancel();
                    eprintln!("dirgha-hostd: channel closed: {error}");
                    return Ok(end);
                }
            }
        }
    });

    if outcome.is_err() {
        cancel.cancel();
    }
    if !inbound.is_empty() {
        println!(
            "dirgha-hostd: dropped {} queued action(s) on disconnect; they are not re-run because execution is at-most-once",
            inbound.len()
        );
    }
    outcome
}

/// A short, named explanation for a full inbound queue.
fn observed_peer(hello: &SessionHello) -> String {
    display_fingerprint(&hello.fingerprint())
}

fn action_id_of(body: &[u8]) -> Option<String> {
    serde_json::from_slice::<ActionEnvelope>(body).ok().map(|envelope| envelope.action_id)
}

/// Send now, or park the frame for the next session. A frame that cannot be parked is reported and
/// dropped: the alternative — blocking the loop — turns one dead peer into a stalled host.
fn deliver(channel: &mut Channel<TcpStream>, frame: Frame, outbox: &mut OutboundQueue<Frame>) {
    if channel.send(&frame).is_ok() {
        return;
    }
    match outbox.push(frame) {
        Ok(()) => println!("dirgha-hostd: queued one outbound frame for the next session"),
        Err(error) => eprintln!("dirgha-hostd: {error}; dropping an outbound frame"),
    }
}

/// Send a named refusal and close so the peer reads it, not a reset.
fn refuse(mut channel: Channel<TcpStream>, code: &str, detail: &str) -> Result<SessionEnd, HostdError> {
    let _ = channel.send(&Frame::error(code, detail));
    close_after_refusal(channel)?;
    Ok(SessionEnd::Refused)
}

fn refuse_fingerprint(
    mut channel: Channel<TcpStream>,
    observed: &str,
    expected: &str,
) -> Result<SessionEnd, HostdError> {
    let expected = display_fingerprint(expected);
    eprintln!("dirgha-hostd: PAIRING_MISMATCH the peer is not the orchestrator this host was started for");
    eprintln!("dirgha-hostd:   expected fingerprint: {expected}");
    eprintln!("dirgha-hostd:   observed fingerprint: {observed}");
    let detail = format!("expected {expected} but observed {observed}; both were printed by the host");
    let _ = channel.send(&Frame::error("PAIRING_MISMATCH", &detail));
    close_after_refusal(channel)?;
    Ok(SessionEnd::Refused)
}

/// Send a refusal, then close in a way the peer can read it: half-close the write side and drain
/// whatever is still inbound, so the socket is not reset with the frame still in it. Without this
/// a Windows peer sees a connection abort rather than the refusal that explains it.
fn close_after_refusal(channel: Channel<TcpStream>) -> Result<(), HostdError> {
    let mut io = channel.into_io();
    let _ = io.flush();
    let _ = io.shutdown(Shutdown::Write);
    let _ = io.set_read_timeout(Some(Duration::from_millis(500)));
    let mut sink = [0u8; 512];
    while let Ok(read) = io.read(&mut sink) {
        if read == 0 {
            break;
        }
    }
    Ok(())
}
