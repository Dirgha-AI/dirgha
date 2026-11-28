//! Dial-out mode: the host connects out and opens no listening socket.
//!
//! One outbound TCP connection to a relay, one Noise `XX` handshake through it, one pairing check
//! before a single frame is read, then actions in and observations out. The pairing check sits
//! ahead of the frame loop on purpose: an unpaired peer is refused at the channel, so nothing it
//! sends is even looked at as an action.

use crate::{run_action, HostState, HostdError};
use dirgha_channel::{
    display_fingerprint, normalize_fingerprint, Channel, ChannelKey, Frame, FrameKind, HostHandshake, PairingCheck,
    PairingFile, RELAY_PREAMBLE, ROLE_HOST,
};
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::time::Duration;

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
}

/// Connect out, authenticate, gate on pairing, and serve actions until the peer closes.
pub fn dial_out(state: &HostState, key: &ChannelKey, config: &DialOutConfig) -> Result<(), HostdError> {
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
            channel.send(&Frame::error(
                "UNPAIRED",
                &format!("this host is not paired, so the channel refuses before reading a frame; observed fingerprint {observed}"),
            ))?;
            return close_after_refusal(channel);
        }
        PairingCheck::Mismatch { known } => {
            let known = display_fingerprint(&known);
            eprintln!("dirgha-hostd: PAIRING_MISMATCH refusing the connection");
            eprintln!("dirgha-hostd:   paired orchestrator fingerprint: {known}");
            eprintln!("dirgha-hostd:   observed peer fingerprint      : {observed}");
            eprintln!("dirgha-hostd: nothing was parsed, executed or written");
            channel.send(&Frame::error(
                "PAIRING_MISMATCH",
                &format!("paired fingerprint {known} does not match the observed {observed}; both were printed by the host"),
            ))?;
            return close_after_refusal(channel);
        }
    }

    let hello = serde_json::json!({
        "schema": "dirgha.channel.hello/v1",
        "host": state.manifest.host,
        "channel_fingerprint": key.fingerprint(),
        "capabilities": state.manifest.host.capabilities,
    });
    channel.send(&Frame::json(FrameKind::Hello, &hello))?;

    loop {
        let frame = match channel.recv() {
            Ok(frame) => frame,
            Err(dirgha_channel::ChannelError::Io(_)) => break,
            Err(error) => {
                eprintln!("dirgha-hostd: channel closed: {error}");
                break;
            }
        };
        match frame.kind {
            FrameKind::Action => match run_action(state, &frame.body) {
                Ok(observation) => {
                    let body = serde_json::to_string(&observation)?;
                    channel.send(&Frame::new(FrameKind::Observation, body))?;
                }
                Err((_status, detail)) => {
                    let code = detail.split(':').next().unwrap_or("ACTION_REFUSED").trim().to_string();
                    channel.send(&Frame::error(&code, &detail))?;
                }
            },
            FrameKind::Hello | FrameKind::Observation => {}
            FrameKind::Error => {
                eprintln!("dirgha-hostd: orchestrator sent a refusal: {}", frame.body_str());
                break;
            }
        }
    }
    Ok(())
}

fn refuse_fingerprint(
    mut channel: Channel<TcpStream>,
    observed: &str,
    expected: &str,
) -> Result<(), HostdError> {
    let expected = display_fingerprint(expected);
    eprintln!("dirgha-hostd: PAIRING_MISMATCH the peer is not the orchestrator this host was started for");
    eprintln!("dirgha-hostd:   expected fingerprint: {expected}");
    eprintln!("dirgha-hostd:   observed fingerprint: {observed}");
    channel.send(&Frame::error(
        "PAIRING_MISMATCH",
        &format!("expected {expected} but observed {observed}; both were printed by the host"),
    ))?;
    close_after_refusal(channel)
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
