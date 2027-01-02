//! Local model setup: hardware probe, local runtime detection, and Ollama pull.
//!
//! The desktop webview cannot call `http://127.0.0.1:*` directly — Ollama's
//! default allowed origins do not include the Tauri webview origin, so a
//! browser `fetch` from the app is blocked by CORS. The probes and the model
//! download therefore run in the native process and are exposed as Tauri
//! commands; the frontend only decides what to offer and renders progress.
//!
//! Everything here is best-effort and honest: a missing runtime is reported as
//! `reachable: false` with the reason, never as a silent success, and a probe
//! never blocks startup (each request has a short timeout and bypasses any
//! system HTTP proxy).

use crate::sidecar::BridgeError;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};

pub(crate) const OLLAMA_BASE: &str = "http://127.0.0.1:11434";
pub(crate) const LLAMACPP_BASE: &str = "http://127.0.0.1:8080";
pub(crate) const LMSTUDIO_BASE: &str = "http://127.0.0.1:1234";
pub(crate) const PULL_EVENT: &str = "local-model://pull-progress";

const PROBE_TIMEOUT: Duration = Duration::from_millis(700);
const PULL_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const GPU_PROBE_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HardwareInfo {
    pub platform: String,
    pub arch: String,
    pub cpu_cores: u32,
    pub total_ram_mb: u64,
    pub available_ram_mb: Option<u64>,
    pub gpu_name: Option<String>,
    pub vram_mb: Option<u64>,
    pub unified_memory: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalModelInfo {
    pub id: String,
    #[serde(default)]
    pub size_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalRuntimeStatus {
    pub id: String,
    pub label: String,
    pub base_url: String,
    pub reachable: bool,
    pub installed: bool,
    pub version: Option<String>,
    pub models: Vec<LocalModelInfo>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LocalRuntimeProbe {
    pub runtimes: Vec<LocalRuntimeStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PullProgress {
    pub model: String,
    pub status: String,
    pub completed: Option<u64>,
    pub total: Option<u64>,
    pub percent: Option<f64>,
    pub done: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PullOutcome {
    pub model: String,
    pub ok: bool,
    pub cancelled: bool,
    pub error: Option<String>,
}

/// One cancel flag per in-flight pull, keyed by a unique pull id so a second
/// pull of the same model can never orphan the first pull's flag.
#[derive(Default)]
pub struct PullRegistry {
    next_id: AtomicU64,
    pulls: Mutex<HashMap<u64, (String, Arc<AtomicBool>)>>,
}

impl PullRegistry {
    fn register(&self, model: &str) -> (u64, Arc<AtomicBool>) {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut pulls) = self.pulls.lock() {
            pulls.insert(id, (model.to_owned(), Arc::clone(&flag)));
        }
        (id, flag)
    }

    fn cancel(&self, model: &str) -> bool {
        match self.pulls.lock() {
            Ok(pulls) => {
                let mut cancelled = false;
                for (registered, flag) in pulls.values() {
                    if registered == model {
                        flag.store(true, Ordering::SeqCst);
                        cancelled = true;
                    }
                }
                cancelled
            }
            Err(_) => false,
        }
    }

    fn release(&self, id: u64) {
        if let Ok(mut pulls) = self.pulls.lock() {
            pulls.remove(&id);
        }
    }
}

fn http_client(timeout: Duration) -> Result<reqwest::Client, BridgeError> {
    crate::install_rustls_crypto_provider();
    reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(timeout)
        .timeout(timeout)
        .build()
        .map_err(|error| {
            BridgeError::new(
                "LOCAL_MODEL_CLIENT_FAILED",
                format!("could not create the local HTTP client: {error}"),
                true,
            )
        })
}

// ── hardware ────────────────────────────────────────────────────────────────

/// Parse `/proc/meminfo` into (total_kb, available_kb). `MemAvailable` is
/// preferred; older kernels without it fall back to `MemFree`.
pub(crate) fn parse_meminfo(text: &str) -> Option<(u64, u64)> {
    let mut total = None;
    let mut available = None;
    let mut free = None;
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let key = parts.next()?;
        let value = parts.next().and_then(|raw| raw.parse::<u64>().ok());
        match key {
            "MemTotal:" => total = value,
            "MemAvailable:" => available = value,
            "MemFree:" => free = value,
            _ => {}
        }
    }
    let total = total?;
    let available = available.or(free).unwrap_or(0);
    Some((total, available))
}

/// Parse one `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`
/// line ("NVIDIA GeForce RTX 4060, 8188") into (name, vram_mb).
pub(crate) fn gpu_from_nvidia_smi(output: &str) -> Option<(String, u64)> {
    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let (name, memory) = line.rsplit_once(',')?;
        let name = name.trim();
        let vram = memory.trim().parse::<u64>().ok()?;
        if !name.is_empty() && vram > 0 {
            return Some((name.to_owned(), vram));
        }
    }
    None
}

pub(crate) fn nvidia_smi_command() -> std::process::Command {
    let mut command = std::process::Command::new("nvidia-smi");
    crate::sidecar::hide_console_window(&mut command);
    command
        .args([
            "--query-gpu=name,memory.total",
            "--format=csv,noheader,nounits",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    command
}

fn nvidia_smi_gpu() -> Option<(String, u64)> {
    let child = nvidia_smi_command().spawn().ok()?;
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(child.wait_with_output());
    });
    match receiver.recv_timeout(GPU_PROBE_TIMEOUT) {
        Ok(Ok(output)) if output.status.success() => {
            gpu_from_nvidia_smi(&String::from_utf8_lossy(&output.stdout))
        }
        _ => None,
    }
}

#[cfg(target_os = "linux")]
fn platform_memory() -> Option<(u64, Option<u64>)> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    let (total_kb, available_kb) = parse_meminfo(&text)?;
    Some((total_kb / 1024, Some(available_kb / 1024)))
}

#[cfg(target_os = "macos")]
fn platform_memory() -> Option<(u64, Option<u64>)> {
    let output = std::process::Command::new("sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let bytes = String::from_utf8_lossy(&output.stdout).trim().parse::<u64>().ok()?;
    Some((bytes / (1024 * 1024), None))
}

#[cfg(target_os = "windows")]
fn platform_memory() -> Option<(u64, Option<u64>)> {
    #[repr(C)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }
    extern "system" {
        fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    }
    let mut status = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        dw_memory_load: 0,
        ull_total_phys: 0,
        ull_avail_phys: 0,
        ull_total_page_file: 0,
        ull_avail_page_file: 0,
        ull_total_virtual: 0,
        ull_avail_virtual: 0,
        ull_avail_extended_virtual: 0,
    };
    // SAFETY: `status` is a valid, correctly sized MEMORYSTATUSEX buffer.
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok == 0 {
        return None;
    }
    Some((
        status.ull_total_phys / (1024 * 1024),
        Some(status.ull_avail_phys / (1024 * 1024)),
    ))
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn platform_memory() -> Option<(u64, Option<u64>)> {
    None
}

pub(crate) fn platform_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "unknown"
    }
}

pub(crate) fn collect_hardware() -> HardwareInfo {
    let (total_ram_mb, available_ram_mb) = platform_memory().unwrap_or((0, None));
    let (gpu_name, vram_mb, unified_memory) = if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        (
            Some("Apple Silicon GPU (unified memory)".to_owned()),
            None,
            true,
        )
    } else {
        match nvidia_smi_gpu() {
            Some((name, vram)) => (Some(name), Some(vram), false),
            None => (None, None, false),
        }
    };
    HardwareInfo {
        platform: platform_name().to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        cpu_cores: std::thread::available_parallelism()
            .map(|count| count.get() as u32)
            .unwrap_or(0),
        total_ram_mb,
        available_ram_mb,
        gpu_name,
        vram_mb,
        unified_memory,
    }
}

// ── runtime probe ───────────────────────────────────────────────────────────

/// Parse Ollama's `/api/tags` body into the model list.
pub(crate) fn parse_ollama_tags(body: &str) -> Vec<LocalModelInfo> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(models) = value.get("models").and_then(|models| models.as_array()) else {
        return Vec::new();
    };
    models
        .iter()
        .filter_map(|model| {
            let id = model.get("name").or_else(|| model.get("model"))?.as_str()?.trim();
            if id.is_empty() {
                return None;
            }
            Some(LocalModelInfo {
                id: id.to_owned(),
                size_bytes: model.get("size").and_then(|size| size.as_u64()),
            })
        })
        .collect()
}

/// Parse an OpenAI-compatible `/v1/models` body (llama.cpp server, LM Studio).
pub(crate) fn parse_openai_models(body: &str) -> Vec<LocalModelInfo> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return Vec::new();
    };
    let Some(models) = value.get("data").and_then(|data| data.as_array()) else {
        return Vec::new();
    };
    models
        .iter()
        .filter_map(|model| {
            let id = model.get("id")?.as_str()?.trim();
            if id.is_empty() {
                return None;
            }
            Some(LocalModelInfo {
                id: id.to_owned(),
                size_bytes: None,
            })
        })
        .collect()
}

/// Parse Ollama's `/api/version` body.
pub(crate) fn parse_ollama_version(body: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let version = value.get("version")?.as_str()?.trim();
    if version.is_empty() {
        None
    } else {
        Some(version.to_owned())
    }
}

/// True when `name` exists in one of the `PATH` directories.
pub(crate) fn binary_on_path(name: &str, path_var: Option<&str>, exists: impl Fn(&Path) -> bool) -> bool {
    let Some(path_var) = path_var else {
        return false;
    };
    std::env::split_paths(path_var).any(|dir| {
        if dir.as_os_str().is_empty() {
            return false;
        }
        exists(&dir.join(name))
    })
}

/// Known install locations for Ollama beyond `PATH` (the desktop app on macOS
/// and the per-user Windows installer do not add themselves to `PATH`).
pub(crate) fn ollama_known_locations(home: Option<&Path>, local_app_data: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = vec![
        PathBuf::from("/usr/local/bin/ollama"),
        PathBuf::from("/usr/bin/ollama"),
        PathBuf::from("/Applications/Ollama.app"),
    ];
    if let Some(home) = home {
        paths.push(home.join("Applications/Ollama.app"));
        paths.push(home.join(".local/bin/ollama"));
    }
    if let Some(local) = local_app_data {
        paths.push(local.join("Programs/Ollama/ollama.exe"));
    }
    paths
}

fn ollama_installed() -> bool {
    let binary = if cfg!(target_os = "windows") {
        "ollama.exe"
    } else {
        "ollama"
    };
    let path_var = std::env::var("PATH").ok();
    if binary_on_path(binary, path_var.as_deref(), |path| path.is_file()) {
        return true;
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    let local_app_data = std::env::var_os("LOCALAPPDATA");
    ollama_known_locations(
        home.as_deref().map(Path::new),
        local_app_data.as_deref().map(Path::new),
    )
    .iter()
    .any(|path| path.exists())
}

async fn probe_ollama(client: &reqwest::Client) -> LocalRuntimeStatus {
    let mut status = LocalRuntimeStatus {
        id: "ollama".to_owned(),
        label: "Ollama".to_owned(),
        base_url: OLLAMA_BASE.to_owned(),
        reachable: false,
        installed: ollama_installed(),
        version: None,
        models: Vec::new(),
        error: None,
    };
    match client.get(format!("{OLLAMA_BASE}/api/tags")).send().await {
        Ok(response) if response.status().is_success() => match response.text().await {
            Ok(body) => {
                status.reachable = true;
                status.models = parse_ollama_tags(&body);
            }
            Err(error) => status.error = Some(error.to_string()),
        },
        Ok(response) => {
            status.error = Some(format!("Ollama answered HTTP {}", response.status().as_u16()));
        }
        Err(error) => {
            status.error = Some(if error.is_connect() {
                "nothing is listening on 127.0.0.1:11434".to_owned()
            } else {
                error.to_string()
            });
        }
    }
    if status.reachable {
        if let Ok(response) = client.get(format!("{OLLAMA_BASE}/api/version")).send().await {
            if response.status().is_success() {
                if let Ok(body) = response.text().await {
                    status.version = parse_ollama_version(&body);
                }
            }
        }
    }
    status
}

async fn probe_openai_compatible(
    client: &reqwest::Client,
    id: &str,
    label: &str,
    base_url: &str,
    installed: bool,
) -> LocalRuntimeStatus {
    let mut status = LocalRuntimeStatus {
        id: id.to_owned(),
        label: label.to_owned(),
        base_url: base_url.to_owned(),
        reachable: false,
        installed,
        version: None,
        models: Vec::new(),
        error: None,
    };
    match client.get(format!("{base_url}/v1/models")).send().await {
        Ok(response) if response.status().is_success() => match response.text().await {
            Ok(body) => {
                status.reachable = true;
                status.models = parse_openai_models(&body);
            }
            Err(error) => status.error = Some(error.to_string()),
        },
        Ok(response) => {
            status.error = Some(format!("{label} answered HTTP {}", response.status().as_u16()));
        }
        Err(error) => {
            status.error = Some(if error.is_connect() {
                format!("nothing is listening on {}", base_url.trim_start_matches("http://"))
            } else {
                error.to_string()
            });
        }
    }
    status
}

fn failed_runtime(id: &str, label: &str, base_url: &str, error: String) -> LocalRuntimeStatus {
    LocalRuntimeStatus {
        id: id.to_owned(),
        label: label.to_owned(),
        base_url: base_url.to_owned(),
        reachable: false,
        installed: false,
        version: None,
        models: Vec::new(),
        error: Some(format!("probe task failed: {error}")),
    }
}

pub(crate) async fn probe_runtimes() -> Result<LocalRuntimeProbe, BridgeError> {
    let client = http_client(PROBE_TIMEOUT)?;
    // Probe all three runtimes concurrently so a filtered port cannot add its
    // timeout to the others (worst case stays one PROBE_TIMEOUT, not three).
    let ollama_client = client.clone();
    let ollama_task = tauri::async_runtime::spawn(async move { probe_ollama(&ollama_client).await });
    let llamacpp_client = client.clone();
    let llamacpp_task = tauri::async_runtime::spawn(async move {
        probe_openai_compatible(&llamacpp_client, "llamacpp", "llama.cpp", LLAMACPP_BASE, false).await
    });
    let lmstudio_client = client.clone();
    let lmstudio_task = tauri::async_runtime::spawn(async move {
        probe_openai_compatible(&lmstudio_client, "lmstudio", "LM Studio", LMSTUDIO_BASE, false).await
    });
    let ollama = ollama_task
        .await
        .unwrap_or_else(|error| failed_runtime("ollama", "Ollama", OLLAMA_BASE, error.to_string()));
    let llamacpp = llamacpp_task
        .await
        .unwrap_or_else(|error| failed_runtime("llamacpp", "llama.cpp", LLAMACPP_BASE, error.to_string()));
    let lmstudio = lmstudio_task
        .await
        .unwrap_or_else(|error| failed_runtime("lmstudio", "LM Studio", LMSTUDIO_BASE, error.to_string()));
    Ok(LocalRuntimeProbe {
        runtimes: vec![ollama, llamacpp, lmstudio],
    })
}

// ── pull ────────────────────────────────────────────────────────────────────

pub(crate) fn pull_percent(completed: Option<u64>, total: Option<u64>) -> Option<f64> {
    let (completed, total) = (completed?, total?);
    if total == 0 {
        return None;
    }
    let percent = (completed as f64 / total as f64) * 100.0;
    Some((percent.clamp(0.0, 100.0) * 10.0).round() / 10.0)
}

/// Parse one NDJSON line from Ollama's `/api/pull` stream.
pub(crate) fn parse_pull_line(model: &str, line: &str) -> Option<PullProgress> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    let error = value
        .get("error")
        .and_then(|error| error.as_str())
        .map(str::to_owned);
    let status = value
        .get("status")
        .and_then(|status| status.as_str())
        .unwrap_or(if error.is_some() { "error" } else { "" })
        .to_owned();
    let completed = value.get("completed").and_then(|value| value.as_u64());
    let total = value.get("total").and_then(|value| value.as_u64());
    let done = error.is_none() && status == "success";
    Some(PullProgress {
        model: model.to_owned(),
        status,
        completed,
        total,
        percent: pull_percent(completed, total),
        done,
        error,
    })
}

pub(crate) async fn pull_ollama_model(
    app: &AppHandle,
    registry: &PullRegistry,
    model: &str,
) -> Result<PullOutcome, BridgeError> {
    let model = model.trim();
    if model.is_empty() {
        return Err(BridgeError::new(
            "LOCAL_MODEL_INVALID",
            "a model name is required",
            false,
        ));
    }
    crate::install_rustls_crypto_provider();
    let client = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(PULL_CONNECT_TIMEOUT)
        .build()
        .map_err(|error| {
            BridgeError::new(
                "LOCAL_MODEL_CLIENT_FAILED",
                format!("could not create the local HTTP client: {error}"),
                true,
            )
        })?;
    let (pull_id, cancel) = registry.register(model);
    let result = pull_ollama_stream(app, &client, model, &cancel).await;
    registry.release(pull_id);
    result
}

async fn pull_ollama_stream(
    app: &AppHandle,
    client: &reqwest::Client,
    model: &str,
    cancel: &AtomicBool,
) -> Result<PullOutcome, BridgeError> {
    let emit = |progress: &PullProgress| {
        let _ = app.emit(PULL_EVENT, progress);
    };
    let response = client
        .post(format!("{OLLAMA_BASE}/api/pull"))
        .json(&json!({ "model": model, "stream": true }))
        .send()
        .await
        .map_err(|error| {
            let message = if error.is_connect() {
                "Ollama is not reachable on 127.0.0.1:11434".to_owned()
            } else {
                format!("could not start the download: {error}")
            };
            BridgeError::new("LOCAL_MODEL_PULL_FAILED", message, true)
        })?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let body = response.text().await.unwrap_or_default();
        let detail = body.trim().chars().take(300).collect::<String>();
        let message = if detail.is_empty() {
            format!("Ollama refused the download (HTTP {status})")
        } else {
            format!("Ollama refused the download (HTTP {status}): {detail}")
        };
        return Err(BridgeError::new("LOCAL_MODEL_PULL_FAILED", message, false));
    }
    let mut response = response;
    // Buffer raw bytes and split on `\n` before decoding: a multi-byte UTF-8
    // character can straddle two HTTP chunks, and decoding each chunk on its
    // own would corrupt that JSON line.
    let mut buffer: Vec<u8> = Vec::new();
    let mut last: Option<PullProgress> = None;
    loop {
        if cancel.load(Ordering::SeqCst) {
            let progress = PullProgress {
                model: model.to_owned(),
                status: "cancelled".to_owned(),
                completed: last.as_ref().and_then(|value| value.completed),
                total: last.as_ref().and_then(|value| value.total),
                percent: last.as_ref().and_then(|value| value.percent),
                done: false,
                error: None,
            };
            emit(&progress);
            return Ok(PullOutcome {
                model: model.to_owned(),
                ok: false,
                cancelled: true,
                error: None,
            });
        }
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(error) => {
                let message = format!("the download stream stopped: {error}");
                emit(&PullProgress {
                    model: model.to_owned(),
                    status: "error".to_owned(),
                    completed: last.as_ref().and_then(|value| value.completed),
                    total: last.as_ref().and_then(|value| value.total),
                    percent: last.as_ref().and_then(|value| value.percent),
                    done: false,
                    error: Some(message.clone()),
                });
                return Ok(PullOutcome {
                    model: model.to_owned(),
                    ok: false,
                    cancelled: false,
                    error: Some(message),
                });
            }
        };
        buffer.extend_from_slice(&chunk);
        while let Some(index) = buffer.iter().position(|byte| *byte == b'\n') {
            let line_bytes: Vec<u8> = buffer.drain(..=index).collect();
            let line = String::from_utf8_lossy(&line_bytes);
            let Some(progress) = parse_pull_line(model, &line) else {
                continue;
            };
            if let Some(error) = &progress.error {
                emit(&progress);
                return Ok(PullOutcome {
                    model: model.to_owned(),
                    ok: false,
                    cancelled: false,
                    error: Some(error.clone()),
                });
            }
            emit(&progress);
            if progress.done {
                return Ok(PullOutcome {
                    model: model.to_owned(),
                    ok: true,
                    cancelled: false,
                    error: None,
                });
            }
            last = Some(progress);
        }
    }
    let tail = String::from_utf8_lossy(&buffer);
    if let Some(progress) = parse_pull_line(model, &tail) {
        if let Some(error) = &progress.error {
            emit(&progress);
            return Ok(PullOutcome {
                model: model.to_owned(),
                ok: false,
                cancelled: false,
                error: Some(error.clone()),
            });
        }
        emit(&progress);
        if progress.done {
            return Ok(PullOutcome {
                model: model.to_owned(),
                ok: true,
                cancelled: false,
                error: None,
            });
        }
    }
    // The stream closed without a `success` line: report it instead of
    // pretending the model is ready.
    let message = "the download ended before Ollama reported success".to_owned();
    emit(&PullProgress {
        model: model.to_owned(),
        status: "error".to_owned(),
        completed: last.as_ref().and_then(|value| value.completed),
        total: last.as_ref().and_then(|value| value.total),
        percent: last.as_ref().and_then(|value| value.percent),
        done: false,
        error: Some(message.clone()),
    });
    Ok(PullOutcome {
        model: model.to_owned(),
        ok: false,
        cancelled: false,
        error: Some(message),
    })
}

// ── install page ────────────────────────────────────────────────────────────

pub(crate) fn install_page_url(runtime: &str) -> Option<&'static str> {
    match runtime {
        "ollama" => Some("https://ollama.com/download"),
        "llamacpp" => Some("https://github.com/ggml-org/llama.cpp/releases"),
        _ => None,
    }
}

// ── commands ────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn local_hardware() -> Result<HardwareInfo, BridgeError> {
    tauri::async_runtime::spawn_blocking(collect_hardware)
        .await
        .map_err(|error| {
            BridgeError::new(
                "LOCAL_HARDWARE_FAILED",
                format!("hardware probe task failed: {error}"),
                true,
            )
        })
}

#[tauri::command]
pub async fn local_runtime_probe() -> Result<LocalRuntimeProbe, BridgeError> {
    probe_runtimes().await
}

#[tauri::command]
pub async fn local_model_pull(
    app: AppHandle,
    registry: State<'_, PullRegistry>,
    model: String,
) -> Result<PullOutcome, BridgeError> {
    pull_ollama_model(&app, registry.inner(), &model).await
}

#[tauri::command]
pub fn local_model_pull_cancel(
    registry: State<'_, PullRegistry>,
    model: String,
) -> Result<bool, BridgeError> {
    Ok(registry.cancel(model.trim()))
}

#[tauri::command]
pub async fn local_open_install_page(app: AppHandle, runtime: String) -> Result<(), BridgeError> {
    let url = install_page_url(&runtime).ok_or_else(|| {
        BridgeError::new(
            "LOCAL_INSTALL_PAGE_UNKNOWN",
            format!("no install page is configured for runtime {runtime:?}"),
            false,
        )
    })?;
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_url(url.to_owned(), None::<&str>).map_err(|error| {
        BridgeError::new(
            "LOCAL_OPEN_FAILED",
            format!("could not open the install page: {error}"),
            false,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_linux_meminfo_total_and_available() {
        let text = "MemTotal:       16316384 kB\nMemFree:         1234567 kB\nMemAvailable:    9876543 kB\n";
        assert_eq!(parse_meminfo(text), Some((16_316_384, 9_876_543)));
    }

    #[test]
    fn meminfo_falls_back_to_memfree_without_memavailable() {
        let text = "MemTotal:        8000000 kB\nMemFree:         2000000 kB\n";
        assert_eq!(parse_meminfo(text), Some((8_000_000, 2_000_000)));
        assert_eq!(parse_meminfo("MemFree: 1 kB\n"), None);
    }

    #[test]
    fn http_client_installs_rustls_provider_and_builds() {
        let client = http_client(Duration::from_secs(2));
        assert!(
            client.is_ok(),
            "local_models http_client must build without panicking: {client:?}"
        );
    }

    #[test]
    fn nvidia_smi_command_hides_console_and_preserves_probe_args() {
        let command = nvidia_smi_command();
        assert_eq!(command.get_program(), std::ffi::OsStr::new("nvidia-smi"));
        let args: Vec<&std::ffi::OsStr> = command.get_args().collect();
        assert_eq!(
            args,
            vec![
                std::ffi::OsStr::new("--query-gpu=name,memory.total"),
                std::ffi::OsStr::new("--format=csv,noheader,nounits"),
            ]
        );
    }

    #[test]
    fn parses_nvidia_smi_gpu_line() {
        assert_eq!(
            gpu_from_nvidia_smi("NVIDIA GeForce RTX 4060, 8188\n"),
            Some(("NVIDIA GeForce RTX 4060".to_owned(), 8188))
        );
        assert_eq!(gpu_from_nvidia_smi(""), None);
        assert_eq!(gpu_from_nvidia_smi("No devices were found\n"), None);
    }

    #[test]
    fn parses_ollama_tags_models_and_sizes() {
        let body = r#"{"models":[{"name":"qwen2.5-coder:7b","size":4661224676},{"name":"llama3.2:3b","size":2019393189},{"name":""}]}"#;
        let models = parse_ollama_tags(body);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "qwen2.5-coder:7b");
        assert_eq!(models[0].size_bytes, Some(4_661_224_676));
        assert!(parse_ollama_tags("not json").is_empty());
        assert!(parse_ollama_tags("{}").is_empty());
    }

    #[test]
    fn parses_openai_compatible_model_list() {
        let body = r#"{"object":"list","data":[{"id":"qwen2.5-coder-7b-instruct"},{"id":""}]}"#;
        let models = parse_openai_models(body);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "qwen2.5-coder-7b-instruct");
        assert!(parse_openai_models("{\"data\":null}").is_empty());
    }

    #[test]
    fn parses_ollama_version() {
        assert_eq!(parse_ollama_version(r#"{"version":"0.5.7"}"#), Some("0.5.7".to_owned()));
        assert_eq!(parse_ollama_version(r#"{"version":""}"#), None);
        assert_eq!(parse_ollama_version("nope"), None);
    }

    #[test]
    fn pull_percent_is_clamped_and_rounded() {
        assert_eq!(pull_percent(Some(50), Some(100)), Some(50.0));
        assert_eq!(pull_percent(Some(1), Some(3)), Some(33.3));
        assert_eq!(pull_percent(Some(200), Some(100)), Some(100.0));
        assert_eq!(pull_percent(Some(1), Some(0)), None);
        assert_eq!(pull_percent(None, Some(100)), None);
    }

    #[test]
    fn parses_pull_progress_lines() {
        let manifest = parse_pull_line("llama3.2:3b", r#"{"status":"pulling manifest"}"#).unwrap();
        assert_eq!(manifest.status, "pulling manifest");
        assert!(!manifest.done);
        assert_eq!(manifest.percent, None);

        let layer = parse_pull_line(
            "llama3.2:3b",
            r#"{"status":"pulling 8eeb52dfb3bb","digest":"sha256:abc","total":2019393189,"completed":1009696594}"#,
        )
        .unwrap();
        assert_eq!(layer.percent, Some(50.0));
        assert_eq!(layer.total, Some(2_019_393_189));
        assert!(!layer.done);

        let done = parse_pull_line("llama3.2:3b", r#"{"status":"success"}"#).unwrap();
        assert!(done.done);
        assert_eq!(done.error, None);

        let failed = parse_pull_line("nope:1b", r#"{"error":"pull model manifest: file does not exist"}"#).unwrap();
        assert!(!failed.done);
        assert_eq!(failed.error.as_deref(), Some("pull model manifest: file does not exist"));
        assert!(parse_pull_line("llama3.2:3b", "   ").is_none());
        assert!(parse_pull_line("llama3.2:3b", "not json").is_none());
    }

    #[test]
    fn finds_binaries_on_path_without_touching_the_filesystem() {
        let exists = |path: &Path| path == Path::new("/opt/bin/ollama");
        assert!(binary_on_path("ollama", Some("/usr/bin:/opt/bin"), exists));
        assert!(!binary_on_path("ollama", Some("/usr/bin"), exists));
        assert!(!binary_on_path("ollama", None, exists));
        assert!(!binary_on_path("ollama", Some(""), exists));
    }

    #[test]
    fn ollama_known_locations_cover_desktop_installs() {
        let paths = ollama_known_locations(
            Some(Path::new("/home/salik")),
            Some(Path::new("C:\\Users\\Salik\\AppData\\Local")),
        );
        assert!(paths.contains(&PathBuf::from("/Applications/Ollama.app")));
        assert!(paths.contains(&PathBuf::from("/home/salik/Applications/Ollama.app")));
        assert!(paths.iter().any(|path| path.ends_with("Programs/Ollama/ollama.exe")));
    }

    #[test]
    fn install_pages_are_allowlisted() {
        assert_eq!(install_page_url("ollama"), Some("https://ollama.com/download"));
        assert_eq!(
            install_page_url("llamacpp"),
            Some("https://github.com/ggml-org/llama.cpp/releases")
        );
        assert_eq!(install_page_url("https://evil.example"), None);
        assert_eq!(install_page_url(""), None);
    }

    #[test]
    fn pull_registry_cancels_only_registered_models() {
        let registry = PullRegistry::default();
        let (first_id, first) = registry.register("llama3.2:3b");
        assert!(!first.load(Ordering::SeqCst));
        assert!(registry.cancel("llama3.2:3b"));
        assert!(first.load(Ordering::SeqCst));
        assert!(!registry.cancel("qwen2.5-coder:7b"));
        registry.release(first_id);
        assert!(!registry.cancel("llama3.2:3b"));
    }

    #[test]
    fn pull_registry_keeps_two_pulls_of_the_same_model_independent() {
        let registry = PullRegistry::default();
        let (first_id, first) = registry.register("llama3.2:3b");
        let (second_id, second) = registry.register("llama3.2:3b");
        assert_ne!(first_id, second_id);
        assert!(registry.cancel("llama3.2:3b"));
        assert!(first.load(Ordering::SeqCst));
        assert!(second.load(Ordering::SeqCst));
        registry.release(first_id);
        // Releasing the first pull must not drop the second pull's flag.
        assert!(registry.cancel("llama3.2:3b"));
        registry.release(second_id);
        assert!(!registry.cancel("llama3.2:3b"));
    }
}
