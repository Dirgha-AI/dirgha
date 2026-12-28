//! Loopback-only daemon for the Dirgha Run spike.
//!
//! `dirgha-run serve` exposes three JSON routes over HTTP/1.1 on loopback:
//! `GET /health`, `POST /v1/generate`, `POST /v1/verify` and `GET /v1/receipts`.
//! The daemon refuses any non-loopback bind and contains no network client:
//! in offline mode it makes zero outbound calls by construction.

use crate::engine::{ChatMessage, GenerateRequest, InferenceEngine, ModelHandle, SamplingParams};
use crate::pipeline::{run_once, RunConfig, RunError};
use crate::receipt::{key_record, verify_inference_receipt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub bind: String,
    pub offline: bool,
    pub max_requests: Option<u64>,
}

impl Default for DaemonConfig {
    fn default() -> Self {
        Self { bind: "127.0.0.1:8737".to_string(), offline: true, max_requests: None }
    }
}

pub fn is_loopback_bind(bind: &str) -> bool {
    let host = match bind.rsplit_once(':') {
        Some((host, _port)) => host,
        None => bind,
    };
    let host = host.trim_matches(|c| c == '[' || c == ']');
    matches!(host, "127.0.0.1" | "::1")
}

pub fn bind_listener(daemon: &DaemonConfig) -> Result<TcpListener, RunError> {
    if !is_loopback_bind(&daemon.bind) {
        return Err(RunError::State(format!(
            "refusing non-loopback bind '{}': the spike serves loopback only",
            daemon.bind
        )));
    }
    TcpListener::bind(&daemon.bind).map_err(|error| RunError::State(format!("bind {}: {error}", daemon.bind)))
}

pub fn serve(
    engine: &dyn InferenceEngine,
    handle: &ModelHandle,
    cfg: &RunConfig,
    daemon: &DaemonConfig,
) -> Result<(), RunError> {
    let listener = bind_listener(daemon)?;
    serve_listener(listener, engine, handle, cfg, daemon)
}

pub fn serve_listener(
    listener: TcpListener,
    engine: &dyn InferenceEngine,
    handle: &ModelHandle,
    cfg: &RunConfig,
    daemon: &DaemonConfig,
) -> Result<(), RunError> {
    let mut served = 0u64;
    for stream in listener.incoming() {
        let Ok(mut stream) = stream else { continue };
        let _ = handle_connection(&mut stream, engine, handle, cfg);
        served += 1;
        if let Some(max) = daemon.max_requests {
            if served >= max {
                break;
            }
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct GenerateBody {
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    messages: Vec<ChatMessage>,
    #[serde(default)]
    system: Option<String>,
    #[serde(default)]
    max_tokens: Option<u32>,
    #[serde(default)]
    temperature: Option<f32>,
    #[serde(default)]
    top_p: Option<f32>,
    #[serde(default)]
    top_k: Option<i32>,
    #[serde(default)]
    seed: Option<u64>,
    #[serde(default)]
    deterministic: Option<bool>,
    #[serde(default)]
    grammar: Option<String>,
    #[serde(default)]
    grammar_root: Option<String>,
}

fn read_request(stream: &mut TcpStream) -> Result<(String, String, Vec<u8>), String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        let read = stream.read(&mut chunk).map_err(|error| error.to_string())?;
        if read == 0 {
            return Err("connection closed before headers".to_string());
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(position) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            header_end = position + 4;
            break;
        }
        if buffer.len() > 64 * 1024 {
            return Err("headers too large".to_string());
        }
    }
    let header_text = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("/").to_string();
    let mut content_length = 0usize;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().unwrap_or(0);
            }
        }
    }
    if content_length > MAX_REQUEST_BYTES {
        return Err("request body too large".to_string());
    }
    let mut body = buffer[header_end..].to_vec();
    while body.len() < content_length {
        let read = stream.read(&mut chunk).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(content_length);
    Ok((method, path, body))
}

fn write_response(stream: &mut TcpStream, status: &str, body: &Value) -> Result<(), String> {
    let text = serde_json::to_string(body).map_err(|error| error.to_string())?;
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
        text.len()
    );
    stream.write_all(response.as_bytes()).map_err(|error| error.to_string())?;
    stream.flush().map_err(|error| error.to_string())
}

fn receipt_summaries(cfg: &RunConfig) -> Vec<Value> {
    let path = cfg.state_dir.join("receipts.jsonl");
    let Ok(text) = std::fs::read_to_string(path) else { return Vec::new() };
    text.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .map(|line| json!({"seq": line.get("seq"), "receipt_sha256": line.get("receipt_sha256")}))
        .collect()
}

fn model_label(handle: &ModelHandle) -> String {
    std::path::Path::new(&handle.model_id)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(&handle.model_id)
        .to_string()
}

fn handle_connection(
    stream: &mut TcpStream,
    engine: &dyn InferenceEngine,
    handle: &ModelHandle,
    cfg: &RunConfig,
) -> Result<(), String> {
    let (method, path, body) = read_request(stream)?;
    let route = path.split('?').next().unwrap_or("/");
    match (method.as_str(), route) {
        ("GET", "/health") => write_response(
            stream,
            "200 OK",
            &json!({
                "ok": true,
                "model": model_label(handle),
                "model_digest": handle.digest,
                "backend": handle.backend,
                "device": handle.device,
                "offline": cfg.offline,
                "receipts": receipt_summaries(cfg).len(),
            }),
        ),
        ("GET", "/v1/receipts") => {
            let receipts = receipt_summaries(cfg);
            write_response(stream, "200 OK", &json!({"count": receipts.len(), "receipts": receipts}))
        }
        ("POST", "/v1/generate") => {
            let parsed: GenerateBody = match serde_json::from_slice(&body) {
                Ok(parsed) => parsed,
                Err(error) => {
                    return write_response(stream, "400 Bad Request", &json!({"ok": false, "error": format!("invalid JSON: {error}")}));
                }
            };
            let mut messages = Vec::new();
            if let Some(system) = &parsed.system {
                messages.push(ChatMessage::new("system", system.clone()));
            }
            let prompt = match (&parsed.prompt, parsed.messages.is_empty()) {
                (Some(prompt), true) => {
                    messages.push(ChatMessage::new("user", prompt.clone()));
                    None
                }
                (Some(prompt), false) => Some(prompt.clone()),
                (None, _) => None,
            };
            messages.extend(parsed.messages.clone());
            let mut sampling = SamplingParams::default();
            if let Some(max_tokens) = parsed.max_tokens {
                sampling.max_tokens = max_tokens;
            }
            if let Some(temperature) = parsed.temperature {
                sampling.temperature = temperature;
            }
            if let Some(top_p) = parsed.top_p {
                sampling.top_p = top_p;
            }
            if let Some(top_k) = parsed.top_k {
                sampling.top_k = top_k;
            }
            if let Some(seed) = parsed.seed {
                sampling.seed = seed;
            }
            if let Some(deterministic) = parsed.deterministic {
                sampling.deterministic = deterministic;
            }
            let request_id = parsed.request_id.unwrap_or_else(|| {
                let mut bytes = [0u8; 8];
                let _ = dirgha_core::fill_os_random_bytes(&mut bytes);
                format!("req-{}", hex::encode(bytes))
            });
            let request = GenerateRequest {
                request_id,
                messages,
                prompt,
                sampling,
                grammar: parsed.grammar,
                grammar_root: parsed.grammar_root,
                stop: Vec::new(),
            };
            match run_once(engine, handle, cfg, &request) {
                Ok(outcome) => write_response(
                    stream,
                    "200 OK",
                    &json!({
                        "ok": true,
                        "request_id": request.request_id,
                        "text": outcome.result.text,
                        "tool_calls": outcome.tool_calls,
                        "policy_verdict": outcome.policy_verdict,
                        "receipt_sha256": outcome.receipt_sha256,
                        "receipt": outcome.receipt,
                        "replay_seq": outcome.record.seq,
                    }),
                ),
                Err(error) => write_response(stream, "500 Internal Server Error", &json!({"ok": false, "error": error.to_string()})),
            }
        }
        ("POST", "/v1/verify") => {
            let value: Value = match serde_json::from_slice(&body) {
                Ok(value) => value,
                Err(error) => {
                    return write_response(stream, "400 Bad Request", &json!({"ok": false, "error": format!("invalid JSON: {error}")}));
                }
            };
            let receipt = value.get("receipt").cloned().unwrap_or(value);
            match key_record(&cfg.key) {
                Ok(record) => match verify_inference_receipt(&receipt, &[record]) {
                    Ok(verified) => write_response(
                        stream,
                        "200 OK",
                        &json!({
                            "ok": true,
                            "receipt_sha256": verified.receipt_sha256,
                            "key_id": verified.key_id,
                            "kind_known": verified.kind_known,
                        }),
                    ),
                    Err(error) => write_response(stream, "200 OK", &json!({"ok": false, "reason": error.reason()})),
                },
                Err(error) => write_response(stream, "500 Internal Server Error", &json!({"ok": false, "error": error.to_string()})),
            }
        }
        _ => write_response(stream, "404 Not Found", &json!({"ok": false, "error": "not found"})),
    }
}
