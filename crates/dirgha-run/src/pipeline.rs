//! The run pipeline: generate, parse tool calls, Lokahi gate, execute allowed
//! calls, sign the inference receipt and append the replay record.

use crate::engine::{
    grammar_digest, sha256_prefixed, EngineError, GenerateRequest, GenerateResult,
    InferenceEngine, LoadOptions, ModelHandle, ModelSpec, NullSink,
};
use crate::gate::{policy_verdict, run_gated_tool_calls};
use crate::llama::LlamaCppEngine;
use crate::mock::ScriptedEngine;
use crate::receipt::{
    now_rfc3339, random_nonce, receipt_digest, sign_inference_receipt, ReceiptKeyFile,
    RunReceiptError, INFERENCE_RECEIPT_SCHEMA,
};
use crate::replay::{ReplayEngine, ReplayLog, ReplayModel, ReplayRecord, ReplayToolCall};
use crate::toolcall::{parse_tool_calls, StubExecutor, ToolExecutor, WorkspaceToolExecutor};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum RunError {
    #[error("engine: {0}")]
    Engine(#[from] EngineError),
    #[error("receipt: {0}")]
    Receipt(#[from] RunReceiptError),
    #[error("receipt: {0}")]
    CoreReceipt(#[from] dirgha_core::ReceiptError),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("state: {0}")]
    State(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineKind {
    Auto,
    Llama,
    Scripted,
}

impl EngineKind {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.to_ascii_lowercase().as_str() {
            "auto" => Ok(EngineKind::Auto),
            "llama" | "llama.cpp" | "llamacpp" => Ok(EngineKind::Llama),
            "scripted" | "mock" => Ok(EngineKind::Scripted),
            other => Err(format!("unknown engine '{other}' (expected auto, llama or scripted)")),
        }
    }
}

/// Build and load an engine. `Auto` picks llama.cpp when the crate was built
/// with the `llama` feature, otherwise the scripted engine.
pub fn build_engine(
    kind: EngineKind,
    model: &ModelSpec,
    opts: &LoadOptions,
) -> Result<(Box<dyn InferenceEngine>, ModelHandle), RunError> {
    let resolved = match kind {
        EngineKind::Auto => {
            if cfg!(feature = "llama") {
                EngineKind::Llama
            } else {
                EngineKind::Scripted
            }
        }
        other => other,
    };
    match resolved {
        EngineKind::Llama => {
            let mut engine = LlamaCppEngine::new();
            let handle = engine.load(model, opts)?;
            Ok((Box::new(engine), handle))
        }
        _ => {
            let mut engine = ScriptedEngine::new(opts.script.clone());
            let handle = engine.load(model, opts)?;
            Ok((Box::new(engine), handle))
        }
    }
}

#[derive(Debug, Clone)]
pub struct RunConfig {
    pub key: ReceiptKeyFile,
    pub workspace: Option<PathBuf>,
    pub state_dir: PathBuf,
    pub policy_profile: String,
    pub offline: bool,
}

impl RunConfig {
    pub fn new(key: ReceiptKeyFile, state_dir: impl Into<PathBuf>) -> Self {
        Self {
            key,
            workspace: None,
            state_dir: state_dir.into(),
            policy_profile: "default".to_string(),
            offline: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RunOutcome {
    pub record: ReplayRecord,
    pub receipt: Value,
    pub receipt_sha256: String,
    pub result: GenerateResult,
    pub tool_calls: Vec<ReplayToolCall>,
    pub policy_verdict: String,
    pub receipt_path: PathBuf,
}

pub fn hardware_fingerprint(device: &str) -> String {
    let machine_id = std::fs::read_to_string("/etc/machine-id").unwrap_or_default();
    let material = format!(
        "dirgha.run.hardware/v1|{}|{}|{}|{}",
        std::env::consts::ARCH,
        std::env::consts::OS,
        device,
        machine_id.trim()
    );
    sha256_prefixed(material.as_bytes())
}

fn receipt_lines(state_dir: &Path) -> Result<Vec<Value>, RunError> {
    let path = state_dir.join("receipts.jsonl");
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(&path)?;
    let mut lines = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(trimmed).map_err(|error| RunError::State(error.to_string()))?;
        lines.push(value);
    }
    Ok(lines)
}

fn append_receipt(state_dir: &Path, receipt_sha256: &str, receipt: &Value) -> Result<(), RunError> {
    use std::io::Write;
    std::fs::create_dir_all(state_dir)?;
    let seq = receipt_lines(state_dir)?.len() as u64;
    let path = state_dir.join("receipts.jsonl");
    let line = json!({"seq": seq, "receipt_sha256": receipt_sha256, "receipt": receipt});
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
    writeln!(file, "{}", serde_json::to_string(&line).map_err(|error| RunError::State(error.to_string()))?)?;
    Ok(())
}

fn safe_file_name(request_id: &str) -> String {
    let cleaned: String = request_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    if cleaned.is_empty() { "request".to_string() } else { cleaned }
}

/// Run one request end to end.
pub fn run_once(
    engine: &dyn InferenceEngine,
    handle: &ModelHandle,
    cfg: &RunConfig,
    req: &GenerateRequest,
) -> Result<RunOutcome, RunError> {
    let mut normalized = req.clone();
    if normalized.sampling.deterministic {
        normalized.sampling.temperature = 0.0;
        normalized.sampling.top_p = 1.0;
        normalized.sampling.top_k = 1;
    }
    let req = &normalized;
    let result = engine.generate(req, &mut NullSink)?;
    let calls = parse_tool_calls(&result.text);
    let executor: Box<dyn ToolExecutor> = match &cfg.workspace {
        Some(root) => Box::new(WorkspaceToolExecutor::new(root)),
        None => Box::new(StubExecutor),
    };
    let decisions = run_gated_tool_calls(&calls, executor.as_ref());
    let tool_calls: Vec<ReplayToolCall> = calls
        .iter()
        .cloned()
        .zip(decisions.iter().cloned())
        .map(|(call, decision)| ReplayToolCall { call, decision })
        .collect();
    let verdict = policy_verdict(&decisions).to_string();

    let previous = receipt_lines(&cfg.state_dir)?;
    let prev_receipt_sha256 = previous
        .last()
        .and_then(|line| line.get("receipt_sha256"))
        .and_then(Value::as_str)
        .map(str::to_string);

    let grammar_digest = grammar_digest(req.grammar.as_deref());
    let payload = json!({
        "schema": INFERENCE_RECEIPT_SCHEMA,
        "request_id": req.request_id,
        "model": {
            "id": handle.model_id,
            "digest": handle.digest,
            "quantization": handle.quantization,
            "tokenizer_digest": handle.tokenizer_digest,
        },
        "engine": {
            "name": "dirgha-run",
            "version": env!("CARGO_PKG_VERSION"),
            "backend": result.backend,
            "kernel_versions": {"engine": result.engine_version},
        },
        "hardware": {
            "arch": std::env::consts::ARCH,
            "os": std::env::consts::OS,
            "device": result.device,
            "fingerprint": hardware_fingerprint(&result.device),
        },
        "sampling": {
            "temperature": req.sampling.temperature,
            "top_p": req.sampling.top_p,
            "top_k": req.sampling.top_k,
            "seed": req.sampling.seed,
            "max_tokens": req.sampling.max_tokens,
            "deterministic": req.sampling.deterministic,
        },
        "input_digest": result.prompt_digest,
        "output_digest": result.output_digest,
        "prompt_tokens": result.prompt_tokens,
        "output_tokens": result.completion_tokens,
        "finish_reason": result.finish_reason,
        "structured_output": {
            "grammar": if req.grammar.is_some() { "gbnf" } else { "none" },
            "grammar_digest": grammar_digest,
            "valid": result.grammar_valid,
        },
        "policy": {
            "profile": cfg.policy_profile,
            "verdict": verdict,
            "tool_calls": decisions,
        },
        "timings": {
            "ttft_ms": result.ttft_ms,
            "total_ms": result.total_ms,
        },
        "determinism_hash": result.determinism_hash,
        "prev_receipt_sha256": prev_receipt_sha256,
    });

    let issued_at = now_rfc3339();
    let nonce = random_nonce()?;
    let receipt = sign_inference_receipt(&payload, &cfg.key, &issued_at, &nonce)?;
    let receipt_sha256 = receipt_digest(&receipt)?;
    append_receipt(&cfg.state_dir, &receipt_sha256, &receipt)?;

    let receipt_path = cfg.state_dir.join("receipts").join(format!("{}.json", safe_file_name(&req.request_id)));
    if let Some(parent) = receipt_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&receipt_path, serde_json::to_vec_pretty(&receipt).map_err(|error| RunError::State(error.to_string()))?)?;

    let mut record = ReplayRecord {
        schema: String::new(),
        seq: 0,
        request_id: req.request_id.clone(),
        request: req.clone(),
        model: ReplayModel {
            id: handle.model_id.clone(),
            digest: handle.digest.clone(),
            quantization: handle.quantization.clone(),
            tokenizer_digest: handle.tokenizer_digest.clone(),
        },
        engine: ReplayEngine {
            name: "dirgha-run".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            backend: result.backend.clone(),
            device: result.device.clone(),
        },
        prompt_digest: result.prompt_digest.clone(),
        output_text: result.text.clone(),
        output_digest: result.output_digest.clone(),
        token_ids: result.token_ids.clone(),
        determinism_hash: result.determinism_hash.clone(),
        tool_calls: tool_calls.clone(),
        receipt_sha256: receipt_sha256.clone(),
        receipt: receipt.clone(),
        prev_record_hash: None,
        record_hash: String::new(),
    };
    ReplayLog::new(cfg.state_dir.join("replay.jsonl"))
        .append(&mut record)
        .map_err(RunError::State)?;

    Ok(RunOutcome {
        record,
        receipt,
        receipt_sha256,
        result,
        tool_calls,
        policy_verdict: verdict,
        receipt_path,
    })
}
