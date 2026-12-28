//! Engine abstraction for Dirgha Run.
//!
//! One trait, [`InferenceEngine`], sits between the daemon/pipeline and the
//! engine cores. The spike ships two implementations: [`crate::llama::LlamaCppEngine`]
//! (embedded llama.cpp/ggml behind the `llama` feature) and
//! [`crate::mock::ScriptedEngine`] (deterministic, hermetic, used by CI and the
//! replay tests).

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum EngineError {
    #[error("model not loaded")]
    NotLoaded,
    #[error("model load failed: {0}")]
    Load(String),
    #[error("tokenize failed: {0}")]
    Tokenize(String),
    #[error("generation failed: {0}")]
    Generate(String),
    #[error("unsupported: {0}")]
    Unsupported(String),
    #[error("scripted engine has no response left")]
    ScriptExhausted,
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Device {
    Cpu,
    Cuda,
    #[default]
    Auto,
}

impl Device {
    pub fn parse(value: &str) -> Result<Self, EngineError> {
        match value.to_ascii_lowercase().as_str() {
            "cpu" => Ok(Device::Cpu),
            "cuda" | "gpu" => Ok(Device::Cuda),
            "auto" => Ok(Device::Auto),
            other => Err(EngineError::Unsupported(format!("unknown device '{other}'"))),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineCapabilities {
    pub name: String,
    pub tools: bool,
    pub structured_output: bool,
    pub vision: bool,
    pub embeddings: bool,
    pub determinism: bool,
    pub batch_invariance: bool,
    pub backends: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelSpec {
    pub id: String,
    pub path: PathBuf,
    #[serde(default)]
    pub quantization: Option<String>,
    #[serde(default)]
    pub digest: Option<String>,
}

impl ModelSpec {
    pub fn new(id: impl Into<String>, path: impl Into<PathBuf>) -> Self {
        Self { id: id.into(), path: path.into(), quantization: None, digest: None }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoadOptions {
    pub device: Device,
    pub n_gpu_layers: i32,
    pub n_ctx: u32,
    pub n_threads: i32,
    /// Responses for the scripted engine, in call order. Ignored by llama.cpp.
    #[serde(default)]
    pub script: Vec<String>,
}

impl Default for LoadOptions {
    fn default() -> Self {
        Self { device: Device::Auto, n_gpu_layers: 99, n_ctx: 2048, n_threads: 4, script: Vec::new() }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelHandle {
    pub model_id: String,
    /// `sha256:<hex>` of the weights file (or of the scripted model id).
    pub digest: String,
    pub quantization: String,
    /// `sha256:<hex>` binding the tokenizer and chat template.
    pub tokenizer_digest: String,
    pub n_ctx: u32,
    pub n_params: u64,
    pub backend: String,
    pub device: String,
    pub desc: String,
    pub chat_template: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SamplingParams {
    pub temperature: f32,
    pub top_p: f32,
    pub top_k: i32,
    pub seed: u64,
    pub max_tokens: u32,
    pub deterministic: bool,
}

impl Default for SamplingParams {
    fn default() -> Self {
        Self { temperature: 0.0, top_p: 1.0, top_k: 1, seed: 0, max_tokens: 128, deterministic: true }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

impl ChatMessage {
    pub fn new(role: impl Into<String>, content: impl Into<String>) -> Self {
        Self { role: role.into(), content: content.into() }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GenerateRequest {
    pub request_id: String,
    #[serde(default)]
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub prompt: Option<String>,
    pub sampling: SamplingParams,
    #[serde(default)]
    pub grammar: Option<String>,
    #[serde(default)]
    pub grammar_root: Option<String>,
    #[serde(default)]
    pub stop: Vec<String>,
}

impl GenerateRequest {
    pub fn from_prompt(request_id: impl Into<String>, prompt: impl Into<String>) -> Self {
        Self {
            request_id: request_id.into(),
            messages: Vec::new(),
            prompt: Some(prompt.into()),
            sampling: SamplingParams::default(),
            grammar: None,
            grammar_root: None,
            stop: Vec::new(),
        }
    }

    /// The prompt text as the engine sees it when no chat template applies.
    pub fn plain_prompt(&self) -> String {
        if let Some(prompt) = &self.prompt {
            return prompt.clone();
        }
        let mut out = String::new();
        for message in &self.messages {
            out.push_str(&message.role);
            out.push_str(": ");
            out.push_str(&message.content);
            out.push('\n');
        }
        out
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FinishReason {
    Stop,
    Length,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GenerateResult {
    pub text: String,
    pub token_ids: Vec<u32>,
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
    pub finish_reason: FinishReason,
    pub ttft_ms: f64,
    pub total_ms: f64,
    pub prompt_digest: String,
    pub output_digest: String,
    pub determinism_hash: String,
    pub seed: u64,
    pub backend: String,
    pub device: String,
    pub engine_version: String,
    pub model_digest: String,
    pub tokenizer_digest: String,
    pub grammar_valid: Option<bool>,
}

pub trait TokenSink {
    fn on_token(&mut self, token_id: u32, piece: &str);
}

pub struct NullSink;

impl TokenSink for NullSink {
    fn on_token(&mut self, _token_id: u32, _piece: &str) {}
}

#[derive(Debug, Default)]
pub struct CollectSink {
    pub pieces: Vec<String>,
}

impl TokenSink for CollectSink {
    fn on_token(&mut self, _token_id: u32, piece: &str) {
        self.pieces.push(piece.to_string());
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineHealth {
    pub ok: bool,
    pub backend: String,
    pub model_loaded: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct EngineMetrics {
    pub requests: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_ms: f64,
}

/// The engine abstraction from the Dirgha Inference feasibility plan (§4.3.1).
pub trait InferenceEngine: Send + Sync {
    fn capabilities(&self) -> EngineCapabilities;
    fn load(&mut self, model: &ModelSpec, opts: &LoadOptions) -> Result<ModelHandle, EngineError>;
    fn tokenize(&self, text: &str) -> Result<Vec<u32>, EngineError>;
    fn detokenize(&self, ids: &[u32]) -> Result<String, EngineError>;
    fn generate(&self, req: &GenerateRequest, sink: &mut dyn TokenSink) -> Result<GenerateResult, EngineError>;
    fn health(&self) -> EngineHealth;
    fn metrics(&self) -> EngineMetrics;
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn sha256_prefixed(bytes: &[u8]) -> String {
    format!("sha256:{}", sha256_hex(bytes))
}

pub fn sha256_file(path: &std::path::Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1 << 20];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("sha256:{}", hex::encode(hasher.finalize())))
}

/// Digest of the exact prompt text the engine consumed.
pub fn prompt_digest(prompt_text: &str) -> String {
    sha256_prefixed(prompt_text.as_bytes())
}

/// Digest of the generated text.
pub fn output_digest(text: &str) -> String {
    sha256_prefixed(text.as_bytes())
}

/// Determinism hash: binds model, tokenizer, prompt, sampling parameters,
/// grammar and the exact output token ids. Two runs that produce the same
/// token ids under the same inputs produce the same hash; a replay compares it.
pub fn determinism_hash(
    model_digest: &str,
    tokenizer_digest: &str,
    prompt_digest: &str,
    sampling: &SamplingParams,
    grammar_digest: Option<&str>,
    token_ids: &[u32],
) -> String {
    let value = serde_json::json!({
        "schema": "dirgha.run.determinism/v1",
        "model_digest": model_digest,
        "tokenizer_digest": tokenizer_digest,
        "prompt_digest": prompt_digest,
        "sampling": {
            "temperature": sampling.temperature,
            "top_p": sampling.top_p,
            "top_k": sampling.top_k,
            "seed": sampling.seed,
            "max_tokens": sampling.max_tokens,
            "deterministic": sampling.deterministic,
        },
        "grammar_digest": grammar_digest,
        "token_ids": token_ids,
    });
    match dirgha_core::canonical_sha256_hex(&value) {
        Ok(hex) => format!("sha256:{hex}"),
        Err(_) => sha256_prefixed(value.to_string().as_bytes()),
    }
}

pub fn grammar_digest(grammar: Option<&str>) -> Option<String> {
    grammar.map(|text| sha256_prefixed(text.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn determinism_hash_is_stable_and_sensitive() {
        let sampling = SamplingParams::default();
        let a = determinism_hash("sha256:m", "sha256:t", "sha256:p", &sampling, None, &[1, 2, 3]);
        let b = determinism_hash("sha256:m", "sha256:t", "sha256:p", &sampling, None, &[1, 2, 3]);
        let c = determinism_hash("sha256:m", "sha256:t", "sha256:p", &sampling, None, &[1, 2, 4]);
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert!(a.starts_with("sha256:"));
    }

    #[test]
    fn device_parses_aliases() {
        assert_eq!(Device::parse("cpu").unwrap(), Device::Cpu);
        assert_eq!(Device::parse("CUDA").unwrap(), Device::Cuda);
        assert_eq!(Device::parse("gpu").unwrap(), Device::Cuda);
        assert!(Device::parse("tpu").is_err());
    }
}
