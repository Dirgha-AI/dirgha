//! Embedded llama.cpp/ggml engine behind the `llama` feature.
//!
//! The Rust side calls a narrow C shim (`csrc/llama_shim.c`) compiled against
//! the pinned llama.cpp headers; no llama.cpp struct crosses the FFI boundary.
//! Without the feature the engine is a stub that fails closed, so the crate
//! builds and tests on every CI runner.

#[allow(unused_imports)]
use crate::engine::{
    determinism_hash, grammar_digest, output_digest, prompt_digest, sha256_file, sha256_prefixed,
    ChatMessage, Device, EngineCapabilities, EngineError, EngineHealth, EngineMetrics,
    FinishReason, GenerateRequest, GenerateResult, InferenceEngine, LoadOptions, ModelHandle,
    ModelSpec, TokenSink,
};

#[cfg(feature = "llama")]
mod imp {
    use super::*;
    use std::ffi::{c_char, c_int, CStr, CString};
    use std::sync::{Mutex, Once};

    /// The llama.cpp release the shim and the engine are written against.
    pub const PINNED_LLAMA_CPP_VERSION: &str = "1.2.0";

    #[repr(C)]
    struct DrLlama {
        _private: [u8; 0],
    }

    unsafe extern "C" {
        fn dr_llama_set_quiet(quiet: c_int);
        fn dr_llama_backend_init();
        fn dr_llama_version() -> *const c_char;
        fn dr_llama_supports_gpu_offload() -> c_int;
        fn dr_llama_load(
            path: *const c_char,
            n_gpu_layers: c_int,
            n_ctx: u32,
            n_threads: c_int,
            err: *mut c_char,
            err_len: usize,
        ) -> *mut DrLlama;
        fn dr_llama_free(h: *mut DrLlama);
        fn dr_llama_n_ctx(h: *const DrLlama) -> c_int;
        fn dr_llama_n_batch(h: *const DrLlama) -> c_int;
        fn dr_llama_model_info(
            h: *const DrLlama,
            desc: *mut c_char,
            desc_len: usize,
            n_params: *mut u64,
            model_size: *mut u64,
            n_ctx_train: *mut c_int,
            n_embd: *mut c_int,
            n_layer: *mut c_int,
            n_head: *mut c_int,
            n_vocab: *mut c_int,
        ) -> c_int;
        fn dr_llama_chat_template(h: *const DrLlama, buf: *mut c_char, buf_len: c_int) -> c_int;
        fn dr_llama_chat_apply(
            h: *const DrLlama,
            roles: *const *const c_char,
            contents: *const *const c_char,
            n_msgs: c_int,
            add_ass: c_int,
            buf: *mut c_char,
            buf_len: c_int,
        ) -> c_int;
        fn dr_llama_tokenize(
            h: *const DrLlama,
            text: *const c_char,
            text_len: c_int,
            add_special: c_int,
            parse_special: c_int,
            out: *mut c_int,
            max_out: c_int,
        ) -> c_int;
        fn dr_llama_detokenize(
            h: *const DrLlama,
            tokens: *const c_int,
            n_tokens: c_int,
            out: *mut c_char,
            max_out: c_int,
        ) -> c_int;
        fn dr_llama_token_to_piece(h: *const DrLlama, token: c_int, out: *mut c_char, max_out: c_int) -> c_int;
        fn dr_llama_generate(
            h: *mut DrLlama,
            prompt: *const c_char,
            prompt_len: c_int,
            max_tokens: c_int,
            temperature: f32,
            top_p: f32,
            top_k: c_int,
            seed: u32,
            grammar: *const c_char,
            grammar_root: *const c_char,
            out_tokens: *mut c_int,
            max_out_tokens: c_int,
            out_n: *mut c_int,
            out_finish_reason: *mut c_int,
            out_ttft_ms: *mut f64,
            out_total_ms: *mut f64,
            err: *mut c_char,
            err_len: usize,
        ) -> c_int;
    }

    struct Loaded {
        ptr: *mut DrLlama,
        handle: ModelHandle,
        n_batch: i32,
    }

    // The llama handle is only touched while holding the engine mutex.
    unsafe impl Send for Loaded {}

    pub struct LlamaCppEngine {
        loaded: Mutex<Option<Loaded>>,
        metrics: Mutex<EngineMetrics>,
    }

    fn backend_init() {
        static INIT: Once = Once::new();
        INIT.call_once(|| unsafe {
            if std::env::var_os("DIRGHA_RUN_LLAMA_LOG").is_none() {
                dr_llama_set_quiet(1);
            }
            dr_llama_backend_init();
        });
    }

    fn version() -> String {
        unsafe {
            let ptr = dr_llama_version();
            if ptr.is_null() {
                "unknown".to_string()
            } else {
                CStr::from_ptr(ptr).to_string_lossy().into_owned()
            }
        }
    }

    fn guess_quantization(path: &str) -> String {
        let lower = path.to_ascii_lowercase();
        for quant in ["q8_0", "q6_k", "q5_k_m", "q5_k_s", "q4_k_m", "q4_k_s", "q4_0", "q3_k_m", "q2_k", "bf16", "f16"] {
            if lower.contains(quant) {
                return quant.to_string();
            }
        }
        "unknown".to_string()
    }

    fn err_string(buf: &[c_char]) -> String {
        let bytes: Vec<u8> = buf.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    impl LlamaCppEngine {
        pub fn new() -> Self {
            backend_init();
            Self { loaded: Mutex::new(None), metrics: Mutex::new(EngineMetrics::default()) }
        }

        fn with_loaded<T>(&self, f: impl FnOnce(&Loaded) -> Result<T, EngineError>) -> Result<T, EngineError> {
            let guard = self.loaded.lock().map_err(|_| EngineError::NotLoaded)?;
            let loaded = guard.as_ref().ok_or(EngineError::NotLoaded)?;
            f(loaded)
        }

        fn apply_chat_template(&self, loaded: &Loaded, messages: &[ChatMessage]) -> Result<String, EngineError> {
            if messages.is_empty() {
                return Ok(String::new());
            }
            let roles: Vec<CString> = messages
                .iter()
                .map(|m| CString::new(m.role.as_str()).map_err(|_| EngineError::Generate("role contains NUL".into())))
                .collect::<Result<_, _>>()?;
            let contents: Vec<CString> = messages
                .iter()
                .map(|m| CString::new(m.content.as_str()).map_err(|_| EngineError::Generate("content contains NUL".into())))
                .collect::<Result<_, _>>()?;
            let role_ptrs: Vec<*const c_char> = roles.iter().map(|r| r.as_ptr()).collect();
            let content_ptrs: Vec<*const c_char> = contents.iter().map(|c| c.as_ptr()).collect();
            let mut capacity: usize = 4096;
            for _ in 0..8 {
                let mut buf = vec![0u8; capacity];
                let n = unsafe {
                    dr_llama_chat_apply(
                        loaded.ptr,
                        role_ptrs.as_ptr(),
                        content_ptrs.as_ptr(),
                        messages.len() as c_int,
                        1,
                        buf.as_mut_ptr() as *mut c_char,
                        capacity as c_int,
                    )
                };
                if n < 0 {
                    // llama.cpp v1.2.0 returns the total length (positive) even
                    // when the buffer is too small; newer versions return the
                    // negated needed size. Grow for the latter, fail on -1.
                    let needed = (-n) as usize;
                    if needed <= capacity {
                        return Err(EngineError::Generate("chat template apply failed".into()));
                    }
                    capacity = needed + 1;
                    continue;
                }
                if (n as usize) < capacity {
                    buf.truncate(n as usize);
                    return Ok(String::from_utf8_lossy(&buf).into_owned());
                }
                capacity = n as usize + 1;
            }
            Err(EngineError::Generate("chat template apply did not fit in a bounded buffer".into()))
        }

        fn prompt_text(&self, loaded: &Loaded, req: &GenerateRequest) -> Result<String, EngineError> {
            if let Some(prompt) = &req.prompt {
                return Ok(prompt.clone());
            }
            if loaded.handle.chat_template.is_empty() {
                return Ok(req.plain_prompt());
            }
            self.apply_chat_template(loaded, &req.messages)
        }

        fn tokenize_loaded(&self, loaded: &Loaded, text: &str) -> Result<Vec<u32>, EngineError> {
            let c_text = CString::new(text).map_err(|_| EngineError::Tokenize("text contains NUL".into()))?;
            let needed = unsafe {
                dr_llama_tokenize(loaded.ptr, c_text.as_ptr(), text.len() as c_int, 1, 1, std::ptr::null_mut(), 0)
            };
            let capacity = if needed < 0 { -needed } else { needed.max(1) } + 8;
            let mut out = vec![0i32; capacity as usize];
            let n = unsafe {
                dr_llama_tokenize(
                    loaded.ptr,
                    c_text.as_ptr(),
                    text.len() as c_int,
                    1,
                    1,
                    out.as_mut_ptr(),
                    capacity,
                )
            };
            if n < 0 {
                return Err(EngineError::Tokenize(format!("tokenize failed ({n})")));
            }
            out.truncate(n as usize);
            Ok(out.into_iter().map(|id| id as u32).collect())
        }

        fn detokenize_loaded(&self, loaded: &Loaded, ids: &[u32]) -> Result<String, EngineError> {
            let tokens: Vec<i32> = ids.iter().map(|id| *id as i32).collect();
            let mut capacity: usize = 256;
            loop {
                let mut buf = vec![0u8; capacity];
                let n = unsafe {
                    dr_llama_detokenize(
                        loaded.ptr,
                        tokens.as_ptr(),
                        tokens.len() as c_int,
                        buf.as_mut_ptr() as *mut c_char,
                        capacity as c_int,
                    )
                };
                if n < 0 {
                    let needed = -n;
                    if needed as usize <= capacity && capacity > 1 << 20 {
                        return Err(EngineError::Tokenize(format!("detokenize failed ({n})")));
                    }
                    capacity = (needed as usize).max(capacity * 2) + 16;
                    continue;
                }
                buf.truncate(n as usize);
                return Ok(String::from_utf8_lossy(&buf).into_owned());
            }
        }

        fn token_piece(&self, loaded: &Loaded, token: u32) -> String {
            let mut buf = [0u8; 128];
            let n = unsafe {
                dr_llama_token_to_piece(loaded.ptr, token as c_int, buf.as_mut_ptr() as *mut c_char, buf.len() as c_int)
            };
            if n <= 0 {
                return String::new();
            }
            String::from_utf8_lossy(&buf[..n as usize]).into_owned()
        }
    }

    impl Default for LlamaCppEngine {
        fn default() -> Self {
            Self::new()
        }
    }

    impl InferenceEngine for LlamaCppEngine {
        fn capabilities(&self) -> EngineCapabilities {
            EngineCapabilities {
                name: "llama.cpp".to_string(),
                tools: true,
                structured_output: true,
                vision: false,
                embeddings: false,
                determinism: true,
                batch_invariance: false,
                backends: vec!["cpu".to_string(), "cuda".to_string()],
            }
        }

        fn load(&mut self, model: &ModelSpec, opts: &LoadOptions) -> Result<ModelHandle, EngineError> {
            backend_init();
            let path_str = model.path.to_string_lossy().into_owned();
            if !model.path.exists() {
                return Err(EngineError::Load(format!("model file not found: {path_str}")));
            }
            let digest = sha256_file(&model.path)?;
            if let Some(expected) = &model.digest {
                let expected = if expected.starts_with("sha256:") { expected.clone() } else { format!("sha256:{expected}") };
                if &expected != &digest {
                    return Err(EngineError::Load(format!("model digest mismatch: expected {expected}, got {digest}")));
                }
            }
            let n_gpu_layers = match opts.device {
                Device::Cpu => 0,
                Device::Cuda => {
                    if opts.n_gpu_layers == 0 {
                        99
                    } else {
                        opts.n_gpu_layers
                    }
                }
                Device::Auto => opts.n_gpu_layers,
            };
            let c_path = CString::new(path_str.as_str()).map_err(|_| EngineError::Load("path contains NUL".into()))?;
            let mut err = [0 as c_char; 512];
            let ptr = unsafe {
                dr_llama_load(
                    c_path.as_ptr(),
                    n_gpu_layers as c_int,
                    opts.n_ctx,
                    opts.n_threads as c_int,
                    err.as_mut_ptr(),
                    err.len(),
                )
            };
            if ptr.is_null() {
                return Err(EngineError::Load(err_string(&err)));
            }
            let mut desc = [0 as c_char; 256];
            let mut n_params = 0u64;
            let mut model_size = 0u64;
            let mut n_ctx_train = 0i32;
            let mut n_embd = 0i32;
            let mut n_layer = 0i32;
            let mut n_head = 0i32;
            let mut n_vocab = 0i32;
            unsafe {
                dr_llama_model_info(
                    ptr,
                    desc.as_mut_ptr(),
                    desc.len(),
                    &mut n_params,
                    &mut model_size,
                    &mut n_ctx_train,
                    &mut n_embd,
                    &mut n_layer,
                    &mut n_head,
                    &mut n_vocab,
                );
            }
            let mut tmpl_buf = vec![0u8; 16384];
            let mut tmpl_len = unsafe { dr_llama_chat_template(ptr, tmpl_buf.as_mut_ptr() as *mut c_char, tmpl_buf.len() as c_int) };
            if tmpl_len as usize >= tmpl_buf.len() {
                tmpl_buf = vec![0u8; tmpl_len as usize + 1];
                tmpl_len = unsafe { dr_llama_chat_template(ptr, tmpl_buf.as_mut_ptr() as *mut c_char, tmpl_buf.len() as c_int) };
            }
            let chat_template = if tmpl_len > 0 {
                tmpl_buf.truncate((tmpl_len as usize).min(tmpl_buf.len()));
                String::from_utf8_lossy(&tmpl_buf).into_owned()
            } else {
                String::new()
            };
            let n_ctx = unsafe { dr_llama_n_ctx(ptr) } as u32;
            let n_batch = unsafe { dr_llama_n_batch(ptr) };
            let gpu_offload = unsafe { dr_llama_supports_gpu_offload() } != 0;
            let device = if n_gpu_layers != 0 && gpu_offload { "cuda".to_string() } else { "cpu".to_string() };
            let llama_version = version();
            if !llama_version.starts_with(PINNED_LLAMA_CPP_VERSION) {
                unsafe { dr_llama_free(ptr) };
                return Err(EngineError::Load(format!(
                    "llama.cpp version mismatch: pinned {PINNED_LLAMA_CPP_VERSION}, linked {llama_version}"
                )));
            }
            let tokenizer_digest = sha256_prefixed(format!("llama.cpp-tokenizer/v1|{digest}|{chat_template}").as_bytes());
            let handle = ModelHandle {
                model_id: model.id.clone(),
                digest,
                quantization: model.quantization.clone().unwrap_or_else(|| guess_quantization(&path_str)),
                tokenizer_digest,
                n_ctx,
                n_params,
                backend: format!("llama.cpp {llama_version}"),
                device,
                desc: err_string(&desc),
                chat_template,
            };
            *self.loaded.lock().map_err(|_| EngineError::Load("lock poisoned".into()))? =
                Some(Loaded { ptr, handle: handle.clone(), n_batch });
            Ok(handle)
        }

        fn tokenize(&self, text: &str) -> Result<Vec<u32>, EngineError> {
            self.with_loaded(|loaded| self.tokenize_loaded(loaded, text))
        }

        fn detokenize(&self, ids: &[u32]) -> Result<String, EngineError> {
            self.with_loaded(|loaded| self.detokenize_loaded(loaded, ids))
        }

        fn generate(&self, req: &GenerateRequest, sink: &mut dyn TokenSink) -> Result<GenerateResult, EngineError> {
            let guard = self.loaded.lock().map_err(|_| EngineError::NotLoaded)?;
            let loaded = guard.as_ref().ok_or(EngineError::NotLoaded)?;
            let prompt_text = self.prompt_text(loaded, req)?;
            let c_prompt = CString::new(prompt_text.as_str()).map_err(|_| EngineError::Generate("prompt contains NUL".into()))?;
            let c_grammar = match &req.grammar {
                Some(grammar) => Some(CString::new(grammar.as_str()).map_err(|_| EngineError::Generate("grammar contains NUL".into()))?),
                None => None,
            };
            let c_root = match &req.grammar_root {
                Some(root) => Some(CString::new(root.as_str()).map_err(|_| EngineError::Generate("grammar root contains NUL".into()))?),
                None => None,
            };
            let max_tokens = req.sampling.max_tokens.max(1) as i32;
            let mut out_tokens = vec![0i32; max_tokens as usize];
            let mut out_n = 0i32;
            let mut finish = 0i32;
            let mut ttft_ms = 0.0f64;
            let mut total_ms = 0.0f64;
            let mut err = [0 as c_char; 512];
            let rc = unsafe {
                dr_llama_generate(
                    loaded.ptr,
                    c_prompt.as_ptr(),
                    prompt_text.len() as c_int,
                    max_tokens,
                    req.sampling.temperature,
                    req.sampling.top_p,
                    req.sampling.top_k as c_int,
                    req.sampling.seed as u32,
                    c_grammar.as_ref().map_or(std::ptr::null(), |g| g.as_ptr()),
                    c_root.as_ref().map_or(std::ptr::null(), |r| r.as_ptr()),
                    out_tokens.as_mut_ptr(),
                    max_tokens,
                    &mut out_n,
                    &mut finish,
                    &mut ttft_ms,
                    &mut total_ms,
                    err.as_mut_ptr(),
                    err.len(),
                )
            };
            if rc != 0 {
                return Err(EngineError::Generate(err_string(&err)));
            }
            out_tokens.truncate(out_n.max(0) as usize);
            let token_ids: Vec<u32> = out_tokens.into_iter().map(|id| id as u32).collect();
            for id in &token_ids {
                let piece = self.token_piece(loaded, *id);
                sink.on_token(*id, &piece);
            }
            let text = self.detokenize_loaded(loaded, &token_ids)?;
            let prompt_tokens = self.tokenize_loaded(loaded, &prompt_text)?.len() as u32;
            let prompt_digest = prompt_digest(&prompt_text);
            let output_digest = output_digest(&text);
            let grammar_digest = grammar_digest(req.grammar.as_deref());
            let determinism_hash = determinism_hash(
                &loaded.handle.digest,
                &loaded.handle.tokenizer_digest,
                &prompt_digest,
                &req.sampling,
                grammar_digest.as_deref(),
                &token_ids,
            );
            let grammar_valid = req.grammar.as_ref().map(|_| serde_json::from_str::<serde_json::Value>(&text).is_ok());
            let finish_reason = if finish == 1 { FinishReason::Length } else { FinishReason::Stop };
            let completion_tokens = token_ids.len() as u32;
            if let Ok(mut metrics) = self.metrics.lock() {
                metrics.requests += 1;
                metrics.prompt_tokens += u64::from(prompt_tokens);
                metrics.completion_tokens += u64::from(completion_tokens);
                metrics.total_ms += total_ms;
            }
            let _ = loaded.n_batch;
            Ok(GenerateResult {
                text,
                token_ids,
                prompt_tokens,
                completion_tokens,
                finish_reason,
                ttft_ms,
                total_ms,
                prompt_digest,
                output_digest,
                determinism_hash,
                seed: req.sampling.seed,
                backend: loaded.handle.backend.clone(),
                device: loaded.handle.device.clone(),
                engine_version: version(),
                model_digest: loaded.handle.digest.clone(),
                tokenizer_digest: loaded.handle.tokenizer_digest.clone(),
                grammar_valid,
            })
        }

        fn health(&self) -> EngineHealth {
            let loaded = self.loaded.lock().map(|guard| guard.is_some()).unwrap_or(false);
            EngineHealth {
                ok: loaded,
                backend: format!("llama.cpp {}", version()),
                model_loaded: loaded,
                detail: if loaded { "embedded llama.cpp model loaded".to_string() } else { "no model loaded".to_string() },
            }
        }

        fn metrics(&self) -> EngineMetrics {
            self.metrics.lock().map(|guard| guard.clone()).unwrap_or_default()
        }
    }

    impl Drop for LlamaCppEngine {
        fn drop(&mut self) {
            if let Ok(mut guard) = self.loaded.lock() {
                if let Some(loaded) = guard.take() {
                    unsafe { dr_llama_free(loaded.ptr) };
                }
            }
        }
    }
}

#[cfg(not(feature = "llama"))]
mod imp {
    use super::*;

    pub struct LlamaCppEngine {
        metrics: std::sync::Mutex<EngineMetrics>,
    }

    impl LlamaCppEngine {
        pub fn new() -> Self {
            Self { metrics: std::sync::Mutex::new(EngineMetrics::default()) }
        }
    }

    impl Default for LlamaCppEngine {
        fn default() -> Self {
            Self::new()
        }
    }

    impl InferenceEngine for LlamaCppEngine {
        fn capabilities(&self) -> EngineCapabilities {
            EngineCapabilities {
                name: "llama.cpp".to_string(),
                tools: true,
                structured_output: true,
                vision: false,
                embeddings: false,
                determinism: true,
                batch_invariance: false,
                backends: Vec::new(),
            }
        }

        fn load(&mut self, _model: &ModelSpec, _opts: &LoadOptions) -> Result<ModelHandle, EngineError> {
            Err(EngineError::Unsupported(
                "dirgha-run was built without the `llama` feature; rebuild with --features llama and DIRGHA_LLAMA_CPP_DIR".to_string(),
            ))
        }

        fn tokenize(&self, _text: &str) -> Result<Vec<u32>, EngineError> {
            Err(EngineError::Unsupported("built without the `llama` feature".to_string()))
        }

        fn detokenize(&self, _ids: &[u32]) -> Result<String, EngineError> {
            Err(EngineError::Unsupported("built without the `llama` feature".to_string()))
        }

        fn generate(&self, _req: &GenerateRequest, _sink: &mut dyn TokenSink) -> Result<GenerateResult, EngineError> {
            Err(EngineError::Unsupported("built without the `llama` feature".to_string()))
        }

        fn health(&self) -> EngineHealth {
            EngineHealth {
                ok: false,
                backend: "llama.cpp (not built)".to_string(),
                model_loaded: false,
                detail: "built without the `llama` feature".to_string(),
            }
        }

        fn metrics(&self) -> EngineMetrics {
            self.metrics.lock().map(|guard| guard.clone()).unwrap_or_default()
        }
    }
}

pub use imp::LlamaCppEngine;
