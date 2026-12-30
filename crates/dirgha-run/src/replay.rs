//! Deterministic replay log.
//!
//! Every run appends one hash-chained JSONL record holding the request, the
//! exact output token ids, the determinism hash, the gated tool calls and the
//! signed receipt. `dirgha-run replay` verifies the chain and receipts, re-runs
//! the Lokahi gate over every recorded tool call, and (unless `--verify-only`)
//! re-runs the engine and requires the same token ids and determinism hash.

use crate::engine::{GenerateRequest, InferenceEngine, NullSink};
use crate::gate::{evaluate_tool_call, GateDecision};
use crate::receipt::{verify_inference_receipt, VerifiedInference};
use crate::toolcall::{ToolCall, ToolExecutor};
use dirgha_core::{canonical_sha256_hex, ReceiptKeyRecord};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub const REPLAY_SCHEMA: &str = "dirgha.run.replay/v1";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ReplayModel {
    pub id: String,
    pub digest: String,
    pub quantization: String,
    pub tokenizer_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ReplayEngine {
    pub name: String,
    pub version: String,
    pub backend: String,
    pub device: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ReplayToolCall {
    pub call: ToolCall,
    pub decision: GateDecision,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayRecord {
    pub schema: String,
    pub seq: u64,
    pub request_id: String,
    pub request: GenerateRequest,
    pub model: ReplayModel,
    pub engine: ReplayEngine,
    pub prompt_digest: String,
    pub output_text: String,
    pub output_digest: String,
    pub token_ids: Vec<u32>,
    pub determinism_hash: String,
    pub tool_calls: Vec<ReplayToolCall>,
    pub receipt_sha256: String,
    pub receipt: Value,
    pub prev_record_hash: Option<String>,
    pub record_hash: String,
}

pub fn compute_record_hash(record: &ReplayRecord) -> Result<String, String> {
    let mut value = serde_json::to_value(record).map_err(|error| error.to_string())?;
    if let Some(object) = value.as_object_mut() {
        object.remove("record_hash");
    }
    canonical_sha256_hex(&value).map_err(|error| error.to_string())
}

#[derive(Debug, Clone)]
pub struct ReplayLog {
    path: PathBuf,
}

impl ReplayLog {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn read(&self) -> Result<Vec<ReplayRecord>, String> {
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        let text = std::fs::read_to_string(&self.path).map_err(|error| error.to_string())?;
        let mut records = Vec::new();
        for (line_no, line) in text.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let record: ReplayRecord = serde_json::from_str(trimmed)
                .map_err(|error| format!("replay log line {}: {error}", line_no + 1))?;
            records.push(record);
        }
        Ok(records)
    }

    /// Append one record, filling `seq`, `prev_record_hash` and `record_hash`.
    pub fn append(&self, record: &mut ReplayRecord) -> Result<(), String> {
        let existing = self.read()?;
        record.schema = REPLAY_SCHEMA.to_string();
        record.seq = existing.len() as u64;
        record.prev_record_hash = existing.last().map(|last| last.record_hash.clone());
        record.record_hash = compute_record_hash(record)?;
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
        }
        let line = serde_json::to_string(record).map_err(|error| error.to_string())?;
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .map_err(|error| error.to_string())?;
        writeln!(file, "{line}").map_err(|error| error.to_string())?;
        Ok(())
    }
}

pub fn verify_replay_chain(records: &[ReplayRecord]) -> Vec<String> {
    let mut mismatches = Vec::new();
    let mut previous: Option<&str> = None;
    for (index, record) in records.iter().enumerate() {
        if record.schema != REPLAY_SCHEMA {
            mismatches.push(format!("seq {index}: schema '{}' is not {REPLAY_SCHEMA}", record.schema));
        }
        if record.seq != index as u64 {
            mismatches.push(format!("seq {index}: record seq is {}", record.seq));
        }
        if record.prev_record_hash.as_deref() != previous {
            mismatches.push(format!("seq {index}: prev_record_hash does not link to the previous record"));
        }
        match compute_record_hash(record) {
            Ok(hash) if hash == record.record_hash => {}
            Ok(_) => mismatches.push(format!("seq {index}: record_hash does not recompute")),
            Err(error) => mismatches.push(format!("seq {index}: record_hash error: {error}")),
        }
        previous = Some(record.record_hash.as_str());
    }
    mismatches
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayReport {
    pub ok: bool,
    pub records: usize,
    pub receipts_verified: usize,
    pub gate_replayed: usize,
    pub engine_replayed: usize,
    pub mismatches: Vec<String>,
}

fn check_receipt_payload(
    record: &ReplayRecord,
    verified: &VerifiedInference,
    expected_prev_receipt: Option<&str>,
    mismatches: &mut Vec<String>,
) {
    let seq = record.seq;
    if verified.receipt_sha256 != record.receipt_sha256 {
        mismatches.push(format!("seq {seq}: receipt_sha256 does not match the receipt"));
    }
    let payload = &verified.payload;
    if payload.get("prev_receipt_sha256").and_then(Value::as_str) != expected_prev_receipt {
        mismatches.push(format!("seq {seq}: receipt prev_receipt_sha256 does not link to the previous receipt"));
    }
    if payload.get("output_digest").and_then(Value::as_str) != Some(record.output_digest.as_str()) {
        mismatches.push(format!("seq {seq}: receipt output_digest does not match the replay record"));
    }
    if payload.get("determinism_hash").and_then(Value::as_str) != Some(record.determinism_hash.as_str()) {
        mismatches.push(format!("seq {seq}: receipt determinism_hash does not match the replay record"));
    }
    if payload.get("request_id").and_then(Value::as_str) != Some(record.request_id.as_str()) {
        mismatches.push(format!("seq {seq}: receipt request_id does not match the replay record"));
    }
    if payload.get("model").and_then(|model| model.get("digest")).and_then(Value::as_str)
        != Some(record.model.digest.as_str())
    {
        mismatches.push(format!("seq {seq}: receipt model digest does not match the replay record"));
    }
    let decisions: Vec<GateDecision> = record.tool_calls.iter().map(|entry| entry.decision.clone()).collect();
    let expected = serde_json::to_value(&decisions).unwrap_or(Value::Null);
    if payload.get("policy").and_then(|policy| policy.get("tool_calls")) != Some(&expected) {
        mismatches.push(format!("seq {seq}: receipt policy tool_calls do not match the replay record"));
    }
}

fn gate_fields_match(recorded: &GateDecision, replayed: &GateDecision) -> bool {
    recorded.tool == replayed.tool
        && recorded.payload == replayed.payload
        && recorded.safety_class == replayed.safety_class
        && recorded.verdict == replayed.verdict
        && recorded.rule_id == replayed.rule_id
        && recorded.rule_checked == replayed.rule_checked
        && recorded.action_digest == replayed.action_digest
}

/// Verify the chain, receipts and gate decisions; optionally re-run the engine.
/// `compare_execution` also re-runs allowed tool calls through `executor` and
/// compares their execution results; without it only the gate decision is
/// compared and no tool side effect happens during replay.
pub fn replay_records(
    records: &[ReplayRecord],
    keys: &[ReceiptKeyRecord],
    engine: Option<&dyn InferenceEngine>,
    executor: &dyn ToolExecutor,
    verify_only: bool,
    compare_execution: bool,
) -> ReplayReport {
    let mut mismatches = verify_replay_chain(records);
    let mut receipts_verified = 0usize;
    let mut gate_replayed = 0usize;
    let mut engine_replayed = 0usize;
    let mut previous_receipt: Option<String> = None;

    for record in records {
        let seq = record.seq;
        match verify_inference_receipt(&record.receipt, keys) {
            Ok(verified) => {
                receipts_verified += 1;
                check_receipt_payload(record, &verified, previous_receipt.as_deref(), &mut mismatches);
            }
            Err(error) => mismatches.push(format!("seq {seq}: receipt verification failed: {}", error.reason())),
        }
        previous_receipt = Some(record.receipt_sha256.clone());

        for entry in &record.tool_calls {
            gate_replayed += 1;
            let mut replayed = evaluate_tool_call(&entry.call);
            if replayed.allowed() && compare_execution {
                let execution = executor.execute(&entry.call);
                replayed.executed = execution.executed;
                replayed.execution = Some(execution);
            } else if replayed.allowed() {
                replayed.executed = entry.decision.executed;
                replayed.execution = entry.decision.execution.clone();
            } else {
                replayed.executed = false;
                replayed.execution = Some(crate::toolcall::ToolExecution::blocked());
            }
            let matches = if compare_execution {
                replayed == entry.decision
            } else {
                gate_fields_match(&entry.decision, &replayed)
            };
            if !matches {
                mismatches.push(format!(
                    "seq {seq}: gate replay differs for tool '{}' (recorded {}, replayed {})",
                    entry.call.tool, entry.decision.verdict, replayed.verdict
                ));
            }
        }

        if !verify_only {
            let Some(engine) = engine else {
                mismatches.push(format!("seq {seq}: no engine supplied for engine replay"));
                continue;
            };
            match engine.generate(&record.request, &mut NullSink) {
                Ok(result) => {
                    engine_replayed += 1;
                    if result.token_ids != record.token_ids {
                        mismatches.push(format!("seq {seq}: token ids differ on replay"));
                    }
                    if result.determinism_hash != record.determinism_hash {
                        mismatches.push(format!("seq {seq}: determinism hash differs on replay"));
                    }
                    if result.output_digest != record.output_digest {
                        mismatches.push(format!("seq {seq}: output digest differs on replay"));
                    }
                    if result.model_digest != record.model.digest {
                        mismatches.push(format!("seq {seq}: model digest differs on replay"));
                    }
                }
                Err(error) => mismatches.push(format!("seq {seq}: engine replay failed: {error}")),
            }
        }
    }

    ReplayReport {
        ok: mismatches.is_empty(),
        records: records.len(),
        receipts_verified,
        gate_replayed,
        engine_replayed,
        mismatches,
    }
}
