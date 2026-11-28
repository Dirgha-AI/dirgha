//! `dirgha-relay` — an opaque byte relay between one dial-out host and one orchestrator.
//!
//! The relay's whole job is rendezvous and copying. Each side opens a TCP connection and sends
//! one line in the clear:
//!
//! ```text
//! DIRGHA-RELAY/1 <slot> <host|orchestrator>
//! ```
//!
//! The slot is a routing token the two sides agreed on when the host was provisioned. When both
//! roles are present for a slot the relay splices the two sockets and copies bytes until either
//! side closes.
//!
//! **What the relay holds: nothing that can read a payload.** It has no key, it terminates no
//! Noise session, and after the preamble it does not parse, buffer for inspection, or log the
//! bytes it copies. Everything past the preamble is a Noise transport message, so the payload is
//! ciphertext the relay could not read even if it tried. What it necessarily learns is metadata:
//! which slot is active, when a connection opened and closed, and how many bytes each direction
//! carried. That is the threat model stated in `docs/host-transport.md`, and it is the whole of
//! what an eavesdropper positioned at the relay gets.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use thiserror::Error;

/// The preamble line this relay accepts.
pub const RELAY_PREAMBLE: &str = "DIRGHA-RELAY/1";
/// The role a host connection declares.
pub const ROLE_HOST: &str = "host";
/// The role an orchestrator connection declares.
pub const ROLE_ORCHESTRATOR: &str = "orchestrator";
/// A preamble is one short line; anything longer is not one of ours.
const MAX_PREAMBLE_BYTES: usize = 128;
/// Copy buffer size. The relay never looks inside it.
const PUMP_BUFFER: usize = 8 * 1024;
/// How long a side waits for its peer before the relay gives up on it.
const RENDEZVOUS_TIMEOUT: Duration = Duration::from_secs(120);

/// Where a relay writes its operational lines. Tests capture it; the binary sends it to stderr.
pub type RelayLog = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Debug, Error)]
pub enum RelayError {
    #[error("io: {0}")]
    Io(#[from] io::Error),
    #[error("RELAY_PREAMBLE_INVALID: {0}")]
    Preamble(String),
}

/// What the relay counted. Counts are the only thing it keeps: no bytes, no payloads.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RelayStats {
    pub pairs: u64,
    pub refused: u64,
    pub bytes_host_to_orchestrator: u64,
    pub bytes_orchestrator_to_host: u64,
}

#[derive(Default)]
struct Counters {
    pairs: AtomicU64,
    refused: AtomicU64,
    host_to_orchestrator: AtomicU64,
    orchestrator_to_host: AtomicU64,
}

impl Counters {
    fn snapshot(&self) -> RelayStats {
        RelayStats {
            pairs: self.pairs.load(Ordering::Relaxed),
            refused: self.refused.load(Ordering::Relaxed),
            bytes_host_to_orchestrator: self.host_to_orchestrator.load(Ordering::Relaxed),
            bytes_orchestrator_to_host: self.orchestrator_to_host.load(Ordering::Relaxed),
        }
    }
}

#[derive(Default)]
struct Slots {
    waiting: HashMap<String, Waiting>,
}

#[derive(Default)]
struct Waiting {
    host: Option<TcpStream>,
    orchestrator: Option<TcpStream>,
}

/// A running relay. Drop does not stop it; it serves until the process ends.
pub struct RelayHandle {
    pub addr: SocketAddr,
    counters: Arc<Counters>,
}

impl RelayHandle {
    pub fn stats(&self) -> RelayStats {
        self.counters.snapshot()
    }
}

/// Bind the relay's listening socket.
pub fn bind(addr: &str) -> io::Result<TcpListener> {
    TcpListener::bind(addr)
}

/// Serve until the process ends: accept, read one preamble, pair by slot, splice.
pub fn serve(listener: TcpListener, log: RelayLog) -> io::Result<RelayHandle> {
    let addr = listener.local_addr()?;
    let counters = Arc::new(Counters::default());
    let slots = Arc::new(Mutex::new(Slots::default()));

    let accept_counters = Arc::clone(&counters);
    let accept_slots = Arc::clone(&slots);
    let accept_log = Arc::clone(&log);
    thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(stream) => {
                    let counters = Arc::clone(&accept_counters);
                    let slots = Arc::clone(&accept_slots);
                    let log = Arc::clone(&accept_log);
                    thread::spawn(move || register(stream, &slots, &log, &counters));
                }
                Err(error) => (log)(&format!("relay: accept error: {error}")),
            }
        }
    });

    Ok(RelayHandle { addr, counters })
}

fn register(mut stream: TcpStream, slots: &Mutex<Slots>, log: &RelayLog, counters: &Arc<Counters>) {
    let peer = stream.peer_addr().map(|a| a.to_string()).unwrap_or_else(|_| "unknown".to_string());
    let preamble = match read_preamble(&mut stream) {
        Ok(preamble) => preamble,
        Err(error) => {
            counters.refused.fetch_add(1, Ordering::Relaxed);
            (log)(&format!("relay: refused {peer}: {error}"));
            let _ = stream.write_all(b"DIRGHA-RELAY/1 REFUSED\n");
            return;
        }
    };

    stream.set_read_timeout(Some(RENDEZVOUS_TIMEOUT)).ok();
    stream.set_nodelay(true).ok();
    let is_host = preamble.role == ROLE_HOST;
    let slot = preamble.slot.clone();

    let mut guard = slots.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut entry = guard.waiting.remove(&slot).unwrap_or_default();
    let occupied = if is_host { entry.host.is_some() } else { entry.orchestrator.is_some() };
    let counterpart = if is_host { entry.orchestrator.take() } else { entry.host.take() };

    if occupied {
        if is_host {
            entry.orchestrator = counterpart;
        } else {
            entry.host = counterpart;
        }
        guard.waiting.insert(slot.clone(), entry);
        drop(guard);
        counters.refused.fetch_add(1, Ordering::Relaxed);
        (log)(&format!(
            "relay: refused {peer}: slot={} already holds a {} connection",
            short(&slot),
            preamble.role
        ));
        return;
    }

    match counterpart {
        Some(other) => {
            drop(guard);
            counters.pairs.fetch_add(1, Ordering::Relaxed);
            (log)(&format!("relay: paired slot={}", short(&slot)));
            let (host_stream, orchestrator_stream) = if is_host { (stream, other) } else { (other, stream) };
            splice(host_stream, orchestrator_stream, Arc::clone(counters));
            (log)(&format!("relay: closed slot={}", short(&slot)));
        }
        None => {
            if is_host {
                entry.host = Some(stream);
            } else {
                entry.orchestrator = Some(stream);
            }
            guard.waiting.insert(slot.clone(), entry);
            drop(guard);
            (log)(&format!("relay: waiting slot={} role={}", short(&slot), preamble.role));
        }
    }
}

fn short(slot: &str) -> &str {
    &slot[..slot.len().min(8)]
}

struct Preamble {
    slot: String,
    role: String,
}

fn read_preamble(stream: &mut TcpStream) -> Result<Preamble, RelayError> {
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        let read = stream.read(&mut byte)?;
        if read == 0 {
            return Err(RelayError::Preamble("closed before a preamble".to_string()));
        }
        if byte[0] == b'\n' {
            break;
        }
        line.push(byte[0]);
        if line.len() > MAX_PREAMBLE_BYTES {
            return Err(RelayError::Preamble("preamble too long".to_string()));
        }
    }
    let text = String::from_utf8(line).map_err(|_| RelayError::Preamble("preamble is not utf-8".to_string()))?;
    let text = text.strip_suffix('\r').unwrap_or(&text);
    let mut parts = text.split(' ');
    let (Some(magic), Some(slot), Some(role), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return Err(RelayError::Preamble("expected 'DIRGHA-RELAY/1 <slot> <role>'".to_string()));
    };
    if magic != RELAY_PREAMBLE {
        return Err(RelayError::Preamble(format!("unknown protocol '{magic}'")));
    }
    if slot.len() < 32 || slot.len() > 128 || !slot.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(RelayError::Preamble("slot must be 32 to 128 hex characters".to_string()));
    }
    if role != ROLE_HOST && role != ROLE_ORCHESTRATOR {
        return Err(RelayError::Preamble(format!("unknown role '{role}'")));
    }
    Ok(Preamble { slot: slot.to_ascii_lowercase(), role: role.to_string() })
}

/// Copy bytes both ways until either side closes. The buffer below is the only place a payload
/// exists in this process, and it is never logged, stored, or handed to another thread.
fn splice(host: TcpStream, orchestrator: TcpStream, counters: Arc<Counters>) {
    let (host_read, orchestrator_write) = match (host.try_clone(), orchestrator.try_clone()) {
        (Ok(a), Ok(b)) => (a, b),
        _ => return,
    };

    let forward_counters = Arc::clone(&counters);
    let forward = thread::spawn(move || {
        pump(host, orchestrator_write, forward_counters, Direction::HostToOrchestrator)
    });
    pump(orchestrator, host_read, counters, Direction::OrchestratorToHost);
    let _ = forward.join();
}

#[derive(Clone, Copy)]
enum Direction {
    HostToOrchestrator,
    OrchestratorToHost,
}

fn pump(mut from: TcpStream, mut to: TcpStream, counters: Arc<Counters>, direction: Direction) {
    let mut buffer = [0u8; PUMP_BUFFER];
    loop {
        match from.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                match direction {
                    Direction::HostToOrchestrator => {
                        counters.host_to_orchestrator.fetch_add(read as u64, Ordering::Relaxed);
                    }
                    Direction::OrchestratorToHost => {
                        counters.orchestrator_to_host.fetch_add(read as u64, Ordering::Relaxed);
                    }
                }
                if to.write_all(&buffer[..read]).is_err() {
                    break;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => continue,
            Err(_) => break,
        }
    }
    // Propagate EOF as a half-close, not a full close: a full close here can discard the last
    // frame still in the send buffer and turn a clean refusal into a reset at the far end.
    let _ = to.shutdown(std::net::Shutdown::Write);
}

/// A log sink that writes to stderr, for the binary.
pub fn stderr_log() -> RelayLog {
    Arc::new(|line: &str| eprintln!("{line}"))
}
