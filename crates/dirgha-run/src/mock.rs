//! Deterministic scripted engine.
//!
//! Used by CI, unit tests and the replay tests so the whole pipeline (tool-call
//! parsing, Lokahi gate, signed receipt, replay log) runs without a model or a
//! GPU. It is a real [`InferenceEngine`] implementation: byte-level tokenizer,
//! scripted responses, deterministic timings (zero) and the same determinism
//! hash as the llama.cpp engine.

use crate::engine::{
    determinism_hash, grammar_digest, output_digest, prompt_digest, sha256_prefixed, Device,
    EngineCapabilities, EngineError, EngineHealth, EngineMetrics, FinishReason, GenerateRequest,
    GenerateResult, InferenceEngine, LoadOptions, ModelHandle, ModelSpec, TokenSink,
};
use std::sync::Mutex;

const EOG: u32 = 256;

pub struct ScriptedEngine {
    handle: Mutex<Option<ModelHandle>>,
    script: Vec<String>,
    cursor: Mutex<usize>,
    metrics: Mutex<EngineMetrics>,
}

impl ScriptedEngine {
    pub fn new(script: Vec<String>) -> Self {
        Self {
            handle: Mutex::new(None),
            script,
            cursor: Mutex::new(0),
            metrics: Mutex::new(EngineMetrics::default()),
        }
    }

    fn handle(&self) -> Result<ModelHandle, EngineError> {
        self.handle.lock().map_err(|_| EngineError::NotLoaded)?.clone().ok_or(EngineError::NotLoaded)
    }
}

impl Default for ScriptedEngine {
    fn default() -> Self {
        Self::new(Vec::new())
    }
}

impl InferenceEngine for ScriptedEngine {
    fn capabilities(&self) -> EngineCapabilities {
        EngineCapabilities {
            name: "scripted".to_string(),
            tools: true,
            structured_output: true,
            vision: false,
            embeddings: false,
            determinism: true,
            batch_invariance: true,
            backends: vec!["scripted".to_string()],
        }
    }

    fn load(&mut self, model: &ModelSpec, opts: &LoadOptions) -> Result<ModelHandle, EngineError> {
        if !opts.script.is_empty() {
            self.script = opts.script.clone();
            if let Ok(mut cursor) = self.cursor.lock() {
                *cursor = 0;
            }
        }
        let digest = model
            .digest
            .clone()
            .unwrap_or_else(|| sha256_prefixed(format!("scripted:{}", model.id).as_bytes()));
        let tokenizer_digest = sha256_prefixed(b"scripted-tokenizer/v1");
        let handle = ModelHandle {
            model_id: model.id.clone(),
            digest,
            quantization: model.quantization.clone().unwrap_or_else(|| "scripted".to_string()),
            tokenizer_digest,
            n_ctx: opts.n_ctx,
            n_params: 0,
            backend: "scripted".to_string(),
            device: "cpu".to_string(),
            desc: format!("scripted deterministic engine ({})", model.id),
            chat_template: "{{role}}: {{content}}\n".to_string(),
        };
        *self.handle.lock().map_err(|_| EngineError::Load("lock poisoned".into()))? = Some(handle.clone());
        Ok(handle)
    }

    fn tokenize(&self, text: &str) -> Result<Vec<u32>, EngineError> {
        Ok(text.bytes().map(u32::from).collect())
    }

    fn detokenize(&self, ids: &[u32]) -> Result<String, EngineError> {
        let bytes: Vec<u8> = ids
            .iter()
            .filter(|id| **id != EOG && **id <= 255)
            .map(|id| *id as u8)
            .collect();
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    fn generate(&self, req: &GenerateRequest, sink: &mut dyn TokenSink) -> Result<GenerateResult, EngineError> {
        let handle = self.handle()?;
        let index = {
            let mut cursor = self.cursor.lock().map_err(|_| EngineError::Generate("lock poisoned".into()))?;
            let index = *cursor;
            *cursor += 1;
            index
        };
        let response = self.script.get(index).cloned().ok_or(EngineError::ScriptExhausted)?;
        let prompt_text = req.plain_prompt();
        let prompt_tokens = prompt_text.bytes().count() as u32;
        let mut token_ids: Vec<u32> = Vec::new();
        for byte in response.bytes() {
            let id = u32::from(byte);
            token_ids.push(id);
            sink.on_token(id, &(byte as char).to_string());
        }
        let max_tokens = req.sampling.max_tokens as usize;
        let finish_reason = if token_ids.len() > max_tokens {
            token_ids.truncate(max_tokens);
            FinishReason::Length
        } else {
            FinishReason::Stop
        };
        let text = self.detokenize(&token_ids)?;
        let completion_tokens = token_ids.len() as u32;
        let output_digest = output_digest(&text);
        let prompt_digest = prompt_digest(&prompt_text);
        let grammar_digest = grammar_digest(req.grammar.as_deref());
        let determinism_hash = determinism_hash(
            &handle.digest,
            &handle.tokenizer_digest,
            &prompt_digest,
            &req.sampling,
            grammar_digest.as_deref(),
            &token_ids,
        );
        let grammar_valid = req
            .grammar
            .as_ref()
            .map(|_| serde_json::from_str::<serde_json::Value>(&text).is_ok());
        if let Ok(mut metrics) = self.metrics.lock() {
            metrics.requests += 1;
            metrics.prompt_tokens += u64::from(prompt_tokens);
            metrics.completion_tokens += token_ids.len() as u64;
        }
        Ok(GenerateResult {
            text,
            token_ids,
            prompt_tokens,
            completion_tokens,
            finish_reason,
            ttft_ms: 0.0,
            total_ms: 0.0,
            prompt_digest,
            output_digest,
            determinism_hash,
            seed: req.sampling.seed,
            backend: "scripted".to_string(),
            device: "cpu".to_string(),
            engine_version: env!("CARGO_PKG_VERSION").to_string(),
            model_digest: handle.digest.clone(),
            tokenizer_digest: handle.tokenizer_digest.clone(),
            grammar_valid,
        })
    }

    fn health(&self) -> EngineHealth {
        let loaded = self.handle.lock().map(|guard| guard.is_some()).unwrap_or(false);
        EngineHealth {
            ok: loaded,
            backend: "scripted".to_string(),
            model_loaded: loaded,
            detail: "scripted deterministic engine".to_string(),
        }
    }

    fn metrics(&self) -> EngineMetrics {
        self.metrics.lock().map(|guard| guard.clone()).unwrap_or_default()
    }
}

/// Helper used by tests and the CLI: a scripted engine preloaded with a model.
pub fn scripted_engine(model_id: &str, script: Vec<String>) -> Result<(ScriptedEngine, ModelHandle), EngineError> {
    let mut engine = ScriptedEngine::new(script.clone());
    let mut opts = LoadOptions { device: Device::Cpu, ..LoadOptions::default() };
    opts.script = script;
    let handle = engine.load(&ModelSpec::new(model_id, format!("scripted://{model_id}")), &opts)?;
    Ok((engine, handle))
}
