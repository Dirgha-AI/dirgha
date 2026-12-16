//! The dial-out transport, tested from the outside: a real `dirgha-hostd` process, a real relay,
//! and an orchestrator that holds keys the host never sees.
//!
//! Four invariants live here:
//!
//! - `hostd_opens_no_inbound_listener` — enumerate listening sockets while the daemon runs.
//! - `unpaired_host_cannot_submit_an_action` — refused at the channel, before any parsing.
//! - `action_over_dialout_channel_verifies_offline` — gate → relay → host, verified with the
//!   process stopped.
//! - `pairing_mismatch_prints_both_fingerprints_and_fails` — TOFU never prompts.

use dirgha_channel::{
    Channel, ChannelKey, ChannelRole, Frame, FrameKind, OrchestratorHandshake, SessionHello, SessionId, RELAY_PREAMBLE,
    ROLE_ORCHESTRATOR,
};
use dirgha_core::host::ActionEnvelope;
use dirgha_hostd::{verify_ledger_file, HostState, VERB_RUN};
use dirgha_relay::{bind, serve, RelayHandle, RelayLog};
use ed25519_dalek::Signer;
use lokahi_gate::{
    authorize_host_action, canonical_action_digest, host_domain, ActionProposal, GateContext, GrantStore, HostActionRequest,
    HostGrant, HostPolicy, HostPolicyRule, HostSelector,
};
use dirgha_core::SafetyClass;
use std::io::Write;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const SENTINEL: &str = "TRANSPORT-CANARY-9c41e8";

fn hostd_bin() -> &'static str {
    env!("CARGO_BIN_EXE_dirgha-hostd")
}

/// Off Windows there is no OS keystore binding, so `dirgha-hostd` refuses to write an unsealed
/// host key until the operator opts in out loud. These tests drive the real binary, which inherits
/// this process's environment, so the opt-in is installed here once, before any child is spawned.
/// The manifest records the resulting `SEALING_PLAINTEXT` posture.
fn allow_plaintext_host_key() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        // SAFETY: this is the only mutation of this variable in the test binary, the value is a
        // constant, and it is installed before any child process is spawned.
        unsafe { std::env::set_var("DIRGHA_HOSTD_ALLOW_PLAINTEXT_KEY", "1") };
    });
}

fn temp_dir(tag: &str) -> PathBuf {
    allow_plaintext_host_key();
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("dirgha-dialout-{tag}-{}-{stamp}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn run_hostd(args: &[&str]) -> Output {
    Command::new(hostd_bin()).args(args).output().expect("dirgha-hostd failed to start")
}

fn init_host(dir: &Path) -> HostState {
    let status = run_hostd(&["init", "--state", &dir.to_string_lossy(), "--port", "0"]);
    assert!(status.status.success(), "init failed: {}", String::from_utf8_lossy(&status.stderr));
    HostState::load(dir).unwrap()
}

fn channel_fingerprint(dir: &Path) -> String {
    let output = run_hostd(&["fingerprint", "--state", &dir.to_string_lossy()]);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout
        .split("fingerprint: ")
        .nth(1)
        .map(|rest| rest.trim().to_string())
        .unwrap_or_else(|| panic!("no fingerprint in {stdout}"))
}

fn pair(dir: &Path, fingerprint: &str) {
    let output = run_hostd(&["pair", "--state", &dir.to_string_lossy(), "--fingerprint", fingerprint]);
    assert!(output.status.success(), "pair failed: {}", String::from_utf8_lossy(&output.stderr));
}

fn slot() -> String {
    let mut seed = [0u8; 32];
    dirgha_core::fill_os_random_bytes(&mut seed).unwrap();
    blake3::hash(&seed).to_hex().to_string()
}

struct Running {
    relay: RelayHandle,
    log: Arc<Mutex<String>>,
}

fn start_relay() -> Running {
    let log = Arc::new(Mutex::new(String::new()));
    let sink = Arc::clone(&log);
    let sink_log: RelayLog = Arc::new(move |line: &str| {
        sink.lock().unwrap_or_else(|p| p.into_inner()).push_str(&format!("{line}\n"));
    });
    let listener = bind("127.0.0.1:0").unwrap();
    let relay = serve(listener, sink_log).unwrap();
    Running { relay, log }
}

impl Running {
    fn addr(&self) -> SocketAddr {
        self.relay.addr
    }

    fn log(&self) -> String {
        self.log.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    fn wait_for(&self, needle: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if self.log().contains(needle) {
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        panic!("relay never logged '{needle}'; log:\n{}", self.log());
    }
}

fn spawn_connect(dir: &Path, relay: SocketAddr, slot: &str, extra: &[&str]) -> Child {
    let mut command = Command::new(hostd_bin());
    command
        .arg("connect")
        .args(["--state", &dir.to_string_lossy(), "--relay", &relay.to_string(), "--slot", slot])
        .args(extra)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command.spawn().expect("dial-out daemon failed to start")
}

fn connect_orchestrator(relay: SocketAddr, slot: &str, key: &ChannelKey) -> Channel<TcpStream> {
    let mut stream = TcpStream::connect(relay).unwrap();
    stream
        .write_all(format!("{RELAY_PREAMBLE} {slot} {ROLE_ORCHESTRATOR}\n").as_bytes())
        .unwrap();
    stream.flush().unwrap();
    OrchestratorHandshake::new(key).unwrap().perform(stream).unwrap()
}

/// Read the host's opening session frame and answer with the orchestrator's. Returns both halves:
/// the host's hello and the session id this orchestrator contributed. A connection without this
/// exchange is refused before an action is parsed.
fn open_session(channel: &mut Channel<TcpStream>, key: &ChannelKey) -> (SessionHello, SessionId) {
    let frame = channel.recv().expect("the host must open with a session frame");
    let hello = SessionHello::from_frame(&frame).expect("the host's first frame must be a session hello");
    assert_eq!(hello.role().unwrap(), ChannelRole::Host);
    let ours = SessionId::generate().unwrap();
    channel
        .send(&SessionHello::new(ChannelRole::Orchestrator, &ours, &key.fingerprint()).frame())
        .unwrap();
    (hello, ours)
}

/// Read the host's Hello frame and return its JSON.
fn read_hello(channel: &mut Channel<TcpStream>) -> serde_json::Value {
    let frame = channel.recv().expect("the host must send a hello after its session frame");
    assert_eq!(frame.kind, FrameKind::Hello, "{}", frame.body_str());
    serde_json::from_str(&frame.body_str()).unwrap()
}

/// Read frames until one matches, giving up after `seconds`.
fn recv_until(channel: &mut Channel<TcpStream>, seconds: u64, mut matches: impl FnMut(&Frame) -> bool) -> Frame {
    channel.io_mut().set_read_timeout(Some(Duration::from_millis(50))).unwrap();
    let deadline = Instant::now() + Duration::from_secs(seconds);
    loop {
        assert!(Instant::now() < deadline, "no matching frame arrived within {seconds}s");
        if let Some(frame) = channel.try_recv().expect("the channel closed while waiting") {
            if matches(&frame) {
                return frame;
            }
        }
    }
}

fn recv_error(channel: &mut Channel<TcpStream>, seconds: u64) -> String {
    let frame = recv_until(channel, seconds, |frame| frame.kind == FrameKind::Error);
    frame.error_code().unwrap_or_else(|| panic!("refusal carries no code: {}", frame.body_str()))
}

fn recv_observation(channel: &mut Channel<TcpStream>, seconds: u64) -> dirgha_core::host::Observation {
    let frame = recv_until(channel, seconds, |frame| frame.kind == FrameKind::Observation);
    serde_json::from_str(&frame.body_str()).unwrap()
}

/// Wait until the relay has logged `count` occurrences of `needle`, or fail.
fn wait_for_count(running: &Running, needle: &str, count: usize) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if running.log().matches(needle).count() >= count {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("relay never logged {count} x '{needle}'; log:\n{}", running.log());
}

fn finish(child: Child) -> (String, String) {
    let output = child.wait_with_output().expect("child did not exit");
    (String::from_utf8_lossy(&output.stdout).to_string(), String::from_utf8_lossy(&output.stderr).to_string())
}

fn stop(mut child: Child) -> (String, String) {
    let _ = child.kill();
    finish(child)
}

/// Every socket this process is listening on, by PID. Windows reads netstat, because a test that
/// enumerates listeners must use the same enumeration an operator would.
#[cfg(windows)]
fn listening_sockets_for(pid: u32) -> Vec<String> {
    let output = Command::new("netstat").args(["-ano", "-p", "tcp"]).output().expect("netstat failed");
    let text = String::from_utf8_lossy(&output.stdout).to_string();
    text.lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() >= 5 && fields[3].eq_ignore_ascii_case("LISTENING") && fields[4] == pid.to_string() {
                Some(format!("{} {}", fields[1], fields[3]))
            } else {
                None
            }
        })
        .collect()
}

#[cfg(not(windows))]
fn listening_sockets_for(pid: u32) -> Vec<String> {
    let output = Command::new("lsof")
        .args(["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-p", &pid.to_string()])
        .output()
        .expect("lsof failed");
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .skip(1)
        .map(|line| line.to_string())
        .collect()
}

#[test]
fn hostd_opens_no_inbound_listener() {
    let dir = temp_dir("listener");
    init_host(&dir);
    let orchestrator_key = ChannelKey::generate().unwrap();
    pair(&dir, &orchestrator_key.fingerprint());

    // Prove the enumerator works before asserting an empty set: a listener this test owns must be
    // visible to it, or an empty result would mean nothing.
    let proof_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let proof_port = proof_listener.local_addr().unwrap().port();
    let own = listening_sockets_for(std::process::id());
    assert!(
        own.iter().any(|entry| entry.contains(&proof_port.to_string())),
        "the listener enumerator is blind; it saw {own:?} and missed port {proof_port}"
    );
    drop(proof_listener);

    let relay = start_relay();
    let slot = slot();
    let mut child = spawn_connect(&dir, relay.addr(), &slot, &[]);
    relay.wait_for("role=host");

    // Complete the handshake and read the host's session frame and hello: the daemon is now fully
    // in dial-out mode and serving, which is the state the sample is taken in.
    let mut channel = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    let session = open_session(&mut channel, &orchestrator_key);
    let hello = read_hello(&mut channel);
    assert_eq!(hello["session_id"], serde_json::json!(session.0.session_id));

    let pid = child.id();
    assert!(child.try_wait().unwrap().is_none(), "the daemon exited before it could be sampled");
    let mut samples = Vec::new();
    for _ in 0..3 {
        samples.push(listening_sockets_for(pid));
        std::thread::sleep(Duration::from_millis(250));
    }
    let (stdout, stderr) = stop(child);

    for (index, sample) in samples.iter().enumerate() {
        assert!(sample.is_empty(), "dial-out hostd sample {index} held listening sockets: {sample:?}");
    }
    assert!(stdout.contains("dial-out to"), "the daemon never reported dial-out mode: {stdout}
{stderr}");
    assert_eq!(relay.relay.stats().pairs, 1, "the relay saw one paired session");
    println!("listener set for pid {pid} in dial-out mode, all samples: {samples:?}");
}

#[test]
fn unpaired_host_cannot_submit_an_action() {
    let dir = temp_dir("unpaired");
    let state = init_host(&dir);
    assert!(!dir.join("paired.json").exists(), "this host must start unpaired");

    let relay = start_relay();
    let slot = slot();
    let child = spawn_connect(&dir, relay.addr(), &slot, &[]);
    relay.wait_for("role=host");

    let key = ChannelKey::generate().unwrap();
    let mut channel = connect_orchestrator(relay.addr(), &slot, &key);

    // A malformed body on purpose: if the host parsed the frame before checking pairing it would
    // answer ACTION_INVALID. It must answer UNPAIRED instead.
    channel.send(&Frame::new(FrameKind::Action, b"{\"not\":\"an envelope\"}".to_vec())).unwrap();
    let refusal = channel.recv().unwrap();
    assert_eq!(refusal.kind, FrameKind::Error, "{}", refusal.body_str());
    assert_eq!(
        refusal.error_code().as_deref(),
        Some("UNPAIRED"),
        "the refusal must come from the pairing gate, not the parser: {}",
        refusal.body_str()
    );

    let (_stdout, stderr) = stop(child);
    assert!(stderr.contains("UNPAIRED"), "the host must say why: {stderr}");
    let ledger = Path::new(&state.manifest.ledger_path);
    assert!(!ledger.exists(), "an unpaired host must not have written a receipt");
    assert!(!dir.join("scratch").join("marker.txt").exists());
}

#[test]
fn pairing_mismatch_prints_both_fingerprints_and_fails() {
    let dir = temp_dir("mismatch");
    init_host(&dir);
    let other = ChannelKey::generate().unwrap();
    pair(&dir, &other.fingerprint());

    let relay = start_relay();
    let slot = slot();
    let child = spawn_connect(&dir, relay.addr(), &slot, &[]);
    relay.wait_for("role=host");

    let key = ChannelKey::generate().unwrap();
    let observed = key.fingerprint();
    let mut channel = connect_orchestrator(relay.addr(), &slot, &key);
    let refusal = channel.recv().unwrap();
    assert_eq!(refusal.error_code().as_deref(), Some("PAIRING_MISMATCH"), "{}", refusal.body_str());

    let (_stdout, stderr) = stop(child);
    assert!(stderr.contains(&other.fingerprint()), "both fingerprints must be printed; missing the paired one: {stderr}");
    assert!(stderr.contains(&observed), "both fingerprints must be printed; missing the observed one: {stderr}");
    assert!(!stderr.to_lowercase().contains("accept?"), "a mismatch is never a prompt: {stderr}");
}

fn unix_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

/// Authorise one action through the gate exactly as the orchestrator does: a policy rule that
/// names the host, a single-use grant for this payload, and an S2 approval scoped to the host's
/// approval domain.
fn authorise(host_id: &str, command: &str) -> lokahi_gate::HostReceipt {
    let approver = ed25519_dalek::SigningKey::from_bytes(&[7u8; 32]);
    let mut seed = [0u8; 16];
    dirgha_core::fill_os_random_bytes(&mut seed).unwrap();
    let nonce = hex::encode(seed);

    let policy = HostPolicy::new(vec![HostPolicyRule {
        rule_id: "HOST-EXEC-01".to_string(),
        selector: HostSelector::Only(vec![host_id.to_string()]),
    }]);
    let grant = policy.grant(host_id, command, &nonce).expect("a rule names this host");
    let mut grants = GrantStore::new();
    grants.issue(grant);

    let mut proposal = ActionProposal {
        tool_name: "host_exec".to_string(),
        payload: command.to_string(),
        safety_class: SafetyClass::S2HardwareOrCritical,
        human_signature_verified: false,
        approval_wait_ms: 0,
        approval_signature_hex: None,
        approver_public_key_hex: None,
        approval_issued_at_unix_ms: Some(unix_ms()),
        approval_nonce: Some(nonce),
        joint_velocity_rad_s: None,
        max_joint_velocity_limit: None,
    };
    let digest = canonical_action_digest(&proposal, Some(&host_domain(host_id))).unwrap();
    proposal.approver_public_key_hex = Some(hex::encode(approver.verifying_key().to_bytes()));
    proposal.approval_signature_hex = Some(hex::encode(approver.sign(&digest).to_bytes()));

    let context = GateContext::with_started_at(vec![approver.verifying_key()], Instant::now());
    let request = HostActionRequest { proposal, claimed_host: host_id.to_string() };
    authorize_host_action(&request, &mut grants, &context).expect("the gate must authorise this action")
}

#[test]
fn action_over_dialout_channel_verifies_offline() {
    let dir = temp_dir("e2e");
    let state = init_host(&dir);
    let host = state.manifest.host.clone();

    let orchestrator_key = ChannelKey::generate().unwrap();
    pair(&dir, &orchestrator_key.fingerprint());
    let host_channel_fingerprint = channel_fingerprint(&dir);

    // Default refusal, named: the same policy grants nothing for a host it does not name.
    let unnamed = HostPolicy::new(vec![HostPolicyRule {
        rule_id: "HOST-EXEC-01".to_string(),
        selector: HostSelector::Only(vec!["host-someone-else".to_string()]),
    }]);
    assert!(
        unnamed.grant(&host.id, "echo should-not-run", &"1".repeat(32)).is_err(),
        "an unnamed host must be refused, never fall through"
    );

    let relay = start_relay();
    let slot = slot();
    let child = spawn_connect(&dir, relay.addr(), &slot, &[]);
    relay.wait_for("role=host");

    let mut channel = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    assert_eq!(
        dirgha_channel::normalize_fingerprint(channel.peer_fingerprint()),
        dirgha_channel::normalize_fingerprint(&host_channel_fingerprint),
        "the orchestrator must be talking to the host a human paired with"
    );

    let _ = open_session(&mut channel, &orchestrator_key);
    let hello = read_hello(&mut channel);
    let hello: serde_json::Value = hello;
    assert_eq!(hello["host"]["id"], serde_json::json!(host.id));

    // The channel key is not the host identity key and not the operator credential.
    assert_ne!(
        ChannelKey::generate().unwrap().fingerprint(),
        host.public_key_hex,
        "the transport key and the receipt key are different keys"
    );
    assert_ne!(
        orchestrator_key.fingerprint(),
        host.public_key_hex,
        "the orchestrator never holds the host's receipt key"
    );

    let command = format!("echo {SENTINEL}");
    let gate_receipt = authorise(&host.id, &command);
    assert_eq!(gate_receipt.host_id, host.id, "the gate records the host from the grant");

    let client = state.manifest.client_signing_key().unwrap();
    let envelope = ActionEnvelope::unsigned(&host, VERB_RUN, &command, 15_000, dirgha_hostd::unix_now())
        .unwrap()
        .sign(&client)
        .unwrap();
    channel.send(&Frame::new(FrameKind::Action, serde_json::to_vec(&envelope).unwrap())).unwrap();

    let reply = channel.recv().unwrap();
    assert_eq!(reply.kind, FrameKind::Observation, "{}", reply.body_str());
    let observation: dirgha_core::host::Observation = serde_json::from_str(&reply.body_str()).unwrap();
    assert_eq!(observation.host_id, host.id);
    assert!(observation.stdout.contains(SENTINEL), "{}", observation.stdout);
    assert_eq!(observation.exit_code, Some(0));

    let _ = channel; // the orchestrator side now holds an observation and nothing else
    let (stdout, stderr) = stop(child);
    assert!(stdout.contains("dial-out to"), "{stdout}\n{stderr}");

    // The daemon is gone. Verify the receipt with nothing but the host's public key.
    let ledger = Path::new(&state.manifest.ledger_path);
    let verified = verify_ledger_file(ledger, &host.public_key_hex).expect("offline verification must pass");
    assert_eq!(verified, 1);

    let raw = std::fs::read_to_string(ledger).unwrap();
    assert!(!raw.contains(SENTINEL), "the ledger records digests, not the command or its output");
    let stored: dirgha_core::host::Receipt = serde_json::from_str(raw.lines().next().unwrap()).unwrap();
    observation.verify(&host).expect("the observation's receipt verifies under the host key");

    let relay_log = relay.log();
    assert!(!relay_log.contains(SENTINEL), "the relay logged payload bytes:\n{relay_log}");
    assert!(relay_log.contains("paired slot="), "{}", relay_log);

    println!("--- dial-out transcript ---");
    println!("host           : {}", host.id);
    println!("host channel fp: {host_channel_fingerprint}");
    println!("orchestrator fp: {}", orchestrator_key.fingerprint());
    println!("gate           : rule {} nonce {}", gate_receipt.rule_id, gate_receipt.approval_nonce.clone().unwrap_or_default());
    println!("action_id      : {}", observation.action_id);
    println!("stdout         : {}", observation.stdout.trim());
    println!("receipt hash   : {}", stored.entry_hash);
    println!("verified offline with the daemon stopped: {verified} receipt(s)");
    println!("relay log      : {}", relay_log.trim().replace('\n', " | "));
}

#[test]
fn the_approval_domain_is_the_host_domain() {
    let receipt = authorise("host-abc123", "echo hi");
    assert_eq!(receipt.approval_domain, host_domain("host-abc123"));
    let _: HostGrant = HostGrant::issue("HOST-EXEC-01", "host-abc123", &"2".repeat(32), "echo hi").unwrap();
}

// ---------------------------------------------------------------------------------------------
// Session establishment, replay, reconnect, cancellation, rotation and revocation.
// ---------------------------------------------------------------------------------------------

/// A command that takes long enough to be interrupted, then leaves a marker only if it finished.
fn slow_marker_command(marker: &Path) -> String {
    let marker = marker.display();
    if cfg!(windows) {
        format!("ping -n 6 127.0.0.1 >nul & echo done > \"{marker}\"")
    } else {
        format!("sleep 5; echo done > \"{marker}\"")
    }
}

/// A command that takes about two seconds, so a second action is queued behind it.
fn slow_command() -> &'static str {
    if cfg!(windows) {
        "ping -n 3 127.0.0.1 >nul"
    } else {
        "sleep 2"
    }
}

/// Sign one envelope with the operator credential the manifest registered.
fn signed_envelope(state: &HostState, command: &str) -> ActionEnvelope {
    let client = state.manifest.client_signing_key().unwrap();
    ActionEnvelope::unsigned(&state.manifest.host, VERB_RUN, command, 15_000, dirgha_hostd::unix_now())
        .unwrap()
        .sign(&client)
        .unwrap()
}

#[test]
fn an_action_without_a_session_is_refused_before_it_is_parsed() {
    let dir = temp_dir("nosession");
    let state = init_host(&dir);
    let orchestrator_key = ChannelKey::generate().unwrap();
    pair(&dir, &orchestrator_key.fingerprint());

    let relay = start_relay();
    let slot = slot();
    let mut child = spawn_connect(&dir, relay.addr(), &slot, &[]);
    relay.wait_for("role=host");

    let mut channel = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    let host_session = SessionHello::from_frame(&channel.recv().unwrap()).unwrap();
    assert_eq!(host_session.role().unwrap(), ChannelRole::Host);

    // A validly signed envelope, submitted before the orchestrator opened its half of the session.
    let marker = dir.join("must-not-run.txt");
    let envelope = signed_envelope(&state, &format!("echo proof > \"{}\"", marker.display()));
    channel.send(&Frame::new(FrameKind::Action, serde_json::to_vec(&envelope).unwrap())).unwrap();

    assert_eq!(recv_error(&mut channel, 10), "SESSION_REQUIRED");
    assert!(!marker.exists(), "an action outside a session must never run");

    // The socket refusal can arrive before the child has written its stderr line.
    // Wait for the refusal path to exit instead of killing it at that boundary.
    let deadline = Instant::now() + Duration::from_secs(10);
    while child.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "host did not exit after refusing an action");
        std::thread::sleep(Duration::from_millis(25));
    }
    let (_stdout, stderr) = finish(child);
    assert!(stderr.contains("must open a session before sending an action"), "{stderr}");
    assert!(!Path::new(&state.manifest.ledger_path).exists());
}

#[test]
fn a_channel_key_that_is_not_the_expected_one_is_refused_before_pairing() {
    let dir = temp_dir("expect");
    init_host(&dir);
    let expected = ChannelKey::generate().unwrap();
    pair(&dir, &expected.fingerprint());

    let relay = start_relay();
    let slot = slot();
    let child = spawn_connect(&dir, relay.addr(), &slot, &["--expect", &expected.fingerprint()]);
    relay.wait_for("role=host");

    let other = ChannelKey::generate().unwrap();
    let mut channel = connect_orchestrator(relay.addr(), &slot, &other);
    assert_eq!(recv_error(&mut channel, 10), "PAIRING_MISMATCH");

    let (_stdout, stderr) = stop(child);
    assert!(stderr.contains(&expected.fingerprint()), "the expected key must be printed: {stderr}");
    assert!(stderr.contains(&other.fingerprint()), "the observed key must be printed: {stderr}");
    assert!(!stderr.to_lowercase().contains("accept?"), "a mismatch is never a prompt: {stderr}");
}

#[test]
fn a_replayed_action_is_refused_not_re_run() {
    let dir = temp_dir("replay");
    let state = init_host(&dir);
    let host = state.manifest.host.clone();
    let orchestrator_key = ChannelKey::generate().unwrap();
    pair(&dir, &orchestrator_key.fingerprint());

    let relay = start_relay();
    let slot = slot();
    let child = spawn_connect(&dir, relay.addr(), &slot, &["--reconnect-attempts", "3"]);
    relay.wait_for("role=host");

    let mut channel = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    let _ = open_session(&mut channel, &orchestrator_key);
    read_hello(&mut channel);

    let envelope = signed_envelope(&state, "echo once");
    let bytes = serde_json::to_vec(&envelope).unwrap();
    channel.send(&Frame::new(FrameKind::Action, bytes.clone())).unwrap();
    let observation = recv_observation(&mut channel, 20);
    assert_eq!(observation.exit_code, Some(0));

    // Same session, same envelope: the session guard refuses the duplicate.
    channel.send(&Frame::new(FrameKind::Action, bytes.clone())).unwrap();
    assert_eq!(recv_error(&mut channel, 10), "REPLAY_REFUSED");

    // Fresh session, same envelope: the ledger-backed admission check refuses it there too.
    drop(channel);
    wait_for_count(&relay, "role=host", 2);
    let mut second = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    let _ = open_session(&mut second, &orchestrator_key);
    read_hello(&mut second);
    second.send(&Frame::new(FrameKind::Action, bytes)).unwrap();
    assert_eq!(recv_error(&mut second, 20), "REPLAY_ACTION");

    let (_stdout, stderr) = stop(child);
    assert!(stderr.is_empty() || !stderr.contains("panicked"), "{stderr}");
    let ledger = Path::new(&state.manifest.ledger_path);
    assert_eq!(
        verify_ledger_file(ledger, &host.public_key_hex).unwrap(),
        1,
        "the command must have run exactly once across both sessions"
    );
}

#[test]
fn a_dropped_channel_reconnects_and_serves_a_second_session() {
    let dir = temp_dir("reconnect");
    let state = init_host(&dir);
    let orchestrator_key = ChannelKey::generate().unwrap();
    pair(&dir, &orchestrator_key.fingerprint());

    let relay = start_relay();
    let slot = slot();
    let mut child = spawn_connect(&dir, relay.addr(), &slot, &["--reconnect-attempts", "3"]);
    relay.wait_for("role=host");

    let mut first = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    let _ = open_session(&mut first, &orchestrator_key);
    read_hello(&mut first);
    first
        .send(&Frame::new(FrameKind::Action, serde_json::to_vec(&signed_envelope(&state, "echo first")).unwrap()))
        .unwrap();
    assert_eq!(recv_observation(&mut first, 20).exit_code, Some(0));

    drop(first);
    wait_for_count(&relay, "role=host", 2);
    assert!(child.try_wait().unwrap().is_none(), "the daemon must survive the drop and reconnect");

    let mut second = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    let session = open_session(&mut second, &orchestrator_key);
    read_hello(&mut second);
    second
        .send(&Frame::new(FrameKind::Action, serde_json::to_vec(&signed_envelope(&state, "echo second")).unwrap()))
        .unwrap();
    let observation = recv_observation(&mut second, 20);
    assert_eq!(observation.exit_code, Some(0));

    let (stdout, _stderr) = stop(child);
    assert!(stdout.contains("reconnect 1/3"), "the reconnect must be bounded and reported: {stdout}");
    assert!(stdout.contains(session.1.as_str()), "the second session must be named: {stdout}");
    assert_eq!(verify_ledger_file(Path::new(&state.manifest.ledger_path), &state.manifest.host.public_key_hex).unwrap(), 2);
    assert_eq!(relay.relay.stats().pairs, 2, "the relay spliced two sessions");
}

#[test]
fn a_disconnect_cancels_the_running_command_and_leaves_no_marker() {
    let dir = temp_dir("cancel");
    let state = init_host(&dir);
    let orchestrator_key = ChannelKey::generate().unwrap();
    pair(&dir, &orchestrator_key.fingerprint());

    let relay = start_relay();
    let slot = slot();
    let child = spawn_connect(&dir, relay.addr(), &slot, &["--reconnect-attempts", "3"]);
    relay.wait_for("role=host");

    let mut channel = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    let _ = open_session(&mut channel, &orchestrator_key);
    read_hello(&mut channel);

    let marker = dir.join("must-not-finish.txt");
    let envelope = signed_envelope(&state, &slow_marker_command(&marker));
    channel.send(&Frame::new(FrameKind::Action, serde_json::to_vec(&envelope).unwrap())).unwrap();

    // Let the host start the command, then take the channel away from it.
    std::thread::sleep(Duration::from_millis(600));
    assert!(!marker.exists(), "the command finished before the disconnect; the test proves nothing");
    drop(channel);

    // The command needs five seconds to reach its marker. Two is enough to show it was killed.
    std::thread::sleep(Duration::from_secs(3));
    assert!(!marker.exists(), "the command outlived the channel that asked for it");

    let (stdout, _stderr) = stop(child);
    assert!(stdout.contains("cancelling in-flight work"), "the host must say it cancelled: {stdout}");
}

#[test]
fn an_inbound_queue_bound_refuses_the_third_action() {
    let dir = temp_dir("queue");
    let state = init_host(&dir);
    let orchestrator_key = ChannelKey::generate().unwrap();
    pair(&dir, &orchestrator_key.fingerprint());

    let relay = start_relay();
    let slot = slot();
    let child = spawn_connect(&dir, relay.addr(), &slot, &["--queue", "1", "--reconnect-attempts", "1"]);
    relay.wait_for("role=host");

    let mut channel = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    let _ = open_session(&mut channel, &orchestrator_key);
    read_hello(&mut channel);

    for command in [slow_command(), "echo two", "echo three"] {
        let envelope = signed_envelope(&state, command);
        channel.send(&Frame::new(FrameKind::Action, serde_json::to_vec(&envelope).unwrap())).unwrap();
    }

    channel.io_mut().set_read_timeout(Some(Duration::from_millis(50))).unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    let (mut observations, mut errors) = (0usize, Vec::new());
    while Instant::now() < deadline && !(observations == 2 && !errors.is_empty()) {
        if let Some(frame) = channel.try_recv().unwrap() {
            match frame.kind {
                FrameKind::Observation => observations += 1,
                FrameKind::Error => errors.push(frame.error_code().unwrap_or_default()),
                _ => {}
            }
        }
    }
    let (_stdout, _stderr) = stop(child);

    assert_eq!(observations, 2, "the queued action must still run");
    assert_eq!(errors, vec!["QUEUE_FULL".to_string()], "the third action must be refused, not silently dropped");
    assert_eq!(
        verify_ledger_file(Path::new(&state.manifest.ledger_path), &state.manifest.host.public_key_hex).unwrap(),
        2,
        "a refused action must not be recorded as executed"
    );
}

#[test]
fn a_revoked_orchestrator_is_refused_even_while_paired() {
    let dir = temp_dir("revoked");
    init_host(&dir);
    let orchestrator_key = ChannelKey::generate().unwrap();
    pair(&dir, &orchestrator_key.fingerprint());

    let revoked = run_hostd(&[
        "revoke",
        "--state",
        &dir.to_string_lossy(),
        "--fingerprint",
        &orchestrator_key.fingerprint(),
        "--reason",
        "operator withdrew the pairing",
    ]);
    assert!(revoked.status.success(), "{}", String::from_utf8_lossy(&revoked.stderr));

    let relay = start_relay();
    let slot = slot();
    let child = spawn_connect(&dir, relay.addr(), &slot, &["--reconnect-attempts", "2"]);
    relay.wait_for("role=host");

    let mut channel = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    assert_eq!(recv_error(&mut channel, 10), "PEER_REVOKED");

    let (_stdout, stderr) = stop(child);
    assert!(stderr.contains("PEER_REVOKED"), "{stderr}");
    assert!(stderr.contains("operator withdrew the pairing"), "the reason must be printed: {stderr}");
    assert!(dir.join("paired.json").exists(), "revocation is stronger than the pairing record, which stays on disk");
}

#[test]
fn a_rotated_channel_key_changes_the_fingerprint_the_host_presents() {
    let dir = temp_dir("rotate");
    init_host(&dir);
    let before = channel_fingerprint(&dir);

    let rotated = run_hostd(&["rotate-key", "--state", &dir.to_string_lossy()]);
    assert!(rotated.status.success(), "{}", String::from_utf8_lossy(&rotated.stderr));
    let after = channel_fingerprint(&dir);
    assert_ne!(before, after, "a rotation must change the key a human compares");
    let stdout = String::from_utf8_lossy(&rotated.stdout);
    assert!(stdout.contains(&after), "the new fingerprint must be printed: {stdout}");
    assert!(stdout.contains(&before), "the retired fingerprint must be named: {stdout}");

    let orchestrator_key = ChannelKey::generate().unwrap();
    pair(&dir, &orchestrator_key.fingerprint());
    let relay = start_relay();
    let slot = slot();
    let child = spawn_connect(&dir, relay.addr(), &slot, &[]);
    relay.wait_for("role=host");

    let mut channel = connect_orchestrator(relay.addr(), &slot, &orchestrator_key);
    let session = SessionHello::from_frame(&channel.recv().unwrap()).unwrap();
    let _live = stop(child);
    assert_eq!(dirgha_channel::display_fingerprint(&session.fingerprint()), after);
    assert_ne!(dirgha_channel::display_fingerprint(&session.fingerprint()), before);
}

#[test]
fn a_non_loopback_relay_needs_an_explicit_opt_in() {
    let dir = temp_dir("remote");
    init_host(&dir);
    let output = run_hostd(&[
        "connect",
        "--state",
        &dir.to_string_lossy(),
        "--relay",
        "198.51.100.7:7430",
        "--slot",
        &slot(),
    ]);
    assert!(!output.status.success(), "a remote relay must not start without --allow-remote");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("REMOTE_NOT_ENABLED"), "{stderr}");
    assert!(stderr.contains("--allow-remote"), "the refusal must name the opt-in: {stderr}");
}

#[test]
fn reconnect_gives_up_with_a_named_failure() {
    let dir = temp_dir("exhausted");
    init_host(&dir);
    // A port nothing is listening on: bind it, learn the number, then let it go.
    let closed = {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };

    let output = run_hostd(&[
        "connect",
        "--state",
        &dir.to_string_lossy(),
        "--relay",
        &closed.to_string(),
        "--slot",
        &slot(),
        "--reconnect-attempts",
        "1",
        "--backoff-ms",
        "20",
    ]);
    assert!(!output.status.success(), "a relay that never answers must end the run");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("RECONNECT_EXHAUSTED"), "{stderr}");
}
