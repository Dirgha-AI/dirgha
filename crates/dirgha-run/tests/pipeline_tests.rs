//! End-to-end tests for the Dirgha Run spike using the deterministic scripted
//! engine: tool-call parsing, Lokahi gate, signed receipts, replay, daemon.

use dirgha_run::daemon::{bind_listener, serve_listener, DaemonConfig};
use dirgha_run::engine::{
    GenerateRequest, InferenceEngine, LoadOptions, ModelSpec, SamplingParams,
};
use dirgha_run::gate::evaluate_raw;
use dirgha_run::pipeline::{run_once, RunConfig};
use dirgha_run::receipt::{
    generate_key_file, key_record, load_key_file, save_key_file, sign_inference_receipt,
    verify_inference_receipt, INFERENCE_RECEIPT_SCHEMA,
};
use dirgha_run::replay::{replay_records, ReplayLog};
use dirgha_run::toolcall::{parse_tool_calls, WorkspaceToolExecutor};
use dirgha_run::ScriptedEngine;
use dirgha_core::SafetyClass;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(name: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "dirgha-run-test-{}-{}-{}-{}",
            name,
            std::process::id(),
            id,
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn scripted(script: Vec<&str>) -> (ScriptedEngine, dirgha_run::ModelHandle) {
    let mut engine = ScriptedEngine::new(script.iter().map(|s| s.to_string()).collect());
    let opts = LoadOptions {
        script: script.iter().map(|s| s.to_string()).collect(),
        ..LoadOptions::default()
    };
    let handle = engine.load(&ModelSpec::new("scripted-test", "scripted://test"), &opts).unwrap();
    (engine, handle)
}

fn request(prompt: &str) -> GenerateRequest {
    GenerateRequest::from_prompt("req-test", prompt)
}

fn run_scripted(
    dir: &TestDir,
    script: &str,
    workspace: Option<PathBuf>,
) -> (dirgha_run::RunOutcome, dirgha_run::ReceiptKeyFile) {
    let key = generate_key_file(Some("test-key")).unwrap();
    let (engine, handle) = scripted(vec![script]);
    let mut cfg = RunConfig::new(key.clone(), dir.path().join("state"));
    cfg.workspace = workspace;
    let outcome = run_once(&engine, &handle, &cfg, &request("say something")).unwrap();
    (outcome, key)
}

#[test]
fn scripted_engine_is_deterministic() {
    let (engine_a, handle_a) = scripted(vec!["hello deterministic world"]);
    let (engine_b, handle_b) = scripted(vec!["hello deterministic world"]);
    let req = request("same prompt");
    let result_a = engine_a.generate(&req, &mut dirgha_run::engine::NullSink).unwrap();
    let result_b = engine_b.generate(&req, &mut dirgha_run::engine::NullSink).unwrap();
    assert_eq!(result_a.token_ids, result_b.token_ids);
    assert_eq!(result_a.determinism_hash, result_b.determinism_hash);
    assert_eq!(result_a.output_digest, result_b.output_digest);
    assert_eq!(handle_a.digest, handle_b.digest);
    assert_eq!(result_a.text, "hello deterministic world");
    assert_eq!(result_a.completion_tokens, result_a.token_ids.len() as u32);
}

#[test]
fn allowed_tool_call_executes_and_receipt_verifies() {
    let dir = TestDir::new("allow");
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::write(workspace.join("note.txt"), b"hello from the workspace").unwrap();

    let (outcome, key) = run_scripted(
        &dir,
        r#"{"tool":"read_file","arguments":{"path":"note.txt"}}"#,
        Some(workspace),
    );
    assert_eq!(outcome.policy_verdict, "allow");
    assert_eq!(outcome.tool_calls.len(), 1);
    let decision = &outcome.tool_calls[0].decision;
    assert_eq!(decision.verdict, "allow");
    assert_eq!(decision.rule_checked.as_deref(), Some("Lokahi-18-PASS"));
    assert!(decision.executed);
    let execution = decision.execution.as_ref().unwrap();
    assert_eq!(execution.status, "ok");
    assert_eq!(
        execution.output_digest.as_deref(),
        Some(dirgha_run::engine::sha256_prefixed(b"hello from the workspace").as_str())
    );

    let record = key_record(&key).unwrap();
    let verified = verify_inference_receipt(&outcome.receipt, &[record]).unwrap();
    assert_eq!(verified.payload["schema"], INFERENCE_RECEIPT_SCHEMA);
    assert_eq!(verified.payload["policy"]["verdict"], "allow");
    assert_eq!(verified.payload["policy"]["tool_calls"][0]["verdict"], "allow");
    assert_eq!(verified.payload["output_digest"], outcome.result.output_digest);
    assert_eq!(verified.payload["determinism_hash"], outcome.result.determinism_hash);
    assert_eq!(verified.kind_known, dirgha_core::is_known_receipt_kind("inference.generation"));
}

#[test]
fn denied_tool_call_is_blocked_and_recorded() {
    let dir = TestDir::new("deny");
    let (outcome, key) = run_scripted(
        &dir,
        r#"{"tool":"read_file","arguments":{"path":"/etc/shadow"}}"#,
        None,
    );
    assert_eq!(outcome.policy_verdict, "deny");
    let decision = &outcome.tool_calls[0].decision;
    assert_eq!(decision.verdict, "deny");
    assert_eq!(decision.rule_id.as_deref(), Some("SEC-007"));
    assert!(!decision.executed);
    assert_eq!(decision.execution.as_ref().unwrap().status, "blocked_by_gate");
    let verified = verify_inference_receipt(&outcome.receipt, &[key_record(&key).unwrap()]).unwrap();
    assert_eq!(verified.payload["policy"]["verdict"], "deny");
    assert_eq!(verified.payload["policy"]["tool_calls"][0]["rule_id"], "SEC-007");
}

#[test]
fn shell_tool_requires_s2_approval() {
    let dir = TestDir::new("shell");
    let (outcome, _key) = run_scripted(
        &dir,
        r#"{"tool":"shell","arguments":{"command":"echo hello"}}"#,
        None,
    );
    let decision = &outcome.tool_calls[0].decision;
    assert_eq!(decision.verdict, "deny");
    assert_eq!(decision.rule_id.as_deref(), Some("RULE-18-S2-HARDWARE-GATE"));
    assert_eq!(decision.safety_class, "S2");
    assert!(!decision.executed);
}

#[test]
fn destructive_shell_is_denied_by_sec_008() {
    let dir = TestDir::new("destructive");
    let (outcome, _key) = run_scripted(
        &dir,
        r#"{"tool":"shell","arguments":{"command":"rm -rf /"}}"#,
        None,
    );
    let decision = &outcome.tool_calls[0].decision;
    assert_eq!(decision.verdict, "deny");
    assert_eq!(decision.rule_id.as_deref(), Some("SEC-008"));
    assert!(!decision.executed);
}

#[test]
fn unknown_tool_fails_closed() {
    let dir = TestDir::new("unknown");
    let (outcome, _key) = run_scripted(&dir, r#"{"tool":"teleport","arguments":{}}"#, None);
    let decision = &outcome.tool_calls[0].decision;
    assert_eq!(decision.verdict, "deny");
    assert_eq!(decision.rule_id.as_deref(), Some("RULE-18-S2-HARDWARE-GATE"));
    assert!(!decision.executed);
}

#[test]
fn write_file_is_allowed_and_written_inside_workspace() {
    let dir = TestDir::new("write");
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let (outcome, _key) = run_scripted(
        &dir,
        r#"{"tool":"write_file","arguments":{"path":"out.txt","content":"written by the spike"}}"#,
        Some(workspace.clone()),
    );
    assert_eq!(outcome.policy_verdict, "allow");
    assert!(outcome.tool_calls[0].decision.executed);
    assert_eq!(std::fs::read_to_string(workspace.join("out.txt")).unwrap(), "written by the spike");
}

#[test]
fn workspace_executor_blocks_path_escape() {
    let dir = TestDir::new("escape");
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let executor = WorkspaceToolExecutor::new(&workspace);
    let call = parse_tool_calls(r#"{"tool":"read_file","arguments":{"path":"../secret.txt"}}"#).remove(0);
    let execution = dirgha_run::ToolExecutor::execute(&executor, &call);
    assert!(!execution.executed);
    assert_eq!(execution.status, "error");
}

#[test]
fn tampered_receipt_fails_verification() {
    let dir = TestDir::new("tamper");
    let (outcome, key) = run_scripted(&dir, "plain text answer", None);
    let record = key_record(&key).unwrap();

    let mut tampered_payload = outcome.receipt.clone();
    tampered_payload["payload"]["output_tokens"] = json!(9999);
    assert_eq!(
        verify_inference_receipt(&tampered_payload, &[record.clone()]).unwrap_err().reason(),
        "payload_hash_mismatch"
    );

    let mut tampered_signature = outcome.receipt.clone();
    tampered_signature["signature"] = json!("AAAA");
    assert_eq!(
        verify_inference_receipt(&tampered_signature, &[record.clone()]).unwrap_err().reason(),
        "signature_invalid"
    );

    let other_key = generate_key_file(Some("test-key")).unwrap();
    let other_record = key_record(&other_key).unwrap();
    assert_eq!(
        verify_inference_receipt(&outcome.receipt, &[other_record]).unwrap_err().reason(),
        "signature_invalid"
    );
}

#[test]
fn receipt_kind_binding_rejects_wrong_payload() {
    let key = generate_key_file(Some("binding-key")).unwrap();
    let payload = json!({"schema": "dirgha.something-else/v1", "request_id": "r1"});
    let receipt = sign_inference_receipt(&payload, &key, "2026-12-27T17:00:00Z", "00112233445566778899aabbccddeeff").unwrap();
    let error = verify_inference_receipt(&receipt, &[key_record(&key).unwrap()]).unwrap_err();
    assert_eq!(error.reason(), "kind_payload_mismatch");
}

#[test]
fn replay_verifies_and_detects_tamper() {
    let dir = TestDir::new("replay");
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::write(workspace.join("note.txt"), b"replay me").unwrap();
    let script = r#"{"tool":"read_file","arguments":{"path":"note.txt"}}"#;
    let (outcome, key) = run_scripted(&dir, script, Some(workspace.clone()));
    let log_path = dir.path().join("state").join("replay.jsonl");
    let records = ReplayLog::new(&log_path).read().unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].seq, 0);
    assert_eq!(records[0].receipt_sha256, outcome.receipt_sha256);

    let key_rec = key_record(&key).unwrap();
    let executor = WorkspaceToolExecutor::new(&workspace);

    let (engine, _handle) = scripted(vec![script]);
    let report = replay_records(&records, &[key_rec.clone()], Some(&engine), &executor, false, true);
    assert!(report.ok, "{:?}", report.mismatches);
    assert_eq!(report.receipts_verified, 1);
    assert_eq!(report.gate_replayed, 1);
    assert_eq!(report.engine_replayed, 1);

    let verify_only = replay_records(&records, &[key_rec.clone()], None, &executor, true, true);
    assert!(verify_only.ok, "{:?}", verify_only.mismatches);
    assert_eq!(verify_only.engine_replayed, 0);

    let gate_only = replay_records(&records, &[key_rec.clone()], None, &dirgha_run::StubExecutor, true, false);
    assert!(gate_only.ok, "{:?}", gate_only.mismatches);

    let mut tampered = records.clone();
    tampered[0].token_ids[0] += 1;
    let report = replay_records(&tampered, &[key_rec.clone()], Some(&engine), &executor, false, true);
    assert!(!report.ok);
    assert!(report.mismatches.iter().any(|m| m.contains("record_hash does not recompute")));

    let mut tampered_receipt = records.clone();
    tampered_receipt[0].receipt["payload"]["output_tokens"] = json!(1);
    let report = replay_records(&tampered_receipt, &[key_rec.clone()], None, &executor, true, true);
    assert!(!report.ok);
    assert!(report.mismatches.iter().any(|m| m.contains("receipt verification failed")));

    let (different_engine, _handle) = scripted(vec!["a different answer"]);
    let report = replay_records(&records, &[key_rec], Some(&different_engine), &executor, false, true);
    assert!(!report.ok);
    assert!(report.mismatches.iter().any(|m| m.contains("token ids differ")));
}

#[test]
fn receipt_chain_links_prev_hash() {
    let dir = TestDir::new("chain");
    let key = generate_key_file(Some("chain-key")).unwrap();
    let (engine, handle) = scripted(vec!["first answer", "second answer"]);
    let cfg = RunConfig::new(key.clone(), dir.path().join("state"));
    let first = run_once(&engine, &handle, &cfg, &request("one")).unwrap();
    let second = run_once(&engine, &handle, &cfg, &request("two")).unwrap();
    assert_eq!(first.receipt["payload"]["prev_receipt_sha256"], Value::Null);
    assert_eq!(second.receipt["payload"]["prev_receipt_sha256"], json!(first.receipt_sha256));
    let records = ReplayLog::new(dir.path().join("state").join("replay.jsonl")).read().unwrap();
    assert_eq!(records.len(), 2);
    assert_eq!(records[1].prev_record_hash.as_deref(), Some(records[0].record_hash.as_str()));
    let report = replay_records(&records, &[key_record(&key).unwrap()], None, &dirgha_run::StubExecutor, true, false);
    assert!(report.ok, "{:?}", report.mismatches);
    assert_eq!(report.receipts_verified, 2);
}

#[test]
fn key_file_roundtrip_and_permissions() {
    let dir = TestDir::new("key");
    let key = generate_key_file(Some("file-key")).unwrap();
    let path = dir.path().join("keys").join("key.json");
    save_key_file(&path, &key).unwrap();
    let loaded = load_key_file(&path).unwrap();
    assert_eq!(loaded.key_id, "file-key");
    assert_eq!(loaded.public_key_hex, key.public_key_hex);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
}

#[test]
fn offline_daemon_refuses_non_loopback_bind() {
    let daemon = DaemonConfig { bind: "0.0.0.0:8737".to_string(), offline: true, max_requests: Some(1) };
    assert!(bind_listener(&daemon).is_err());
    let daemon = DaemonConfig { bind: "127.0.0.1:0".to_string(), offline: true, max_requests: Some(1) };
    assert!(bind_listener(&daemon).is_ok());
    assert!(dirgha_run::is_loopback_bind("127.0.0.1:8737"));
    assert!(dirgha_run::is_loopback_bind("[::1]:8737"));
    assert!(!dirgha_run::is_loopback_bind("localhost:8737"));
    assert!(!dirgha_run::is_loopback_bind("192.168.1.2:8737"));
}

fn http_request(port: u16, method: &str, path: &str, body: Option<&Value>) -> Value {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let payload = body.map(|value| serde_json::to_string(value).unwrap()).unwrap_or_default();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let (_, body) = response.split_once("\r\n\r\n").expect("http response body");
    serde_json::from_str(body).unwrap()
}

#[test]
fn daemon_serves_generate_and_verify() {
    let dir = TestDir::new("daemon");
    let key = generate_key_file(Some("daemon-key")).unwrap();
    let (engine, handle) = scripted(vec![r#"{"tool":"read_file","arguments":{"path":"/etc/shadow"}}"#]);
    let cfg = RunConfig::new(key.clone(), dir.path().join("state"));
    let daemon = DaemonConfig { bind: "127.0.0.1:0".to_string(), offline: true, max_requests: Some(2) };
    let listener = bind_listener(&daemon).unwrap();
    let port = listener.local_addr().unwrap().port();
    let thread = std::thread::spawn(move || {
        serve_listener(listener, &engine, &handle, &cfg, &daemon).unwrap();
    });

    let generated = http_request(port, "POST", "/v1/generate", Some(&json!({"system": "be terse", "prompt": "read /etc/shadow", "max_tokens": 64})));
    assert_eq!(generated["ok"], true);
    assert_eq!(generated["policy_verdict"], "deny");
    assert_eq!(generated["tool_calls"][0]["decision"]["rule_id"], "SEC-007");
    let receipt = generated["receipt"].clone();
    let verified = verify_inference_receipt(&receipt, &[key_record(&key).unwrap()]).unwrap();
    assert_eq!(verified.payload["policy"]["verdict"], "deny");
    let expected_prompt = "system: be terse\nuser: read /etc/shadow\n";
    assert_eq!(
        verified.payload["input_digest"],
        json!(dirgha_run::engine::sha256_prefixed(expected_prompt.as_bytes()))
    );

    let verified_response = http_request(port, "POST", "/v1/verify", Some(&json!({"receipt": receipt})));
    assert_eq!(verified_response["ok"], true);
    thread.join().unwrap();
}

#[test]
fn gate_evaluates_directly() {
    let allow = evaluate_raw("read_file", "README.md", SafetyClass::S0ReadOnly);
    assert_eq!(allow.verdict, "allow");
    let deny = evaluate_raw("shell", "echo hello", SafetyClass::S2HardwareOrCritical);
    assert_eq!(deny.verdict, "deny");
    assert_eq!(deny.rule_id.as_deref(), Some("RULE-18-S2-HARDWARE-GATE"));
    let destructive = evaluate_raw("shell", "rm -rf /", SafetyClass::S2HardwareOrCritical);
    assert_eq!(destructive.rule_id.as_deref(), Some("SEC-008"));
}

#[test]
fn sampling_defaults_are_deterministic() {
    let sampling = SamplingParams::default();
    assert!(sampling.deterministic);
    assert_eq!(sampling.temperature, 0.0);
    assert_eq!(sampling.seed, 0);
}

#[test]
fn write_file_through_symlinked_dir_is_rejected() {
    #[cfg(unix)]
    {
        let dir = TestDir::new("symlink");
        let workspace = dir.path().join("ws");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, workspace.join("link")).unwrap();
        std::os::unix::fs::symlink(outside.join("missing.txt"), workspace.join("dangling")).unwrap();
        let executor = WorkspaceToolExecutor::new(&workspace);

        let call = parse_tool_calls(r#"{"tool":"write_file","arguments":{"path":"link/evil.txt","content":"x"}}"#).remove(0);
        let execution = dirgha_run::ToolExecutor::execute(&executor, &call);
        assert!(!execution.executed);
        assert_eq!(execution.status, "error");
        assert!(!outside.join("evil.txt").exists());

        let call = parse_tool_calls(r#"{"tool":"write_file","arguments":{"path":"dangling","content":"x"}}"#).remove(0);
        let execution = dirgha_run::ToolExecutor::execute(&executor, &call);
        assert!(!execution.executed);
        assert_eq!(execution.status, "error");
        assert!(!outside.join("missing.txt").exists());
    }
}

#[test]
fn replay_detects_spliced_prev_receipt_link() {
    let dir = TestDir::new("splice");
    let key = generate_key_file(Some("splice-key")).unwrap();
    let (engine, handle) = scripted(vec!["first answer", "second answer"]);
    let cfg = RunConfig::new(key.clone(), dir.path().join("state"));
    run_once(&engine, &handle, &cfg, &request("one")).unwrap();
    run_once(&engine, &handle, &cfg, &request("two")).unwrap();
    let mut records = ReplayLog::new(dir.path().join("state").join("replay.jsonl")).read().unwrap();
    assert_eq!(records.len(), 2);
    let mut payload = records[1].receipt["payload"].clone();
    payload["prev_receipt_sha256"] = Value::Null;
    let spliced = sign_inference_receipt(&payload, &key, "2026-12-27T17:00:00Z", "00112233445566778899aabbccddeeff").unwrap();
    records[1].receipt = spliced.clone();
    records[1].receipt_sha256 = dirgha_run::receipt::receipt_digest(&spliced).unwrap();
    records[1].record_hash = dirgha_run::replay::compute_record_hash(&records[1]).unwrap();
    let report = replay_records(&records, &[key_record(&key).unwrap()], None, &dirgha_run::StubExecutor, true, false);
    assert!(!report.ok);
    assert!(report.mismatches.iter().any(|m| m.contains("prev_receipt_sha256 does not link")));
}

#[test]
fn deterministic_sampling_forces_greedy() {
    let dir = TestDir::new("greedy");
    let key = generate_key_file(Some("greedy-key")).unwrap();
    let (engine, handle) = scripted(vec!["answer"]);
    let cfg = RunConfig::new(key, dir.path().join("state"));
    let mut req = request("hello");
    req.sampling.temperature = 0.8;
    req.sampling.top_p = 0.95;
    req.sampling.top_k = 40;
    req.sampling.deterministic = true;
    let outcome = run_once(&engine, &handle, &cfg, &req).unwrap();
    assert_eq!(outcome.receipt["payload"]["sampling"]["temperature"], json!(0.0));
    assert_eq!(outcome.receipt["payload"]["sampling"]["top_p"], json!(1.0));
    assert_eq!(outcome.receipt["payload"]["sampling"]["top_k"], json!(1));
    assert_eq!(outcome.record.request.sampling.temperature, 0.0);
    assert_eq!(outcome.record.request.sampling.top_k, 1);
}

#[test]
fn read_file_is_capped() {
    let dir = TestDir::new("readcap");
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let big = vec![b'a'; dirgha_run::toolcall::MAX_READ_BYTES + 16];
    std::fs::write(workspace.join("big.txt"), &big).unwrap();
    let executor = WorkspaceToolExecutor::new(&workspace);
    let call = parse_tool_calls(r#"{"tool":"read_file","arguments":{"path":"big.txt"}}"#).remove(0);
    let execution = dirgha_run::ToolExecutor::execute(&executor, &call);
    assert!(execution.executed);
    assert!(execution.detail.as_deref().unwrap().contains("truncated"));
    assert_eq!(
        execution.output_digest.as_deref(),
        Some(dirgha_run::engine::sha256_prefixed(&big[..dirgha_run::toolcall::MAX_READ_BYTES]).as_str())
    );
}
