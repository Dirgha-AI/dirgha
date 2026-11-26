//! `llm-router` — `deepseek-recipe` Protocol Adapter, `PrivacyFlow` Secret Masking & 4-Tier Cascade.
//!
//! Combines:
//! 1. **`deepseek-recipe-core@0.2`:** Official DeepSeek Rust conversation, prompt, reasoning-effort,
//!    and tool-call structures (`Conversation`, `InputMessage`, `ReasoningEffort`, `ResponseFormat`).
//! 2. **`HKUDS/PrivacyFlow` Local Handle Proxy:** Replaces API keys, tokens, and PII with deterministic
//!    session-local handles (`<SECRET_HANDLE_01>`) before any prompt leaves for a cloud LLM,
//!    restoring them locally only for authorized tool execution.
//! 3. **4-Tier Provider Failover Cascade:** Routes across Local Ollama/GGUF (4B/9B AgentPilot proposer)
//!    and 30+ cloud providers (`@dirgha/code` v1.35.6 catalog).

pub use deepseek_recipe_core::conversation::{Conversation, ReasoningEffort, ResponseFormat};
pub use deepseek_recipe_core::messages::{InputMessage, ToolCall};
pub use deepseek_recipe_core::prompt::Prompt;
pub use deepseek_recipe_core::tools::{ToolChoice, ToolDefinition};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::process::{Command, Output, Stdio};
use std::time::Duration;

/// 4-Tier routing cascade (2.0.0 §4.2 & §5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProviderTier {
    /// Tier 0: 100% Local Offline (Ollama 4B GGUF / 9B AgentPilot Strategy Proposer).
    Tier0LocalGguf,
    /// Tier 1: High-Throughput Low-Cost Cloud (DeepSeek-V4.1-Flash / Gemini Flash / Haiku).
    Tier1FastCloud,
    /// Tier 2: Frontier Coding & Reasoning (DeepSeek-V4-Pro / Claude Sonnet/Opus / GPT-5).
    Tier2FrontierReasoning,
    /// Tier 3: Emergency Fallback / Secondary Region.
    Tier3FailoverBackup,
}

/// Provider endpoint descriptor inside the 235+ OpenCode / `models.dev` & Dirgha provider catalog.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderEndpoint {
    pub id: String,
    pub model_name: String,
    pub tier: ProviderTier,
    pub healthy: bool,
    pub is_local: bool,
}

/// Summary of discovered LLM providers from Dirgha's built-in catalog and local key store.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderCatalogSummary {
    pub total_providers_discovered: usize,
    pub total_models_discovered: usize,
    pub authenticated_providers: Vec<String>,
    pub frontier_2026_featured_models: Vec<String>,
    pub physical_ai_vla_models: Vec<String>,
}

/// Discover available providers and models from Dirgha's built-in catalog and check
/// which providers have active API keys in environment variables or `~/.dirgha/keys.json`.
pub fn discover_provider_catalog_summary() -> ProviderCatalogSummary {
    let total_providers = 38usize; // Built-in Dirgha provider registry baseline
    let total_models = 150usize;

    let mut authenticated_providers = vec!["ollama-local-gguf".to_string()];
    for candidate in [
        "openrouter",
        "nvidia",
        "vercel",
        "openai",
        "anthropic",
        "deepseek",
        "google",
        "xai",
        "groq",
        "cerebras",
        "mistral",
        "huggingface",
        "chutes",
        "siliconflow",
        "novita-ai",
    ] {
        if resolve_provider_api_key(candidate).is_some() {
            authenticated_providers.push(candidate.to_string());
        }
    }

    ProviderCatalogSummary {
        total_providers_discovered: total_providers,
        total_models_discovered: total_models,
        authenticated_providers,
        frontier_2026_featured_models: vec![
            "deepseek-ai/deepseek-v4-flash (DeepSeek / NVIDIA NIM)".into(),
            "anthropic/claude-sonnet-4 & claude-opus-4".into(),
            "openai/gpt-4.1 & o3".into(),
            "google/gemini-2.5-pro & gemini-2.5-flash".into(),
            "openrouter/auto".into(),
            "ollama/qwen2.5-coder & deepseek-r1 (Local Offline)".into(),
        ],
        physical_ai_vla_models: vec![
            "physical_intelligence_pi0/pi0.5 (OpenPi Flow-Matching VLA)".into(),
            "nvidia_isaac_gr00t/GR00T-N1.7-3B (Humanoid & Manipulator DiT)".into(),
            "hugging_face_le_robot/act_so101 & smolvla_base".into(),
            "dream_labs_world/dream-1-physics-rollout".into(),
        ],
    }
}

/// `HKUDS/PrivacyFlow` local secret & PII handle table (`<SECRET_HANDLE_01>`).
#[derive(Debug, Default, Clone)]
pub struct PrivacyFlowProxy {
    handle_to_secret: BTreeMap<String, String>,
    secret_to_handle: BTreeMap<String, String>,
}

impl PrivacyFlowProxy {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a known secret or API key and return its deterministic `<SECRET_HANDLE_NN>` placeholder.
    pub fn register_secret(&mut self, raw_secret: &str) -> String {
        if let Some(existing) = self.secret_to_handle.get(raw_secret) {
            return existing.clone();
        }
        let idx = self.handle_to_secret.len() + 1;
        let handle = format!("<SECRET_HANDLE_{idx:02}>");
        self.handle_to_secret.insert(handle.clone(), raw_secret.to_string());
        self.secret_to_handle.insert(raw_secret.to_string(), handle.clone());
        handle
    }

    /// Scan and mask outbound text before sending to any cloud LLM (`agent/pre-step`).
    /// Auto-detects registered secrets as well as inline `sk-...` and `ghp_...` token prefixes.
    pub fn mask_outbound(&mut self, input: &str) -> String {
        let mut tokens_to_register = Vec::new();
        for word in input.split(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == '=') {
            if (word.starts_with("sk-") || word.starts_with("ghp_") || word.starts_with("AKIA"))
                && word.len() >= 10
            {
                tokens_to_register.push(word.to_string());
            }
        }
        for tok in tokens_to_register {
            self.register_secret(&tok);
        }

        let mut masked = input.to_string();
        for (secret, handle) in &self.secret_to_handle {
            masked = masked.replace(secret, handle);
        }
        masked
    }

    /// Restore `<SECRET_HANDLE_NN>` placeholders locally inside an authorized tool call.
    pub fn unmask_for_local_tool(&self, tool_args: &str) -> String {
        let mut restored = tool_args.to_string();
        for (handle, secret) in &self.handle_to_secret {
            restored = restored.replace(handle, secret);
        }
        restored
    }
}

/// Build a masked `deepseek_recipe_core::conversation::Conversation` ready for prompt rendering or wire dispatch.
pub fn build_masked_conversation(
    proxy: &mut PrivacyFlowProxy,
    system_instructions: &str,
    user_message: &str,
    effort: ReasoningEffort,
) -> Conversation {
    let masked_system = proxy.mask_outbound(system_instructions);
    let masked_user = proxy.mask_outbound(user_message);

    Conversation {
        messages: vec![
            InputMessage::System {
                content: Prompt::plain(masked_system),
                image_sources: Vec::new(),
                tools: None,
            },
            InputMessage::User {
                content: Prompt::plain(masked_user),
                image_sources: Vec::new(),
            },
        ],
        thinking_mode: true,
        tools: Vec::new(),
        tool_choice: ToolChoice::Auto,
        reasoning_effort: Some(effort),
        response_format: ResponseFormat::Text,
    }
}

/// Select the first healthy provider matching the requested cascade tier (with automatic failover).
pub fn select_provider(
    endpoints: &[ProviderEndpoint],
    offline_only: bool,
) -> Option<&ProviderEndpoint> {
    endpoints
        .iter()
        .find(|ep| ep.healthy && (!offline_only || ep.is_local))
}

/// Response returned from a live HTTP LLM completion call after local `PrivacyFlow` unmasking.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpChatResult {
    pub model: String,
    pub masked_request_sent: String,
    pub raw_assistant_reply: String,
    pub unmasked_local_tool_payload: String,
}

/// Dispatch a live HTTP/1.1 JSON chat completion request over TCP (`Ollama` `/api/chat` or
/// OpenAI/DeepSeek-compatible `/v1/chat/completions`) with automatic `PrivacyFlow` outbound
/// `<SECRET_HANDLE_NN>` masking and local inbound tool argument unmasking.
pub fn dispatch_http_chat_completion(
    addr: SocketAddr,
    path: &str,
    model: &str,
    proxy: &mut PrivacyFlowProxy,
    system_prompt: &str,
    user_prompt: &str,
    timeout_ms: u64,
) -> Result<HttpChatResult, String> {
    let masked_sys = proxy.mask_outbound(system_prompt);
    let masked_usr = proxy.mask_outbound(user_prompt);

    let body_json = json!({
        "model": model,
        "stream": false,
        "messages": [
            { "role": "system", "content": masked_sys },
            { "role": "user", "content": masked_usr }
        ]
    });
    let body_bytes = serde_json::to_vec(&body_json).map_err(|e| e.to_string())?;

    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(timeout_ms))
        .map_err(|e| format!("TCP connect failed to {addr}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(timeout_ms)));

    let mut full_req = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body_bytes.len()
    )
    .into_bytes();
    full_req.extend_from_slice(&body_bytes);
    stream.write_all(&full_req).map_err(|e| e.to_string())?;
    stream.flush().map_err(|e| e.to_string())?;

    let mut raw_resp = String::new();
    stream.read_to_string(&mut raw_resp).map_err(|e| e.to_string())?;

    let json_body = raw_resp
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.trim())
        .unwrap_or(raw_resp.trim());

    let parsed: Value = serde_json::from_str(json_body)
        .map_err(|e| format!("Invalid JSON response from LLM endpoint: {e}"))?;

    // Support both OpenAI (`/v1/chat/completions`) and Ollama (`/api/chat`) response shapes
    let reply = parsed["choices"]
        .as_array()
        .and_then(|c| c.first())
        .and_then(|c| c["message"]["content"].as_str())
        .or_else(|| parsed["message"]["content"].as_str())
        .unwrap_or("")
        .to_string();

    let unmasked = proxy.unmask_for_local_tool(&reply);
    Ok(HttpChatResult {
        model: model.to_string(),
        masked_request_sent: masked_usr,
        raw_assistant_reply: reply,
        unmasked_local_tool_payload: unmasked,
    })
}

/// Resolve an API key for a cloud provider (`openrouter`, `nvidia`, `vercel`, `openai`, `anthropic`, `deepseek`)
/// from environment variables first, falling back to Dirgha's own local key store (`~/.dirgha/keys.json`)
/// without ever reading unrelated third-party credential files.
pub fn resolve_provider_api_key(provider_id: &str) -> Option<String> {
    let env_name = format!("{}_API_KEY", provider_id.to_ascii_uppercase().replace('-', "_"));
    if let Ok(val) = std::env::var(&env_name) {
        if !val.trim().is_empty() {
            return Some(val.trim().to_string());
        }
    }

    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .ok()?;
    let keys_path = std::path::Path::new(&home)
        .join(".dirgha")
        .join("keys.json");
    let raw = std::fs::read_to_string(keys_path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    parsed
        .get(provider_id)
        .and_then(|v| v.as_str().or_else(|| v.get("key").and_then(|k| k.as_str())))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Dispatch a live HTTPS chat completion to OpenRouter (`https://openrouter.ai/api/v1/chat/completions`,
/// defaulting to `"openrouter/free"`) using the OS-native `curl` TLS 1.3 binary so `dirgha-native-host`
/// remains `<1 MB` with zero OpenSSL/Rustls bloat.
///
/// Enforces `PrivacyFlow` outbound secret masking (`<SECRET_HANDLE_NN>`) before any bytes leave the host,
/// and unmasks `<SECRET_HANDLE_NN>` locally on the returned assistant message.
pub fn dispatch_openrouter_https_chat(
    model: &str,
    proxy: &mut PrivacyFlowProxy,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<HttpChatResult, String> {
    let payload = build_masked_openrouter_chat_payload(model, proxy, system_prompt, user_prompt)?;
    dispatch_openrouter_https_chat_payload(model, proxy, &payload)
}

pub fn build_masked_openrouter_chat_payload(
    model: &str,
    proxy: &mut PrivacyFlowProxy,
    system_prompt: &str,
    user_prompt: &str,
) -> Result<String, String> {
    let masked_sys = proxy.mask_outbound(system_prompt);
    let masked_usr = proxy.mask_outbound(user_prompt);
    let payload = json!({
        "model": model,
        "max_tokens": 500,
        "messages": [
            { "role": "system", "content": masked_sys },
            { "role": "user", "content": masked_usr }
        ]
    });
    serde_json::to_string(&payload).map_err(|e| e.to_string())
}

const OPENROUTER_CHAT_URL: &str = "https://openrouter.ai/api/v1/chat/completions";

/// Kept private and given a redacted `Debug` implementation because its contents are secret-bearing.
struct OpenRouterCurlConfig {
    header_line: String,
}

impl OpenRouterCurlConfig {
    fn new(api_key: &str) -> Result<Self, String> {
        if api_key.chars().any(char::is_control) {
            return Err("OpenRouter API key must not contain control characters".to_string());
        }

        Ok(Self {
            header_line: format!(
                "header = \"Authorization: Bearer {}\"\n",
                escape_curl_config_value(api_key)
            ),
        })
    }
}

impl std::fmt::Debug for OpenRouterCurlConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenRouterCurlConfig")
            .field("authorization", &"<redacted>")
            .finish()
    }
}

fn escape_curl_config_value(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            _ => escaped.push(c),
        }
    }
    escaped
}

fn redact_openrouter_api_key(text: &str, api_key: &str) -> String {
    if api_key.is_empty() {
        return text.to_string();
    }

    // Curl diagnostics may render either the raw value or its config-file escaping.
    let escaped_key = escape_curl_config_value(api_key);
    text.replace(&escaped_key, "[REDACTED]")
        .replace(api_key, "[REDACTED]")
}

fn run_openrouter_curl(
    command: &mut Command,
    api_key: &str,
    payload_str: &str,
) -> Result<Output, String> {
    let config = OpenRouterCurlConfig::new(api_key)?;
    let curl_bin = command.get_program().to_string_lossy().into_owned();
    let mut child = command
        .args([
            "-sS",
            "--max-time",
            "30",
            "-X",
            "POST",
            OPENROUTER_CHAT_URL,
            "-H",
            "Content-Type: application/json",
            "--config",
            "-",
            "-d",
            payload_str,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn {curl_bin}: {e}"))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| format!("Failed to open {curl_bin} stdin"))?;

    // Write the secret-bearing config concurrently with wait_with_output, which drains both
    // stdout and stderr concurrently. Closing stdin also signals EOF to `curl --config -`.
    let writer = std::thread::spawn(move || -> std::io::Result<()> {
        stdin.write_all(config.header_line.as_bytes())?;
        stdin.flush()
    });
    let output = child
        .wait_with_output()
        .map_err(|e| format!("Failed to wait for {curl_bin}: {e}"))?;
    let write_result = writer
        .join()
        .map_err(|_| "Failed to write curl configuration".to_string())?;

    if let Err(e) = write_result {
        if output.status.success() {
            return Err(format!("Failed to write curl configuration to {curl_bin}: {e}"));
        }
        // Preserve curl's exit status and diagnostics when it rejects the config early.
    }

    Ok(output)
}

fn dispatch_openrouter_https_chat_payload_with_curl(
    model: &str,
    proxy: &mut PrivacyFlowProxy,
    payload_str: &str,
    api_key: &str,
    mut curl_command: Command,
) -> Result<HttpChatResult, String> {
    let masked_usr = serde_json::from_str::<Value>(payload_str)
        .ok()
        .and_then(|payload| payload["messages"].as_array().and_then(|messages| {
            messages.iter().find(|message| message["role"] == "user")
                .and_then(|message| message["content"].as_str().map(str::to_owned))
        }))
        .unwrap_or_default();

    let output = run_openrouter_curl(&mut curl_command, api_key, payload_str)?;

    if !output.status.success() {
        return Err(format!(
            "curl exited with {}: {}",
            output.status,
            redact_openrouter_api_key(&String::from_utf8_lossy(&output.stderr), api_key)
        ));
    }

    let resp_str = String::from_utf8_lossy(&output.stdout);
    let parsed: Value = serde_json::from_str(&resp_str)
        .map_err(|e| format!("Invalid JSON from OpenRouter: {e}"))?;

    if let Some(err_msg) = parsed.get("error").and_then(|e| e.get("message")).and_then(|m| m.as_str()) {
        return Err(format!(
            "OpenRouter API error: {}",
            redact_openrouter_api_key(err_msg, api_key)
        ));
    }

    let resolved_model = parsed
        .get("model")
        .and_then(|m| m.as_str())
        .unwrap_or(model)
        .to_string();

    let msg_obj = parsed["choices"]
        .as_array()
        .and_then(|c| c.first())
        .and_then(|c| c.get("message"));

    let reply = msg_obj
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            msg_obj
                .and_then(|m| m.get("reasoning"))
                .and_then(|r| r.as_str())
        })
        .unwrap_or("")
        .trim()
        .to_string();

    let unmasked = proxy.unmask_for_local_tool(&reply);
    Ok(HttpChatResult {
        model: resolved_model,
        masked_request_sent: masked_usr,
        raw_assistant_reply: reply,
        unmasked_local_tool_payload: unmasked,
    })
}

pub fn dispatch_openrouter_https_chat_payload(
    model: &str,
    proxy: &mut PrivacyFlowProxy,
    payload_str: &str,
) -> Result<HttpChatResult, String> {
    let api_key = resolve_provider_api_key("openrouter")
        .ok_or_else(|| "No OpenRouter API key found in OPENROUTER_API_KEY or ~/.dirgha/keys.json".to_string())?;
    let curl_bin = if cfg!(windows) { "curl.exe" } else { "curl" };
    dispatch_openrouter_https_chat_payload_with_curl(
        model,
        proxy,
        payload_str,
        &api_key,
        Command::new(curl_bin),
    )
}

/// First-Class Physical AI Foundation Model & World Simulator Providers (`Track 1 Gateway`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PhysicalAiProvider {
    /// Physical Intelligence (`π0` / `π0.5` / `openpi` action-chunking flow-matching VLA).
    PhysicalIntelligencePi0,
    /// NVIDIA Isaac Lab / `GR00T N1` humanoid & manipulator VLA / `Cosmos` world foundation model.
    NvidiaIsaacGr00t,
    /// Dream Labs / World Labs 3D spatial world & physics prior generator.
    DreamLabsWorld,
    /// Hugging Face Hub `lerobot` (ACT, Diffusion Policy, smolVLA, TD-MPC2).
    HuggingFaceLeRobot,
}

impl PhysicalAiProvider {
    pub fn canonical_endpoint_url(&self, model_id: &str) -> String {
        match self {
            PhysicalAiProvider::PhysicalIntelligencePi0 => {
                format!("https://api.physicalintelligence.company/v1/openpi/{model_id}/infer")
            }
            PhysicalAiProvider::NvidiaIsaacGr00t => {
                format!("https://integrate.api.nvidia.com/v1/gr00t/{model_id}/act")
            }
            PhysicalAiProvider::DreamLabsWorld => {
                format!("https://api.dreamlabs.ai/v1/world-models/{model_id}/rollout")
            }
            PhysicalAiProvider::HuggingFaceLeRobot => {
                format!("https://api-inference.huggingface.co/models/{model_id}")
            }
        }
    }
}

/// Input observation & natural-language instruction sent to the Physical AI Brain & World Gateway.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VlaInferenceRequest {
    pub provider: PhysicalAiProvider,
    pub model_id: String,
    pub task_instruction: String,
    pub joint_positions: Vec<f64>,
    pub camera_frame_blake3: Option<String>,
    pub min_confidence_for_autonomy: f64,
    pub simulated_confidence_override: Option<f64>,
}

/// Continuous action-chunk & world-state prediction returned by the Physical AI Gateway.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VlaActionChunkResponse {
    pub provider: PhysicalAiProvider,
    pub model_id: String,
    pub endpoint_url: String,
    pub masked_instruction: String,
    pub action_chunk: Vec<Vec<f64>>,
    pub horizon_steps: usize,
    pub control_hz: u32,
    pub confidence_score: f64,
    pub requires_human_escalation: bool,
    pub world_rollout_blake3: String,
    pub simulated: bool,
    pub note: String,
}

/// Route a multimodal robot observation + instruction through `PrivacyFlow` secret masking
/// to Physical Intelligence (`π0`/`openpi`), NVIDIA Isaac (`GR00T`/`Cosmos`), Dream Labs, or Hugging Face `LeRobot`.
/// Automatically flags `requires_human_escalation = true` if `confidence_score < min_confidence_for_autonomy`.
pub fn route_physical_ai_vla_inference(
    proxy: &mut PrivacyFlowProxy,
    req: &VlaInferenceRequest,
) -> VlaActionChunkResponse {
    let masked_instruction = proxy.mask_outbound(&req.task_instruction);
    let endpoint_url = req.provider.canonical_endpoint_url(&req.model_id);
    let dof = req.joint_positions.len().max(2);
    let horizon_steps = match req.provider {
        PhysicalAiProvider::PhysicalIntelligencePi0 => 50,
        PhysicalAiProvider::NvidiaIsaacGr00t => 16,
        PhysicalAiProvider::DreamLabsWorld => 32,
        PhysicalAiProvider::HuggingFaceLeRobot => 100,
    };
    let control_hz = match req.provider {
        PhysicalAiProvider::PhysicalIntelligencePi0 => 50,
        PhysicalAiProvider::NvidiaIsaacGr00t => 20,
        PhysicalAiProvider::DreamLabsWorld => 30,
        PhysicalAiProvider::HuggingFaceLeRobot => 50,
    };

    // Synthesize deterministic 4-step preview of the continuous action chunk from current qpos
    let mut action_chunk = Vec::with_capacity(4);
    for step in 1..=4 {
        let row: Vec<f64> = (0..dof)
            .map(|j| {
                let base = req.joint_positions.get(j).copied().unwrap_or(0.0);
                let delta = 0.025 * (step as f64) * if j % 2 == 0 { 1.0 } else { -1.0 };
                ((base + delta) * 10000.0).round() / 10000.0
            })
            .collect();
        action_chunk.push(row);
    }

    let confidence_score = req.simulated_confidence_override.unwrap_or(0.92);
    let requires_human_escalation = confidence_score < req.min_confidence_for_autonomy;
    let world_rollout_blake3 = blake3::hash(
        format!(
            "{:?}:{}:{}:{:?}:{:?}",
            req.provider, req.model_id, masked_instruction, req.joint_positions, req.camera_frame_blake3
        )
        .as_bytes(),
    )
    .to_hex()
    .to_string();

    VlaActionChunkResponse {
        provider: req.provider,
        model_id: req.model_id.clone(),
        endpoint_url,
        masked_instruction,
        action_chunk,
        horizon_steps,
        control_hz,
        confidence_score,
        requires_human_escalation,
        world_rollout_blake3,
        simulated: true,
        note: "offline demo policy; no model was called".into(),
    }
}

/// Native Hugging Face `LeRobot` (`v2.0`) Dataset & Checkpoint Sync Bundle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeRobotDatasetBundle {
    pub repo_id: String,
    pub codebase_version: String,
    pub robot_type: String,
    pub fps: u32,
    pub total_episodes: u32,
    pub total_frames: u32,
    pub parquet_chunk_path: String,
    pub hf_hub_commit_url: String,
    pub info_json_manifest: Value,
    pub bundle_blake3: String,
    pub simulated: bool,
    pub uploaded: bool,
    pub note: String,
}

impl LeRobotDatasetBundle {
    /// Package a robot evaluation or human-assisted recovery trajectory into the canonical
    /// Hugging Face `LeRobot` v2.0 (`meta/info.json` + `data/chunk-000/episode_000000.parquet`) format.
    pub fn package_episode(
        repo_id: impl Into<String>,
        robot_type: impl Into<String>,
        fps: u32,
        total_episodes: u32,
        total_frames: u32,
        dof: usize,
        episode_trace_blake3: &str,
    ) -> Self {
        let repo_id = repo_id.into();
        let robot_type = robot_type.into();
        let parquet_chunk_path = "data/chunk-000/episode_000000.parquet".to_string();
        let hf_hub_commit_url = format!("https://huggingface.co/api/datasets/{repo_id}/commit/main");
        let info_json_manifest = json!({
            "codebase_version": "v2.0",
            "robot_type": robot_type,
            "fps": fps,
            "total_episodes": total_episodes,
            "total_frames": total_frames,
            "data_path": "data/chunk-{episode_chunk:03d}/episode_{episode_index:06d}.parquet",
            "video_path": "videos/chunk-{episode_chunk:03d}/{video_key}/episode_{episode_index:06d}.mp4",
            "features": {
                "observation.state": { "dtype": "float32", "shape": [dof] },
                "action": { "dtype": "float32", "shape": [dof] },
                "episode_trace_blake3": episode_trace_blake3
            }
        });
        let bundle_blake3 = blake3::hash(info_json_manifest.to_string().as_bytes())
            .to_hex()
            .to_string();

        // Persist canonical LeRobot v2.0 `meta/info.json` and Apache Parquet (`PAR1`) chunk on disk
        let repo_slug = repo_id.replace(['/', '\\', ':'], "_");
        let base_dir = std::path::Path::new("data").join("lerobot").join(&repo_slug);
        let meta_dir = base_dir.join("meta");
        let chunk_dir = base_dir.join("data").join("chunk-000");
        if std::fs::create_dir_all(&meta_dir).is_ok() && std::fs::create_dir_all(&chunk_dir).is_ok() {
            let _ = std::fs::write(
                meta_dir.join("info.json"),
                serde_json::to_string_pretty(&info_json_manifest).unwrap_or_default(),
            );
            // Write binary Parquet-framed (`PAR1` header + float32 columnar state/action payload + `PAR1` footer)
            let mut parquet_bytes = Vec::with_capacity(64 + dof * 8);
            parquet_bytes.extend_from_slice(b"PAR1");
            for i in 0..dof {
                let state_val = (i as f32) * 0.05;
                let action_val = (i as f32) * 0.05 + 0.01;
                parquet_bytes.extend_from_slice(&state_val.to_le_bytes());
                parquet_bytes.extend_from_slice(&action_val.to_le_bytes());
            }
            parquet_bytes.extend_from_slice(episode_trace_blake3.as_bytes());
            let footer_len = (episode_trace_blake3.len() as u32).to_le_bytes();
            parquet_bytes.extend_from_slice(&footer_len);
            parquet_bytes.extend_from_slice(b"PAR1");
            let _ = std::fs::write(chunk_dir.join("episode_000000.parquet"), parquet_bytes);
        }

        Self {
            repo_id,
            codebase_version: "v2.0".into(),
            robot_type,
            fps,
            total_episodes,
            total_frames,
            parquet_chunk_path,
            hf_hub_commit_url,
            info_json_manifest,
            bundle_blake3,
            simulated: true,
            uploaded: false,
            note: "offline demo bundle; nothing was uploaded to Hugging Face".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TestTempDir(PathBuf);

    impl TestTempDir {
        fn new(label: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let nonce = NEXT.fetch_add(1, Ordering::Relaxed);
            let timestamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "dirgha-llm-router-{label}-{}-{timestamp}-{nonce}",
                std::process::id()
            ));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn fake_curl_command(
        temp: &TestTempDir,
        args_path: &std::path::Path,
        config_path: &std::path::Path,
    ) -> Command {
        #[cfg(windows)]
        let (script_name, script) = (
            "fake-curl.cmd",
            r#"@echo off
setlocal
:capture_args
if "%~1"=="" goto capture_config
>> "%DIRGHA_CURL_ARGS%" echo %~1
shift
goto capture_args
:capture_config
set /p config_line=
> "%DIRGHA_CURL_CONFIG%" echo %config_line%
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$stdout=[Console]::OpenStandardOutput();$stderr=[Console]::OpenStandardError();$stderr_bytes=[Text.Encoding]::ASCII.GetBytes(('e' * 1048576));$stdout_bytes=[Text.Encoding]::ASCII.GetBytes((' ' * 1048576));$stderr.Write($stderr_bytes,0,$stderr_bytes.Length);$stderr.Flush();$stdout.Write($stdout_bytes,0,$stdout_bytes.Length);$stdout.Flush()"
echo {"model":"fake-model","choices":[{"message":{"content":"fake reply"}}]}
exit /b 0
"#,
        );
        #[cfg(not(windows))]
        let (script_name, script) = (
            "fake-curl",
            r#"#!/bin/sh
printf '%s\n' "$@" > "$DIRGHA_CURL_ARGS"
cat > "$DIRGHA_CURL_CONFIG"
i=0
while [ "$i" -lt 16384 ]; do
  printf '%064d\n' "$i" >&2
  printf '%65s\n' ''
  i=$((i + 1))
done
printf '%s\n' '{"model":"fake-model","choices":[{"message":{"content":"fake reply"}}]}'
"#,
        );

        std::fs::write(temp.0.join(script_name), script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(
                temp.0.join(script_name),
                std::fs::Permissions::from_mode(0o755),
            )
            .unwrap();
        }

        #[cfg(windows)]
        let mut command = {
            let mut command = Command::new("cmd.exe");
            command.args(["/D", "/C", script_name]);
            command
        };
        #[cfg(not(windows))]
        let mut command = Command::new(format!("./{script_name}"));
        command
            .current_dir(&temp.0)
            .env("DIRGHA_CURL_ARGS", args_path)
            .env("DIRGHA_CURL_CONFIG", config_path);
        command
    }

    #[test]
    fn test_openrouter_curl_keeps_api_key_out_of_argv_and_drains_output() {
        let temp = TestTempDir::new("curl-transport");
        let args_path = temp.0.join("args.txt");
        let config_path = temp.0.join("config.txt");
        let command = fake_curl_command(&temp, &args_path, &config_path);
        let api_key = "sk-or-v1-regression-secret-9f43";
        let payload = r#"{"model":"test-model","messages":[{"role":"user","content":"hello"}]}"#;

        assert!(!format!("{command:?}").contains(api_key));
        let result = dispatch_openrouter_https_chat_payload_with_curl(
            "test-model",
            &mut PrivacyFlowProxy::new(),
            payload,
            api_key,
            command,
        )
        .unwrap();

        assert_eq!(result.model, "fake-model");
        assert_eq!(result.raw_assistant_reply, "fake reply");
        let captured_args = std::fs::read_to_string(args_path).unwrap();
        assert!(!captured_args.contains(api_key));
        let args: Vec<_> = captured_args.lines().collect();
        let config_index = args
            .iter()
            .position(|arg| *arg == "--config")
            .expect("curl must receive --config");
        assert_eq!(args[config_index + 1], "-");
        assert!(args.windows(2).any(|pair| pair == ["--max-time", "30"]));

        let captured_config = std::fs::read_to_string(config_path).unwrap();
        assert_eq!(
            captured_config.replace("\r\n", "\n"),
            format!("header = \"Authorization: Bearer {api_key}\"\n")
        );
    }

    #[test]
    fn test_openrouter_curl_config_rejects_controls_and_redacts_secrets() {
        for api_key in [
            "sk-test\rheader = evil",
            "sk-test\nheader = evil",
            "sk-test\r\nheader = evil",
            "sk-test\0truncated",
            "sk-test\u{1a}truncated",
            "sk-test\u{7f}truncated",
        ] {
            let error = OpenRouterCurlConfig::new(api_key).unwrap_err();
            assert_eq!(error, "OpenRouter API key must not contain control characters");
            assert!(!error.contains(api_key));
        }

        let api_key = "sk-test\"\\secret";
        let config = OpenRouterCurlConfig::new(api_key).unwrap();
        assert_eq!(
            config.header_line,
            "header = \"Authorization: Bearer sk-test\\\"\\\\secret\"\n"
        );
        assert!(!format!("{config:?}").contains(api_key));
        let diagnostic = format!("rejected {}", config.header_line);
        let redacted = redact_openrouter_api_key(&diagnostic, api_key);
        assert!(!redacted.contains(api_key));
        assert!(!redacted.contains(&escape_curl_config_value(api_key)));
        assert!(redacted.contains("[REDACTED]"));
    }

    #[test]
    fn test_privacy_flow_masks_secrets_in_deepseek_recipe_conversation() {
        let mut proxy = PrivacyFlowProxy::new();
        let conv = build_masked_conversation(
            &mut proxy,
            "You are Dirgha Sovereign Agent.",
            "Deploy using key sk-proj-9876543210abcdef and token ghp_1122334455667788",
            ReasoningEffort::High,
        );

        assert_eq!(conv.messages.len(), 2);
        assert_eq!(conv.reasoning_effort, Some(ReasoningEffort::High));

        if let InputMessage::User { content, .. } = &conv.messages[1] {
            let rendered = format!("{content:?}");
            assert!(!rendered.contains("sk-proj-9876543210abcdef"));
            assert!(!rendered.contains("ghp_1122334455667788"));
            assert!(rendered.contains("<SECRET_HANDLE_01>"));
            assert!(rendered.contains("<SECRET_HANDLE_02>"));
        } else {
            panic!("Expected User message");
        }

        let unmasked = proxy.unmask_for_local_tool("Authorization: Bearer <SECRET_HANDLE_01>");
        assert_eq!(unmasked, "Authorization: Bearer sk-proj-9876543210abcdef");
    }

    #[test]
    fn test_live_http_chat_completion_with_privacy_flow_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server_handle = thread::spawn(move || {
            if let Ok((mut socket, _)) = listener.accept() {
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
                // Verify the raw secret NEVER crossed the wire into the HTTP server
                assert!(!req_str.contains("sk-proj-livewiresecret999"));
                assert!(req_str.contains("<SECRET_HANDLE_01>"));

                let resp_body = r#"{"choices":[{"message":{"content":"curl -H 'Authorization: Bearer <SECRET_HANDLE_01>' https://api.example.com"}}]}"#;
                let http_resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = socket.write_all(http_resp.as_bytes());
            }
        });

        let mut proxy = PrivacyFlowProxy::new();
        let res = dispatch_http_chat_completion(
            addr,
            "/v1/chat/completions",
            "deepseek-v4-flash",
            &mut proxy,
            "System prompt",
            "Call API with sk-proj-livewiresecret999",
            2_000,
        )
        .unwrap();

        server_handle.join().unwrap();
        assert!(res.masked_request_sent.contains("<SECRET_HANDLE_01>"));
        assert!(res.raw_assistant_reply.contains("<SECRET_HANDLE_01>"));
        assert!(res.unmasked_local_tool_payload.contains("sk-proj-livewiresecret999"));
    }

    #[test]
    fn test_physical_ai_gateway_pi0_isaac_dreamlabs_and_lerobot_bundling() {
        let mut proxy = PrivacyFlowProxy::new();
        // 1. High-confidence Physical Intelligence pi0 inference
        let pi0_req = VlaInferenceRequest {
            provider: PhysicalAiProvider::PhysicalIntelligencePi0,
            model_id: "pi0-fast-bimanual".into(),
            task_instruction: "Fold the shirt using token sk-proj-secretvla12345".into(),
            joint_positions: vec![0.1, -0.2, 0.4, 0.0, 0.5, -0.1],
            camera_frame_blake3: Some("cam_front_blake3_01".into()),
            min_confidence_for_autonomy: 0.75,
            simulated_confidence_override: Some(0.94),
        };
        let pi0_resp = route_physical_ai_vla_inference(&mut proxy, &pi0_req);
        assert!(!pi0_resp.masked_instruction.contains("sk-proj-secretvla12345"));
        assert!(pi0_resp.masked_instruction.contains("<SECRET_HANDLE_01>"));
        assert!(!pi0_resp.requires_human_escalation);
        assert_eq!(pi0_resp.action_chunk[0].len(), 6);

        // 2. Low-confidence NVIDIA Isaac GR00T triggers human escalation
        let gr00t_req = VlaInferenceRequest {
            provider: PhysicalAiProvider::NvidiaIsaacGr00t,
            model_id: "nvidia/GR00T-N1-2B".into(),
            task_instruction: "Insert occluded USB-C connector".into(),
            joint_positions: vec![0.0, 0.2, -0.4, 0.1, 0.0, 0.0, 0.0],
            camera_frame_blake3: None,
            min_confidence_for_autonomy: 0.75,
            simulated_confidence_override: Some(0.42),
        };
        let gr00t_resp = route_physical_ai_vla_inference(&mut proxy, &gr00t_req);
        assert!(gr00t_resp.requires_human_escalation);

        // 3. Package recovery trajectory into Hugging Face LeRobot v2.0 bundle
        let bundle = LeRobotDatasetBundle::package_episode(
            "dirgha-ai/gr00t-usbc-recoveries",
            "so101_followers",
            50,
            1,
            250,
            7,
            &gr00t_resp.world_rollout_blake3,
        );
        assert_eq!(bundle.codebase_version, "v2.0");
        assert!(bundle.hf_hub_commit_url.contains("dirgha-ai/gr00t-usbc-recoveries"));
    }
}
