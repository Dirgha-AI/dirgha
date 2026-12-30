//! The relay forwards bytes and nothing else. These tests assert that from the outside: what it
//! copies arrives intact, and what it writes — its log and its counters, its whole interface
//! boundary — never contains the payload it copied.

use dirgha_relay::{bind, serve, RelayLog};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SENTINEL: &str = "SENTINEL-RELAY-CANARY-7f3a9c-do-not-log";
const SLOT: &str = "4f1c2b3a4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8";

struct Captured {
    lines: Arc<Mutex<String>>,
    relay: dirgha_relay::RelayHandle,
}

fn start() -> Captured {
    let lines = Arc::new(Mutex::new(String::new()));
    let sink = Arc::clone(&lines);
    let log: RelayLog = Arc::new(move |line: &str| {
        sink.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push_str(&format!("{line}\n"));
    });
    let listener = bind("127.0.0.1:0").unwrap();
    let relay = serve(listener, log).unwrap();
    Captured { lines, relay }
}

impl Captured {
    fn log(&self) -> String {
        self.lines.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    fn wait_for(&self, needle: &str) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if self.log().contains(needle) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("relay never logged '{needle}'; log was:\n{}", self.log());
    }
}

fn connect(relay: &Captured, role: &str) -> TcpStream {
    let stream = TcpStream::connect(relay.relay.addr).unwrap();
    let mut writer = stream.try_clone().unwrap();
    writer.write_all(format!("DIRGHA-RELAY/2 {SLOT} {role}\n").as_bytes()).unwrap();
    writer.flush().unwrap();
    stream
}

fn read_exact(stream: &mut TcpStream, len: usize) -> Vec<u8> {
    let mut buf = vec![0u8; len];
    stream.read_exact(&mut buf).unwrap();
    buf
}

#[test]
fn relay_cannot_read_a_payload() {
    let relay = start();
    let mut host = connect(&relay, "host");
    let mut orchestrator = connect(&relay, "orchestrator");
    relay.wait_for("paired");

    host.write_all(SENTINEL.as_bytes()).unwrap();
    host.flush().unwrap();
    assert_eq!(read_exact(&mut orchestrator, SENTINEL.len()), SENTINEL.as_bytes());

    let reply = format!("reply-{SENTINEL}");
    orchestrator.write_all(reply.as_bytes()).unwrap();
    orchestrator.flush().unwrap();
    assert_eq!(read_exact(&mut host, reply.len()), reply.as_bytes());

    let log = relay.log();
    assert!(
        !log.contains("SENTINEL"),
        "the relay wrote payload content into its log: {log}"
    );
    assert!(log.contains(&SLOT[..8]), "the relay should log the routing slot, which is metadata: {log}");

    let stats = format!("{:?}", relay.relay.stats());
    assert!(!stats.contains("SENTINEL"), "relay counters must name nothing but counts: {stats}");

    let counted = relay.relay.stats();
    assert_eq!(counted.pairs, 1, "{counted:?}");
    assert_eq!(counted.bytes_host_to_orchestrator, SENTINEL.len() as u64, "{counted:?}");
    assert_eq!(counted.bytes_orchestrator_to_host, reply.len() as u64, "{counted:?}");

    drop(host);
    drop(orchestrator);
}

#[test]
fn relay_refuses_a_connection_without_a_valid_preamble() {
    let relay = start();
    let mut stream = TcpStream::connect(relay.relay.addr).unwrap();
    stream.write_all(b"GET / HTTP/1.1\r\n\r\n").unwrap();
    stream.flush().unwrap();

    // A refused peer gets the line and then the socket goes away; on Windows that surfaces as a
    // reset rather than a clean EOF, so read until either.
    let mut reply = Vec::new();
    let mut buffer = [0u8; 64];
    loop {
        match stream.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(read) => reply.extend_from_slice(&buffer[..read]),
        }
    }
    let reply = String::from_utf8_lossy(&reply).to_string();
    assert!(reply.contains("REFUSED"), "{reply}");
    relay.wait_for("refused");
    assert_eq!(relay.relay.stats().refused, 1);
}

#[test]
fn relay_refuses_the_classical_version_one_preamble() {
    assert_eq!(dirgha_relay::RELAY_PREAMBLE, "DIRGHA-RELAY/2");
    let relay = start();
    let mut stream = TcpStream::connect(relay.relay.addr).unwrap();
    stream.write_all(format!("DIRGHA-RELAY/1 {SLOT} host\n").as_bytes()).unwrap();
    stream.flush().unwrap();

    let mut reply = Vec::new();
    let mut buffer = [0u8; 64];
    loop {
        match stream.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(read) => reply.extend_from_slice(&buffer[..read]),
        }
    }
    let reply = String::from_utf8_lossy(&reply).to_string();
    assert!(reply.contains("REFUSED"), "{reply}");
    relay.wait_for("refused");
    assert_eq!(relay.relay.stats().refused, 1);
}
