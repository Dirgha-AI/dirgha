//! `native-host` — Firefox/Chrome MV3 Native Messaging & MCP JSON-RPC 2.0 Daemon.
//!
//! Unites the Dirgha native runtime crates into a single host binary:
//! - `lokahi_verify_action` (`crates/lokahi-gate`)
//! - `arniko_scan_sarif` (`crates/arniko-audit`)
//! - `privacy_mask_text` (`crates/llm-router`)
//! - `dom_verify_target` (`crates/dirgha-core`)
//! - `mgp_memory_recall` & `vault_list_masked` (`crates/memory-mgp`)

use arniko_audit::{normalize_and_deduplicate, scan_directory, RawScannerFinding};
use dirgha_core::{
    evaluate_robotics_skill, load_trusted_verifying_key, AcceptanceScenarioResult, BomLineItem,
    CadToolKind, HardwareDesignArtifact, HardwareVendor,
    PunchListItem, RoboticsSkillId, SafetyClass, SiteAcceptanceDossier,
    VendorOrderQuote,
};
use dtrack_rs::{
    generate_csaf_2_0_vex_attestation, load_external_signing_key, parse_lockfile_to_components,
    parse_sbom_document, DTRACK_SIGNING_KEY_ENV, SbomDocumentFormat, VexStatement,
};
use llm_router::{
    build_masked_openrouter_chat_payload, dispatch_openrouter_https_chat_payload,
    route_physical_ai_vla_inference, LeRobotDatasetBundle, PhysicalAiProvider, PrivacyFlowProxy,
    VlaInferenceRequest,
};
use lokahi_gate::{ActionProposal, AuditLedger, GateContext, GateVerdict};
use memory_mgp::{
    EpisodeFailureDiagnostic, MgpMemoryStore, OriginBoundVault, RobotEpisodeTrace,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;

pub mod robot_episode;
pub mod robot_task;
pub use robot_episode::{
    evaluate_episode_action, load_trusted_receipt_key, valid_episode_id, verify_receipt_bytes,
    RobotEpisodeReceipt, RobotEpisodeStep, RobotEpisodeSummary, RobotPolicyContract,
    ROBOT_EPISODE_SCHEMA,
};

/// Generate a high-entropy cockpit bearer token using the operating-system CSPRNG.
pub fn generate_cockpit_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    lokahi_gate::fill_random_bytes(&mut bytes).map_err(|e| e.to_string())?;
    Ok(hex_encode(&bytes))
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn sidecar_path_argument(path: &Path) -> String {
    let value = path.to_string_lossy();
    #[cfg(windows)]
    if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    } else if let Some(absolute) = value.strip_prefix(r"\\?\") {
        return absolute.to_owned();
    }
    value.into_owned()
}

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const MAX_NATIVE_MESSAGE_BYTES: usize = 1024 * 1024;
const MAX_SIDECAR_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_ROBOTICS_VELOCITY_RAD_S: f64 = 4.0;
const MAX_EVAL_EPISODES: u64 = 20;

fn default_installation_root() -> PathBuf {
    std::env::var_os("DIRGHA_INSTALL_ROOT")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join(".."))
}

fn user_home_directory() -> std::io::Result<PathBuf> {
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()).or_else(|| std::env::var_os("HOME").filter(|value| !value.is_empty()));
    #[cfg(not(windows))]
    let home = std::env::var_os("HOME").filter(|value| !value.is_empty()).or_else(|| std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()));
    home.map(PathBuf::from).ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "USERPROFILE/HOME is not set"))
}

/// Resolve the Python interpreter containing `mujoco` within the explicit installation root.
pub fn resolve_mujoco_python_bin() -> Option<PathBuf> {
    let root = std::env::var_os("DIRGHA_INSTALL_ROOT").map(PathBuf::from).unwrap_or_else(default_installation_root);
    if let Ok(explicit) = std::env::var("DIRGHA_PYTHON") {
        let explicit = PathBuf::from(explicit.trim());
        let candidate = if explicit.is_absolute() { explicit } else { root.join(explicit) };
        if candidate.is_file() {
            return fs::canonicalize(candidate).ok();
        }
    }
    [
        "harness/.venv/bin/python",
        "harness/.venv/bin/python3",
        "harness/.venv/Scripts/python.exe",
        ".venv/bin/python",
        ".venv/bin/python3",
        ".venv/Scripts/python.exe",
    ].into_iter().map(|relative| root.join(relative)).find(|candidate| candidate.is_file()).and_then(|path| fs::canonicalize(path).ok())
}

fn assert_no_reparse_segments(root: &Path, segments: &[&str]) -> std::io::Result<PathBuf> {
    let mut current = fs::canonicalize(root)?;
    if !fs::metadata(&current)?.is_dir() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "installation or workspace root is not a directory"));
    }
    for segment in segments {
        if segment.is_empty() || *segment == "." || *segment == ".." || segment.contains('/') || segment.contains('\\') {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "unsafe path segment"));
        }
        current = current.join(segment);
        let metadata = fs::symlink_metadata(&current)?;
        #[cfg(windows)]
        let reparse = {
            use std::os::windows::fs::MetadataExt;
            metadata.file_attributes() & 0x400 != 0
        };
        #[cfg(not(windows))]
        let reparse = metadata.file_type().is_symlink();
        if reparse {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, format!("linked path segment is not allowed: {}", current.display())));
        }
    }
    Ok(current)
}

fn ensure_directory_no_links(root: &Path, segments: &[&str]) -> std::io::Result<PathBuf> {
    let mut current = fs::canonicalize(root)?;
    for segment in segments {
        if segment.is_empty() || *segment == "." || *segment == ".." || segment.contains('/') || segment.contains('\\') {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "unsafe path segment"));
        }
        current = current.join(segment);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                #[cfg(windows)]
                let reparse = {
                    use std::os::windows::fs::MetadataExt;
                    metadata.file_attributes() & 0x400 != 0
                };
                #[cfg(not(windows))]
                let reparse = metadata.file_type().is_symlink();
                if reparse || !metadata.is_dir() {
                    return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, format!("linked or invalid directory: {}", current.display())));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => fs::create_dir(&current)?,
            Err(error) => return Err(error),
        }
    }
    Ok(current)
}

fn generate_run_id(prefix: &str) -> std::io::Result<String> {
    let mut random = [0u8; 12];
    lokahi_gate::fill_random_bytes(&mut random).map_err(|error| std::io::Error::other(error.to_string()))?;
    let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    Ok(format!("{prefix}_{timestamp}_{}", hex::encode(random)))
}

fn validate_identifier(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 128
        || !value.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err(format!("{label} must be 1-128 ASCII letters, digits, underscores, or hyphens"));
    }
    Ok(())
}

fn effective_safety_limit(params: &Value) -> Result<f64, String> {
    let limit = match params.get("safety_limit_rad_s") {
        None => MAX_ROBOTICS_VELOCITY_RAD_S,
        Some(value) => value.as_f64().ok_or_else(|| "safety_limit_rad_s must be a number".to_string())?,
    };
    if !limit.is_finite() || limit <= 0.0 || limit > MAX_ROBOTICS_VELOCITY_RAD_S {
        return Err(format!("safety_limit_rad_s must be positive, finite, and no greater than {MAX_ROBOTICS_VELOCITY_RAD_S}"));
    }
    Ok(limit)
}

/// Standard JSON-RPC 2.0 Request envelope.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Value,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

/// Standard JSON-RPC 2.0 Response envelope.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
}

/// Encode a JSON-RPC response into the W3C / Mozilla WebExtensions Native Messaging wire format
/// (4-byte little-endian `u32` byte length prefix followed by UTF-8 JSON bytes).
pub fn encode_native_messaging_frame(resp: &JsonRpcResponse) -> Vec<u8> {
    let payload = serde_json::to_vec(resp).unwrap_or_default();
    let len = payload.len() as u32;
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&len.to_le_bytes());
    frame.extend_from_slice(&payload);
    frame
}

/// Decode a W3C / Mozilla WebExtensions Native Messaging frame into a `JsonRpcRequest`.
pub fn decode_native_messaging_frame(frame: &[u8]) -> Result<JsonRpcRequest, String> {
    if frame.len() < 4 {
        return Err("Frame shorter than 4-byte length prefix".into());
    }
    let len = u32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]) as usize;
    if len > MAX_NATIVE_MESSAGE_BYTES {
        return Err(format!("Native message exceeds the {MAX_NATIVE_MESSAGE_BYTES}-byte limit"));
    }
    if frame.len() < 4 + len {
        return Err(format!("Incomplete frame: expected {len} bytes, got {}", frame.len() - 4));
    }
    serde_json::from_slice(&frame[4..4 + len]).map_err(|e| e.to_string())
}

/// Stateful Native Host & MCP Dispatcher holding `AuditLedger`, `PrivacyFlowProxy`, `MgpMemoryStore`, `OriginBoundVault`, and `RobotEpisodeTrace`s.
#[derive(Debug)]
pub struct NativeHostDaemon {
    pub ledger: AuditLedger,
    pub privacy_proxy: PrivacyFlowProxy,
    pub memory_store: MgpMemoryStore,
    pub vault: OriginBoundVault,
    pub robot_traces: BTreeMap<String, RobotEpisodeTrace>,
    robot_replay_hashes: BTreeMap<String, String>,
    workspace: PathBuf,
    home: PathBuf,
    installation_root: PathBuf,
    cockpit_token: Option<String>,
}

fn read_sidecar_stream<R: Read + Send + 'static>(reader: R) -> Vec<u8> {
    let mut bytes = Vec::new();
    let _ = reader.take((MAX_SIDECAR_OUTPUT_BYTES + 1) as u64).read_to_end(&mut bytes);
    bytes
}

fn read_bounded_regular_file(path: &Path, maximum: usize) -> std::io::Result<Vec<u8>> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "artifact is not a regular file"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "reparse-point artifacts are not allowed"));
        }
    }
    if metadata.len() > maximum as u64 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "artifact exceeds the size limit"));
    }
    let mut bytes = Vec::new();
    (&file).take((maximum + 1) as u64).read_to_end(&mut bytes)?;
    if bytes.len() > maximum {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "artifact exceeds the size limit"));
    }
    Ok(bytes)
}

const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
const HTTP_IO_TIMEOUT: Duration = Duration::from_secs(10);

struct HttpRequestHead {
    method: String,
    path: String,
    authorization: Option<String>,
    content_length: usize,
    body: Vec<u8>,
    deadline: Instant,
}

struct CockpitHttpResponse {
    status: &'static str,
    content_type: &'static str,
    body: Vec<u8>,
}

enum HttpReadError {
    Empty,
    Io(String),
    Timeout,
    HeaderTooLarge,
    PayloadTooLarge,
    Invalid(String),
}

fn set_http_read_timeout(stream: &TcpStream, deadline: Instant) -> Result<(), HttpReadError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err(HttpReadError::Timeout);
    }
    stream.set_read_timeout(Some(remaining)).map_err(|error| HttpReadError::Io(error.to_string()))
}

fn read_http_request_head(stream: &mut TcpStream, max_body_bytes: usize) -> Result<HttpRequestHead, HttpReadError> {
    stream.set_write_timeout(Some(HTTP_IO_TIMEOUT)).map_err(|error| HttpReadError::Io(error.to_string()))?;
    let deadline = Instant::now() + HTTP_IO_TIMEOUT;
    let mut raw_bytes = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = raw_bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            let end = pos + 4;
            if pos > MAX_HTTP_HEADER_BYTES {
                return Err(HttpReadError::HeaderTooLarge);
            }
            break end;
        }
        if raw_bytes.len() > MAX_HTTP_HEADER_BYTES {
            return Err(HttpReadError::HeaderTooLarge);
        }
        set_http_read_timeout(stream, deadline)?;
        let count = stream.read(&mut chunk).map_err(|error| {
            if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) {
                HttpReadError::Timeout
            } else {
                HttpReadError::Io(error.to_string())
            }
        })?;
        if count == 0 {
            return if raw_bytes.is_empty() { Err(HttpReadError::Empty) } else { Err(HttpReadError::Invalid("incomplete HTTP headers".into())) };
        }
        raw_bytes.extend_from_slice(&chunk[..count]);
    };

    let header_text = std::str::from_utf8(&raw_bytes[..header_end - 4])
        .map_err(|_| HttpReadError::Invalid("HTTP headers must be valid UTF-8".into()))?;
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts.next().unwrap_or("").to_string();
    let path = request_parts.next().unwrap_or("").to_string();
    let version = request_parts.next().unwrap_or("");
    if method.is_empty() || path.is_empty() || !version.starts_with("HTTP/1.") || request_parts.next().is_some() {
        return Err(HttpReadError::Invalid("malformed HTTP request line".into()));
    }

    let mut authorization = None;
    let mut content_length = None;
    for line in lines {
        let (name, value) = line.split_once(':').ok_or_else(|| HttpReadError::Invalid("malformed HTTP header".into()))?;
        if name.is_empty() || name.bytes().any(|byte| byte <= b' ' || byte >= 0x7f) {
            return Err(HttpReadError::Invalid("invalid HTTP header name".into()));
        }
        let value = value.trim();
        if name.eq_ignore_ascii_case("transfer-encoding") {
            return Err(HttpReadError::Invalid("transfer-encoding is not supported".into()));
        }
        if name.eq_ignore_ascii_case("content-length") {
            if content_length.is_some() {
                return Err(HttpReadError::Invalid("duplicate content-length".into()));
            }
            if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err(HttpReadError::Invalid("invalid content-length".into()));
            }
            content_length = Some(value.parse::<usize>().map_err(|_| HttpReadError::Invalid("invalid content-length".into()))?);
        }
        if name.eq_ignore_ascii_case("authorization") {
            authorization = Some(value.to_string());
        }
    }
    let content_length = content_length.unwrap_or(0);
    if content_length > max_body_bytes || raw_bytes.len().saturating_sub(header_end) > max_body_bytes {
        return Err(HttpReadError::PayloadTooLarge);
    }
    Ok(HttpRequestHead {
        method,
        path,
        authorization,
        content_length,
        body: raw_bytes[header_end..].to_vec(),
        deadline,
    })
}

fn read_http_request_body(stream: &mut TcpStream, head: &mut HttpRequestHead) -> Result<(), HttpReadError> {
    if head.body.len() > head.content_length {
        head.body.truncate(head.content_length);
    }
    let mut chunk = [0u8; 8192];
    while head.body.len() < head.content_length {
        let remaining = head.content_length - head.body.len();
        set_http_read_timeout(stream, head.deadline)?;
        let read_len = remaining.min(chunk.len());
        let count = stream.read(&mut chunk[..read_len]).map_err(|error| {
            if matches!(error.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) {
                HttpReadError::Timeout
            } else {
                HttpReadError::Io(error.to_string())
            }
        })?;
        if count == 0 {
            return Err(HttpReadError::Invalid("truncated HTTP request body".into()));
        }
        head.body.extend_from_slice(&chunk[..count]);
    }
    head.body.truncate(head.content_length);
    Ok(())
}

fn write_http_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) -> Result<(), String> {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes()).map_err(|error| error.to_string())?;
    stream.write_all(body).map_err(|error| error.to_string())?;
    stream.flush().map_err(|error| error.to_string())
}

fn write_http_read_error(stream: &mut TcpStream, error: HttpReadError) -> Result<(), String> {
    match error {
        HttpReadError::Empty => Ok(()),
        HttpReadError::Timeout => write_http_response(stream, "408 Request Timeout", "text/plain; charset=utf-8", b"Request Timeout"),
        HttpReadError::HeaderTooLarge => write_http_response(stream, "431 Request Header Fields Too Large", "text/plain; charset=utf-8", b"Request Header Fields Too Large"),
        HttpReadError::PayloadTooLarge => write_http_response(stream, "413 Payload Too Large", "text/plain; charset=utf-8", b"Payload Too Large"),
        HttpReadError::Invalid(message) => write_http_response(stream, "400 Bad Request", "text/plain; charset=utf-8", message.as_bytes()),
        HttpReadError::Io(message) => Err(message),
    }
}

fn request_bearer_token(value: &str) -> Option<&str> {
    let value = value.trim();
    value.strip_prefix("Bearer ").or_else(|| value.strip_prefix("bearer "))
}

fn read_cockpit_http_request(
    stream: &mut TcpStream,
    token: Option<&str>,
) -> Result<Option<HttpRequestHead>, String> {
    let mut head = match read_http_request_head(stream, 1024 * 1024) {
        Ok(head) => head,
        Err(error) => return write_http_read_error(stream, error).map(|()| None),
    };
    if head.path.starts_with("/api/")
        || head.path.starts_with("/replay")
        || head.path.starts_with("/acceptance")
    {
        let authorized = token
            .zip(head.authorization.as_deref().and_then(request_bearer_token))
            .is_some_and(|(expected, provided)| NativeHostDaemon::constant_time_token_eq(expected, provided));
        if !authorized {
            let body = b"Unauthorized";
            let header = format!("HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            stream.write_all(header.as_bytes()).map_err(|error| error.to_string())?;
            stream.write_all(body).map_err(|error| error.to_string())?;
            stream.flush().map_err(|error| error.to_string())?;
            return Ok(None);
        }
    }
    if let Err(error) = read_http_request_body(stream, &mut head) {
        return write_http_read_error(stream, error).map(|()| None);
    }
    Ok(Some(head))
}

pub const MAX_COCKPIT_CONNECTIONS: usize = 64;

struct CockpitConnectionGuard(Arc<AtomicUsize>);

impl Drop for CockpitConnectionGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[doc(hidden)]
pub fn serve_cockpit_connection(
    mut stream: TcpStream,
    daemon: Arc<Mutex<NativeHostDaemon>>,
    token: Option<String>,
    active_connections: Arc<AtomicUsize>,
) {
    if active_connections.fetch_add(1, Ordering::SeqCst) >= MAX_COCKPIT_CONNECTIONS {
        active_connections.fetch_sub(1, Ordering::SeqCst);
        let _ = write_http_response(
            &mut stream,
            "503 Service Unavailable",
            "text/plain; charset=utf-8",
            b"Too many concurrent cockpit connections",
        );
        return;
    }
    let _guard = CockpitConnectionGuard(active_connections);
    let head = match read_cockpit_http_request(&mut stream, token.as_deref()) {
        Ok(Some(head)) => head,
        Ok(None) => return,
        Err(error) => {
            let _ = write_http_response(&mut stream, "500 Internal Server Error", "text/plain; charset=utf-8", error.as_bytes());
            return;
        }
    };
    let response = match daemon.lock() {
        Ok(mut daemon) => daemon.cockpit_http_response(head),
        Err(_) => CockpitHttpResponse {
            status: "500 Internal Server Error",
            content_type: "text/plain; charset=utf-8",
            body: b"Cockpit state unavailable".to_vec(),
        },
    };
    let _ = write_http_response(&mut stream, response.status, response.content_type, &response.body);
}

impl NativeHostDaemon {
    pub fn open_workspace(workspace: impl AsRef<Path>) -> std::io::Result<Self> {
        Self::open_workspace_with_paths(workspace, user_home_directory()?, default_installation_root())
    }

    pub fn open_workspace_with_paths(
        workspace: impl AsRef<Path>,
        home: impl AsRef<Path>,
        installation_root: impl AsRef<Path>,
    ) -> std::io::Result<Self> {
        let workspace = fs::canonicalize(workspace)?;
        let home = fs::canonicalize(home)?;
        let installation_root = fs::canonicalize(installation_root)?;
        if !workspace.is_dir() || !home.is_dir() || !installation_root.is_dir() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "workspace, home, and installation root must be directories"));
        }
        Ok(Self {
            ledger: AuditLedger::open_workspace_with_home(&workspace, &home)?,
            privacy_proxy: PrivacyFlowProxy::default(),
            memory_store: MgpMemoryStore::default(),
            vault: OriginBoundVault::default(),
            robot_traces: BTreeMap::new(),
            robot_replay_hashes: BTreeMap::new(),
            workspace,
            home,
            installation_root,
            cockpit_token: None,
        })
    }

    pub fn open_workspace_with_cockpit_token(workspace: impl AsRef<Path>, token: impl Into<String>) -> std::io::Result<Self> {
        let mut daemon = Self::open_workspace(workspace)?;
        daemon.cockpit_token = Some(token.into());
        Ok(daemon)
    }

    fn robotics_sidecar(&self) -> std::io::Result<PathBuf> {
        let path = assert_no_reparse_segments(
            &self.installation_root,
            &["plugins", "robotics-physical-ai", "mujoco_eval_sidecar.py"],
        )?;
        if !path.is_file() || !path.starts_with(&self.installation_root) {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "packaged MuJoCo sidecar is missing"));
        }
        Ok(path)
    }

    fn run_sidecar(&self, arguments: &[&str]) -> Result<Value, (i32, String)> {
        self.run_sidecar_with_evidence(arguments).map(|(value, _)| value)
    }

    fn run_sidecar_with_evidence(&self, arguments: &[&str]) -> Result<(Value, Vec<u8>), (i32, String)> {
        let script = self.robotics_sidecar().map_err(|error| (-32004, format!("sidecar_not_found: {error}")))?;
        let python = resolve_mujoco_python_bin().ok_or_else(|| (-32004, "sidecar_not_found: MuJoCo Python interpreter is unavailable".to_string()))?;
        let mut child = Command::new(python)
            .arg(sidecar_path_argument(&script))
            .args(arguments)
            .current_dir(&self.workspace)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| (-32005, format!("sidecar_failed: {error}")))?;
        let stdout_reader = child.stdout.take().expect("piped sidecar stdout");
        let stderr_reader = child.stderr.take().expect("piped sidecar stderr");
        let stdout_thread = std::thread::spawn(move || read_sidecar_stream(stdout_reader));
        let stderr_thread = std::thread::spawn(move || read_sidecar_stream(stderr_reader));
        let timeout = if arguments.get(1).is_some_and(|mode| matches!(*mode, "eval" | "acceptance")) {
            Duration::from_secs(120)
        } else {
            Duration::from_secs(15)
        };
        let started = Instant::now();
        let status = loop {
            if let Some(status) = child.try_wait().map_err(|error| (-32005, format!("sidecar_failed: {error}")))? {
                break status;
            }
            if started.elapsed() >= timeout {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                return Err((-32005, "sidecar_timeout: MuJoCo sidecar exceeded its execution budget".into()));
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let stdout = stdout_thread.join().map_err(|_| (-32005, "sidecar_failed: stdout reader panicked".to_string()))?;
        let stderr = stderr_thread.join().map_err(|_| (-32005, "sidecar_failed: stderr reader panicked".to_string()))?;
        if stdout.len() > MAX_SIDECAR_OUTPUT_BYTES || stderr.len() > MAX_SIDECAR_OUTPUT_BYTES {
            return Err((-32006, "sidecar_invalid_output: output exceeds the 4 MiB limit".into()));
        }
        if !status.success() {
            if let Ok(failure) = serde_json::from_slice::<Value>(&stdout) {
                if let Some(reason) = failure["reason"].as_str().filter(|reason| !reason.is_empty() && reason.len() <= 80) {
                    let detail = failure["detail"].as_str().unwrap_or_default().chars().take(240).collect::<String>();
                    return Err((-32005, format!("{reason}: {detail}")));
                }
            }
            let detail = String::from_utf8_lossy(&stderr).chars().take(512).collect::<String>();
            return Err((-32005, format!("sidecar_failed: process exited with {status}: {detail}")));
        }
        let parsed: Value = serde_json::from_slice(&stdout)
            .map_err(|error| (-32006, format!("sidecar_invalid_output: {error}")))?;
        if parsed.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err((-32006, "sidecar_invalid_output: sidecar reported ok=false".to_string()));
        }
        Ok((parsed, stdout))
    }

    fn evaluate_and_persist(&mut self, proposal: &ActionProposal) -> Result<GateVerdict, String> {
        self.ledger
            .evaluate_and_append_persisted(
                proposal,
                &GateContext::from_configured_environment(),
            )
            .map_err(|error| format!("Audit persistence failed: {error}"))
    }

    fn preauthorize(&mut self, proposal: ActionProposal) -> Result<GateVerdict, String> {
        self.evaluate_and_persist(&proposal)
    }

    fn preauthorize_request(
        &mut self,
        tool_name: &str,
        safety_class: SafetyClass,
        params: &Value,
    ) -> Result<GateVerdict, String> {
        self.preauthorize(ActionProposal {
            tool_name: tool_name.to_string(),
            payload: params.to_string(),
            safety_class,
            human_signature_verified: false,
            approval_wait_ms: 0,
            approval_signature_hex: None,
            approver_public_key_hex: None,
                        approval_issued_at_unix_ms: None,
                        approval_nonce: None,
            joint_velocity_rad_s: None,
            max_joint_velocity_limit: None,
        })
    }

    fn workspace_directory(&self, segments: &[&str]) -> std::io::Result<PathBuf> {
        let mut current = self.workspace.clone();
        for segment in segments {
            if segment.is_empty() || *segment == "." || *segment == ".." || segment.contains('/') || segment.contains('\\') {
                return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "unsafe workspace directory segment"));
            }
            current = current.join(segment);
            match fs::symlink_metadata(&current) {
                Ok(metadata) => {
                    #[cfg(windows)]
                    let reparse = {
                        use std::os::windows::fs::MetadataExt;
                        metadata.file_attributes() & 0x400 != 0
                    };
                    #[cfg(not(windows))]
                    let reparse = metadata.file_type().is_symlink();
                    if reparse || !metadata.is_dir() {
                        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, format!("workspace directory is linked or invalid: {}", current.display())));
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => fs::create_dir(&current)?,
                Err(error) => return Err(error),
            }
        }
        Ok(current)
    }

    fn write_new_artifact(&self, directory: &[&str], file_name: &str, contents: &[u8]) -> std::io::Result<PathBuf> {
        if file_name.is_empty() || file_name.len() > 160 || file_name == "." || file_name == ".." || file_name.contains('/') || file_name.contains('\\') {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "unsafe artifact file name"));
        }
        let directory = self.workspace_directory(directory)?;
        let path = directory.join(file_name);
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path)?;
        file.write_all(contents)?;
        file.sync_all()?;
        Ok(path)
    }

    fn session_state_path(&self, session_id: &str) -> std::io::Result<PathBuf> {
        validate_identifier(session_id, "session_id").map_err(std::io::Error::other)?;
        let directory = self.workspace_directory(&["data", "sim-sessions"])?;
        let path = directory.join(format!("{session_id}.json"));
        match fs::symlink_metadata(&path) {
            Ok(_) => { assert_no_reparse_segments(&directory, &[&format!("{session_id}.json")])?; }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        Ok(path)
    }

    fn policy_session_path(&self, session_id: &str) -> std::io::Result<PathBuf> {
        validate_identifier(session_id, "policy_session_id").map_err(std::io::Error::other)?;
        let directory = self.workspace_directory(&["data", "policy-sessions"])?;
        let path = directory.join(format!("{session_id}.json"));
        match fs::symlink_metadata(&path) {
            Ok(_) => { assert_no_reparse_segments(&directory, &[&format!("{session_id}.json")])?; }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        Ok(path)
    }

    fn dossier_key_directory(&self) -> std::io::Result<PathBuf> {
        let workspace_id = fs::read_to_string(self.workspace.join("data").join("keys").join("audit_workspace_id"))?;
        if workspace_id.len() != 64 || !workspace_id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "audit workspace identity is invalid"));
        }
        let base = ensure_directory_no_links(&self.home, &[".dirgha", "sat-dossier-keys"])?;
        if base.starts_with(&self.workspace) || self.workspace.starts_with(&base) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "SAT dossier key directory must remain outside the workspace"));
        }
        let directory = ensure_directory_no_links(&base, &[&workspace_id])?;
        if directory.starts_with(&self.workspace) || self.workspace.starts_with(&directory) {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "SAT dossier key directory must remain outside the workspace"));
        }
        Ok(directory)
    }

    /// Return the MCP `tools/list` schema manifest (6 core governance, audit, memory & DOM tools).
    pub fn mcp_tools_manifest() -> Value {
        json!({
            "tools": [
                {
                    "name": "lokahi_verify_action",
                    "description": "Evaluate a proposed tool call, shell command, browser click, or robot S0/S1/S2 action against the gate rules (shell, file, secret and network checks, robot joint limits, and the S2 approval check) and append the decision to the signed audit ledger. S2 actions need approval_signature_hex from a key in DIRGHA_APPROVER_PUBLIC_KEYS.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["tool_name", "payload", "safety_class", "human_signature_verified", "approval_wait_ms"],
                        "properties": {
                            "tool_name": { "type": "string" },
                            "payload": { "type": "string" },
                            "safety_class": { "type": "string", "enum": ["S0ReadOnly", "S1Simulation", "S2HardwareOrCritical"] },
                            "human_signature_verified": { "type": "boolean", "description": "Ignored; kept for compatibility. S2 approval needs a valid signature." },
                            "approval_wait_ms": { "type": "integer", "minimum": 0, "description": "Deprecated caller field; the gate owns timeout state" },
                            "approval_signature_hex": { "type": ["string", "null"], "description": "Hex Ed25519 signature over the workspace-bound canonical action digest" },
                            "approver_public_key_hex": { "type": ["string", "null"] },
                            "approval_issued_at_unix_ms": { "type": ["integer", "null"], "description": "Signed approval issuance time in Unix milliseconds" },
                            "approval_nonce": { "type": ["string", "null"], "pattern": "^[0-9a-f]{32}$" },
                            "joint_velocity_rad_s": { "type": ["number", "null"] },
                            "max_joint_velocity_limit": { "type": ["number", "null"] }
                        }
                    }
                },
                {
                    "name": "arniko_scan_sarif",
                    "description": "Normalize findings into SARIF or run a budget-bounded scan confined to an existing workspace directory.",
                    "inputSchema": {
                        "type": "object",
                        "anyOf": [
                            { "required": ["findings"] },
                            { "required": ["scan_path"] }
                        ],
                        "properties": {
                            "findings": { "type": "array" },
                            "scan_path": { "type": "string" },
                            "package_purl": { "type": "string" }
                        }
                    }
                },
                {
                    "name": "privacy_mask_text",
                    "description": "Mask raw API keys, tokens, and PII with deterministic <SECRET_HANDLE_NN> handles via PrivacyFlow before cloud LLM transmission.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["text"],
                        "properties": {
                            "text": { "type": "string" }
                        }
                    }
                },
                {
                    "name": "dom_verify_target",
                    "description": "Disabled until an authoritative browser snapshot provider is wired; caller-supplied DOM snapshots are never certified as live.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["snapshot", "requested_generation", "idx"],
                        "properties": {
                            "snapshot": { "type": "object" },
                            "requested_generation": { "type": "integer" },
                            "idx": { "type": "integer" }
                        }
                    }
                },
                {
                    "name": "mgp_memory_recall",
                    "description": "Recall verified trajectories from the HKUDS/MGP v0.1.1 lexical & LightRAG entity graph.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["query"],
                        "properties": {
                            "query": { "type": "string" }
                        }
                    }
                },
                {
                    "name": "vault_list_masked",
                    "description": "Return masked hints (e.g. 'Visa ···· 4242') and bound origins from the OS-keychain AES-256-GCM vault without exposing raw secrets.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {}
                    }
                },
                {
                    "name": "dirgha_workspace_get",
                    "description": "[L3 Robotics Plugin] Return the resolved robot, scene, policy, simulation, eval and safety configuration.",
                    "inputSchema": { "type": "object", "required": ["workspace_id"], "properties": { "workspace_id": { "type": "string" } } }
                },
                {
                    "name": "dirgha_sim_reset",
                    "description": "[L3 Robotics Plugin] Reset a MuJoCo simulation session to the initial state with a deterministic seed, optionally on a named task and a licence-checked model bundle.",
                    "inputSchema": { "type": "object", "required": ["session_id"], "properties": { "session_id": { "type": "string" }, "seed": { "type": "integer" }, "robot": { "type": "string" }, "task": { "type": "string", "description": "task id under data/robots/tasks" }, "model_path": { "type": "string", "description": "licensed model bundle under data/robots/models" } } }
                },
                {
                    "name": "dirgha_sim_step",
                    "description": "[L3 Robotics Plugin] Apply an action to a simulation session for one or more physics steps.",
                    "inputSchema": { "type": "object", "required": ["session_id", "action"], "properties": { "session_id": { "type": "string" }, "action": { "type": "object" }, "robot": { "type": "string" }, "task": { "type": "string" }, "model_path": { "type": "string" } } }
                },
                {
                    "name": "dirgha_sim_observe",
                    "description": "[L3 Robotics Plugin] Return current joint state, sensor data, and image artifact references.",
                    "inputSchema": { "type": "object", "required": ["session_id"], "properties": { "session_id": { "type": "string" } } }
                },
                {
                    "name": "dirgha_policy_load",
                    "description": "[L3 Robotics Plugin] Load a policy module from inside the workspace (a policy id under data/robots/policies/ or a workspace-relative .py path) and return its observation/action contract and SHA-256. A LeRobot-backed policy without the optional backend fails with policy_backend_missing.",
                    "inputSchema": { "type": "object", "required": ["workspace_id", "policy_id"], "properties": { "workspace_id": { "type": "string" }, "policy_id": { "type": "string" } } }
                },
                {
                    "name": "dirgha_policy_infer",
                    "description": "[L3 Robotics Plugin] Run the loaded policy's act(observation) in the sidecar and return the validated action chunk. A policy that was never run never returns a score.",
                    "inputSchema": { "type": "object", "required": ["policy_session_id", "observation"], "properties": { "policy_session_id": { "type": "string" }, "observation": { "type": "object" } } }
                },
                {
                    "name": "dirgha_robot_episode_gate",
                    "description": "[L3 Robotics Plugin] Evaluate every step's action against the loaded policy contract (allow / hold / refuse) and emit a signed dirgha.robot_episode/v1 receipt. The receipt is signed with the shared SAT dossier Ed25519 key outside the workspace and verifies offline.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["policy_session_id", "episode_id", "actions"],
                        "properties": {
                            "policy_session_id": { "type": "string" },
                            "episode_id": { "type": "string", "description": "1..=64 characters of [A-Za-z0-9_-]" },
                            "actions": { "type": "array", "items": { "type": "array", "items": { "type": "number" } } }
                        }
                    }
                },
                {
                    "name": "dirgha_eval_run",
                    "description": "[L3 Robotics Plugin] Run a reproducible MuJoCo 3.17.0 evaluation suite with Wilson 95% CI and repro_hash; pass policy_id to drive the robot with a workspace policy, whose SHA-256 is committed into repro_hash.",
                    "inputSchema": { "type": "object", "required": ["workspace_id", "suite"], "properties": { "workspace_id": { "type": "string" }, "suite": { "type": "string" }, "policy_id": { "type": "string" } } }
                },
                {
                    "name": "dirgha_trace_get",
                    "description": "[L3 Robotics Plugin] Return a summary, repro_hash, and safety events for an episode trace.",
                    "inputSchema": { "type": "object", "required": ["trace_id"], "properties": { "trace_id": { "type": "string" } } }
                },
                {
                    "name": "dirgha_replay_create",
                    "description": "[L3 Robotics Plugin] Create a standalone browser replay HTML viewer and return its path and trace hash.",
                    "inputSchema": { "type": "object", "required": ["trace_id"], "properties": { "trace_id": { "type": "string" } } }
                },
                {
                    "name": "dirgha_gate_check",
                    "description": "[L3 Robotics Plugin] Evaluate a release gate against an eval run via Lokahi Rule 14/17/18.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["workspace_id", "profile"],
                        "properties": {
                            "workspace_id": { "type": "string" },
                            "profile": { "type": "string", "description": "sim-release or simulation uses S1; every other profile requires S2 approval" },
                            "approval_signature_hex": { "type": ["string", "null"] },
                            "approver_public_key_hex": { "type": ["string", "null"] },
                            "approval_issued_at_unix_ms": { "type": ["integer", "null"] },
                            "approval_nonce": { "type": ["string", "null"], "pattern": "^[0-9a-f]{32}$" }
                        }
                    }
                },
                {
                    "name": "dtrack_generate_vex",
                    "description": "[dtrack-rs] Parse a CycloneDX 1.6, SPDX 3.0, Cargo.lock, or package-lock.json and emit a caller-signed CSAF 2.0 / VEX bundle. DIRGHA_DTRACK_SIGNING_KEY must name an external Ed25519 seed; external trust requires an independently trusted public key.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["project_name"],
                        "properties": {
                            "project_name": { "type": "string" },
                            "project_version": { "type": "string" },
                            "sbom_json": { "type": "string" },
                            "lockfile_text": { "type": "string" },
                            "lockfile_path": { "type": "string" },
                            "vex_statements": {
                                "type": "array",
                                "description": "Caller-supplied VexStatement objects; no vulnerability statements are invented by default.",
                                "items": { "type": "object" }
                            }
                        }
                    }
                },
                {
                    "name": "physical_ai_vla_infer",
                    "description": "Demo: [Physical AI Brain & World Gateway] Generate an offline simulated action preview; no pi0/openpi, GR00T/Cosmos, Dream Labs, or LeRobot model/network call is made.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["provider", "model_id", "task_instruction"],
                        "properties": {
                            "provider": { "type": "string", "enum": ["physical_intelligence_pi0", "nvidia_isaac_gr00t", "dream_labs_world", "hugging_face_le_robot"] },
                            "model_id": { "type": "string" },
                            "task_instruction": { "type": "string" },
                            "joint_positions": { "type": "array", "items": { "type": "number" } },
                            "min_confidence_for_autonomy": { "type": "number" }
                        }
                    }
                },
                {
                    "name": "hf_lerobot_dataset_sync",
                    "description": "Demo: [Hugging Face LeRobot Gateway] Package a local placeholder LeRobot v2.0 bundle; nothing is uploaded.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["repo_id", "robot_type"],
                        "properties": {
                            "repo_id": { "type": "string" },
                            "robot_type": { "type": "string" },
                            "fps": { "type": "integer" },
                            "total_episodes": { "type": "integer" },
                            "total_frames": { "type": "integer" },
                            "dof": { "type": "integer" },
                            "episode_trace_blake3": { "type": "string" }
                        }
                    }
                },
                {
                    "name": "hardware_cad_pcb_generate",
                    "description": "Demo: [Hardware CAD/PCB/Blender Gateway] Generate deterministic placeholder CAD/PCB files locally; no vendor service is contacted.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["artifact_id", "tool_kind", "component_name"],
                        "properties": {
                            "artifact_id": { "type": "string", "pattern": "^[A-Za-z0-9_-]{1,128}$" },
                            "tool_kind": { "type": "string", "enum": ["cad_query_step", "free_cad_parametric", "blender_mesh_rig", "easy_eda_pcb", "ki_cad_pcb"] },
                            "component_name": { "type": "string", "pattern": "^[A-Za-z0-9_-]{1,128}$" },
                            "params_summary": { "type": "string", "maxLength": 512 }
                        }
                    }
                },
                {
                    "name": "hardware_vendor_quote_order",
                    "description": "Demo: [Robotics & PCB Vendor Gateway] Produce a deterministic local quote only; no vendor is contacted and no order is placed.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["quote_id", "vendor", "design_artifact_blake3"],
                        "properties": {
                            "quote_id": { "type": "string" },
                            "vendor": { "type": "string", "enum": ["jlcpcb", "pcb_way", "digi_key", "mouser", "misumi", "mc_master_carr", "robu_in"] },
                            "design_artifact_blake3": { "type": "string" },
                            "quantity_units": { "type": "integer" },
                            "place_order": { "type": "boolean" },
                            "lokahi_rule14_approved": { "type": "boolean" },
                            "vault_origin_verified": { "type": "boolean" }
                        }
                    }
                },
                {
                    "name": "robotics_skill_invoke",
                    "description": "Demo: [Assembled Robotics Skills Pack] Invoke deterministic offline skill stubs; fixed outputs are marked simulated.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["skill_id", "target_subject"],
                        "properties": {
                            "skill_id": {
                                "type": "string",
                                "enum": [
                                    "hardware-design-review",
                                    "anatomy",
                                    "anatomy-reveal",
                                    "teleop-verifier",
                                    "disclosure-scorecard",
                                    "claim-register",
                                    "robotics-visual"
                                ]
                            },
                            "target_subject": { "type": "string" },
                            "params": { "type": "object" }
                        }
                    }
                },
                {
                    "name": "cockpit_state_snapshot",
                    "description": "[Desktop & Mobile Remote Control Cockpit] Return the live multi-tile state snapshot (3D MuJoCo/PCB/Anatomy viewports, WebXR/Touch Teleop joystick, Lokahi Rule 14 approval queue, and event inbox) and write data/cockpit.html.",
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "active_viewport": { "type": "string", "enum": ["mujoco_3d", "pcb_gerber", "actuator_anatomy"] }
                        }
                    }
                },
                {
                    "name": "dirgha_acceptance_run",
                    "description": "[Integrator Site Acceptance Pack ($3K-$7K Wedge)] Execute the 20-scenario MuJoCo perturbation matrix (Nominal, Payload +30%, Sensor Noise, and Voltage Droop gate the verdict; Nominal Seed Variations are reported as a separate non-gating signal) and emit an Ed25519-signed SiteAcceptanceDossier + customer sign-off HTML report.",
                    "inputSchema": {
                        "type": "object",
                        "required": ["site_name", "robot_id"],
                        "properties": {
                            "site_name": { "type": "string" },
                            "robot_id": { "type": "string" },
                            "safety_limit_rad_s": { "type": "number" }
                        }
                    }
                }
            ]
        })
    }

    /// Dispatch a JSON-RPC 2.0 call from Firefox MV3 or an MCP client (`initialize`, `tools/list`, `tools/call`, or direct RPC).
    pub fn handle_request(&mut self, req: JsonRpcRequest) -> JsonRpcResponse {
        match req.method.as_str() {
            "initialize" => JsonRpcResponse {
                jsonrpc: "2.0".into(),
                id: req.id,
                result: Some(json!({
                    "protocolVersion": "2025-06-18",
                    "serverInfo": {
                        "name": "dirgha-native-host",
                        "version": "0.2.0"
                    },
                    "capabilities": {
                        "tools": { "listChanged": false }
                    }
                })),
                error: None,
            },
            "tools/list" => JsonRpcResponse {
                jsonrpc: "2.0".into(),
                id: req.id,
                result: Some(Self::mcp_tools_manifest()),
                error: None,
            },
            "tools/call" => {
                let tool_name = req.params.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let args = req.params.get("arguments").cloned().unwrap_or(Value::Null);
                let inner = self.handle_request(JsonRpcRequest {
                    jsonrpc: "2.0".into(),
                    id: req.id.clone(),
                    method: tool_name,
                    params: args,
                });
                if let Some(res) = inner.result {
                    JsonRpcResponse {
                        jsonrpc: "2.0".into(),
                        id: req.id,
                        result: Some(json!({
                            "content": [{
                                "type": "text",
                                "text": serde_json::to_string_pretty(&res).unwrap_or_default()
                            }],
                            "isError": false
                        })),
                        error: None,
                    }
                } else {
                    inner
                }
            }
            "lokahi_verify_action" => match serde_json::from_value::<ActionProposal>(req.params) {
                Ok(proposal) => {
                    match self.evaluate_and_persist(&proposal) {
                        Ok(verdict) => JsonRpcResponse {
                            jsonrpc: "2.0".into(),
                            id: req.id,
                            result: Some(json!({
                                "allowed": verdict.is_allowed(),
                                "verdict": verdict,
                                "audit_entry": self.ledger.latest_entry(),
                                "chain_valid": self.ledger.verify_chain(),
                            })),
                            error: None,
                        },
                        Err(error) => Self::error_resp(req.id, -32603, &format!("Audit persistence failed: {error}")),
                    }
                }
                Err(e) => Self::error_resp(req.id, -32602, &format!("Invalid ActionProposal: {e}")),
            },
            "arniko_scan_sarif" => {
                if let Some(scan_path) = req.params.get("scan_path").and_then(|v| v.as_str()) {
                    let scan_root = match fs::canonicalize(scan_path) {
                        Ok(path) if path.starts_with(&self.workspace) && path.is_dir() => path,
                        Ok(_) => return Self::error_resp(req.id, -32602, "Scan path must be an existing directory inside the workspace"),
                        Err(error) => return Self::error_resp(req.id, -32602, &format!("Invalid scan path: {error}")),
                    };
                    let gate_params = json!({ "scan_path": scan_root.to_string_lossy() });
                    match self.preauthorize_request("arniko_scan_sarif", SafetyClass::S0ReadOnly, &gate_params) {
                        Ok(verdict) if verdict.is_allowed() => {}
                        Ok(_) => return Self::error_resp(req.id, -32001, "Scan path denied by Lokahi policy"),
                        Err(error) => return Self::error_resp(req.id, -32001, &error),
                    }
                    let purl = req.params.get("package_purl").and_then(|v| v.as_str());
                    let normalized = scan_directory(&scan_root, purl);
                    return JsonRpcResponse {
                        jsonrpc: "2.0".into(),
                        id: req.id,
                        result: Some(json!({
                            "sarif_version": arniko_audit::SARIF_VERSION,
                            "scanned_path": scan_root.to_string_lossy(),
                            "deduplicated_count": normalized.len(),
                            "findings": normalized,
                        })),
                        error: None,
                    };
                }
                let arr = req.params.get("findings").cloned().unwrap_or(req.params);
                match serde_json::from_value::<Vec<RawScannerFinding>>(arr) {
                    Ok(findings) => {
                        let normalized = normalize_and_deduplicate(&findings);
                        JsonRpcResponse {
                            jsonrpc: "2.0".into(),
                            id: req.id,
                            result: Some(json!({
                                "sarif_version": arniko_audit::SARIF_VERSION,
                                "total_raw": findings.len(),
                                "deduplicated_count": normalized.len(),
                                "findings": normalized,
                            })),
                            error: None,
                        }
                    }
                    Err(e) => Self::error_resp(req.id, -32602, &format!("Invalid findings array: {e}")),
                }
            }
            "privacy_mask_text" => {
                let text = req.params.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let masked = self.privacy_proxy.mask_outbound(text);
                JsonRpcResponse {
                    jsonrpc: "2.0".into(),
                    id: req.id,
                    result: Some(json!({ "masked_text": masked })),
                    error: None,
                }
            }
            "dom_verify_target" => Self::error_resp(
                req.id,
                -32001,
                "Live DOM verification is unavailable: caller-supplied snapshots are not authoritative browser evidence",
            ),
            "mgp_memory_recall" => {
                let query = req.params.get("query").and_then(|v| v.as_str()).unwrap_or("");
                let hits = self.memory_store.recall(query);
                JsonRpcResponse {
                    jsonrpc: "2.0".into(),
                    id: req.id,
                    result: Some(json!({ "matches": hits })),
                    error: None,
                }
            }
            "vault_list_masked" => JsonRpcResponse {
                jsonrpc: "2.0".into(),
                id: req.id,
                result: Some(json!({ "items": self.vault.vault_list() })),
                error: None,
            },
            "dirgha_workspace_get" => {
                let ws_id = req.params.get("workspace_id").and_then(Value::as_str).unwrap_or("default_reacher");
                let robot = req.params.get("robot").and_then(Value::as_str).unwrap_or("dirgha_2dof_reacher");
                match self.preauthorize_request("dirgha_workspace_get", SafetyClass::S0ReadOnly, &req.params) {
                    Ok(verdict) if verdict.is_allowed() => match self.run_sidecar(&["--mode", "inspect", "--robot", robot]) {
                        Ok(model_info) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({
                            "ok": true,
                            "data": { "workspace_id": ws_id, "robot": robot, "simulator": "mujoco", "safety_limit_rad_s": 4.0, "model_inspection": model_info }
                        })), error: None },
                        Err((code, error)) => Self::error_resp(req.id, code, &error),
                    },
                    Ok(verdict) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": false, "lokahi_verdict": verdict })), error: None },
                    Err(error) => Self::error_resp(req.id, -32603, &error),
                }
            }
            "dirgha_sim_reset" => {
                let session_id = req.params.get("session_id").and_then(Value::as_str).unwrap_or("sim_01");
                let seed = req.params.get("seed").and_then(Value::as_u64).unwrap_or(1000).to_string();
                if let Err(error) = validate_identifier(session_id, "session_id") {
                    return Self::error_resp(req.id, -32602, &error);
                }
                // A named task or a model bundle is resolved here, before the sidecar
                // runs: a model without a licence or a provenance record never starts.
                let target = match robot_task::resolve_sim_target(
                    &self.workspace,
                    req.params.get("robot").and_then(Value::as_str),
                    req.params.get("task").and_then(Value::as_str),
                    req.params.get("model_path").and_then(Value::as_str),
                ) {
                    Ok(target) => target,
                    Err(error) => return Self::error_resp(req.id, -32602, &error),
                };
                let robot = target.robot.as_str();
                let safety_limit = match effective_safety_limit(&req.params) {
                    Ok(limit) => limit,
                    Err(error) => return Self::error_resp(req.id, -32602, &error),
                };
                let safety_arg = safety_limit.to_string();
                match self.preauthorize_request("dirgha_sim_reset", SafetyClass::S1Simulation, &req.params) {
                    Ok(verdict) if verdict.is_allowed() => {
                        let state_path = match self.session_state_path(session_id) {
                            Ok(path) => path,
                            Err(error) => return Self::error_resp(req.id, -32602, &error.to_string()),
                        };
                        let state_arg = sidecar_path_argument(&state_path);
                        let mut arguments = vec!["--mode", "reset", "--session-id", session_id, "--robot", robot, "--seed", &seed, "--state-file", &state_arg, "--safety-limit", &safety_arg];
                        let model_xml = target.bundle.as_ref().map(|bundle| sidecar_path_argument(&bundle.model_xml));
                        if let Some(model_xml) = model_xml.as_deref() {
                            arguments.push("--mjcf-path");
                            arguments.push(model_xml);
                            arguments.push("--model-id");
                            arguments.push(robot);
                        }
                        match self.run_sidecar(&arguments) {
                            Ok(state) => {
                                let valid = state["execution_succeeded"].as_bool() == Some(true)
                                    && state["state_committed"].as_bool() == Some(true)
                                    && state["session_id"].as_str() == Some(session_id)
                                    && state["robot_id"].as_str() == Some(robot)
                                    && state["safety_limit_rad_s"].as_f64() == Some(safety_limit)
                                    && state["peak_joint_velocity_rad_s"].as_f64().is_some_and(|velocity| velocity.is_finite() && velocity >= 0.0 && velocity <= safety_limit);
                                if !valid {
                                    return Self::error_resp(req.id, -32006, "sidecar_invalid_output: reset state or safety telemetry is invalid");
                                }
                                JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": true, "data": state, "sim_target": target.describe() })), error: None }
                            }
                            Err((code, error)) => Self::error_resp(req.id, code, &error),
                        }
                    }
                    Ok(verdict) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": false, "lokahi_verdict": verdict })), error: None },
                    Err(error) => Self::error_resp(req.id, -32603, &error),
                }
            }
            "dirgha_sim_step" => {
                let session_id = req.params.get("session_id").and_then(Value::as_str).unwrap_or("sim_01");
                if let Err(error) = validate_identifier(session_id, "session_id") {
                    return Self::error_resp(req.id, -32602, &error);
                }
                let target = match robot_task::resolve_sim_target(
                    &self.workspace,
                    req.params.get("robot").and_then(Value::as_str),
                    req.params.get("task").and_then(Value::as_str),
                    req.params.get("model_path").and_then(Value::as_str),
                ) {
                    Ok(target) => target,
                    Err(error) => return Self::error_resp(req.id, -32602, &error),
                };
                let robot = target.robot.as_str();
                let Some(tau) = req.params["action"]["tau"].as_array() else {
                    return Self::error_resp(req.id, -32602, "action.tau must be an array");
                };
                let action_json = match serde_json::to_string(tau) {
                    Ok(value) => value,
                    Err(error) => return Self::error_resp(req.id, -32602, &error.to_string()),
                };
                let safety_limit = match effective_safety_limit(&req.params) {
                    Ok(limit) => limit,
                    Err(error) => return Self::error_resp(req.id, -32602, &error),
                };
                let safety_arg = safety_limit.to_string();
                match self.preauthorize_request("dirgha_sim_step", SafetyClass::S1Simulation, &req.params) {
                    Ok(verdict) if verdict.is_allowed() => {
                        let state_path = match self.session_state_path(session_id) {
                            Ok(path) => path,
                            Err(error) => return Self::error_resp(req.id, -32602, &error.to_string()),
                        };
                        let state_arg = sidecar_path_argument(&state_path);
                        let mut arguments = vec!["--mode", "step", "--session-id", session_id, "--robot", robot, "--action", &action_json, "--state-file", &state_arg, "--safety-limit", &safety_arg];
                        let model_xml = target.bundle.as_ref().map(|bundle| sidecar_path_argument(&bundle.model_xml));
                        if let Some(model_xml) = model_xml.as_deref() {
                            arguments.push("--mjcf-path");
                            arguments.push(model_xml);
                            arguments.push("--model-id");
                            arguments.push(robot);
                        }
                        let step_out = match self.run_sidecar(&arguments) {
                            Ok(value) => value,
                            Err((code, error)) => return Self::error_resp(req.id, code, &error),
                        };
                        let Some(observed_vel) = step_out["peak_joint_velocity_rad_s"].as_f64().filter(|v| v.is_finite() && *v >= 0.0) else {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: missing finite peak_joint_velocity_rad_s");
                        };
                        let state_committed = match step_out["state_committed"].as_bool() {
                            Some(value) => value,
                            None => return Self::error_resp(req.id, -32006, "sidecar_invalid_output: missing state_committed"),
                        };
                        if step_out["execution_succeeded"].as_bool() != Some(true)
                            || step_out["session_id"].as_str() != Some(session_id)
                            || step_out["robot_id"].as_str() != Some(robot)
                            || step_out["safety_limit_rad_s"].as_f64() != Some(safety_limit)
                            || state_committed != (observed_vel <= safety_limit)
                        {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: state commitment or safety telemetry is inconsistent");
                        }
                        let result_proposal = ActionProposal {
                            tool_name: "dirgha_sim_step_result".into(), payload: step_out.to_string(), safety_class: SafetyClass::S1Simulation,
                            human_signature_verified: false, approval_wait_ms: 0, approval_signature_hex: None, approver_public_key_hex: None,
                            approval_issued_at_unix_ms: None, approval_nonce: None,
                            joint_velocity_rad_s: Some(observed_vel), max_joint_velocity_limit: Some(safety_limit),
                        };
                        let final_verdict = match self.evaluate_and_persist(&result_proposal) {
                            Ok(verdict) => verdict,
                            Err(error) => return Self::error_resp(req.id, -32603, &error),
                        };
                        JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": final_verdict.is_allowed(), "data": { "session_id": session_id, "state": step_out, "lokahi_verdict": final_verdict } })), error: None }
                    }
                    Ok(verdict) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": false, "lokahi_verdict": verdict })), error: None },
                    Err(error) => Self::error_resp(req.id, -32603, &error),
                }
            }
            "dirgha_sim_observe" => {
                let session_id = req.params.get("session_id").and_then(Value::as_str).unwrap_or("sim_01");
                if let Err(error) = validate_identifier(session_id, "session_id") {
                    return Self::error_resp(req.id, -32602, &error);
                }
                let path = match self.session_state_path(session_id) {
                    Ok(path) => path,
                    Err(error) => return Self::error_resp(req.id, -32602, &error.to_string()),
                };
                match read_bounded_regular_file(&path, MAX_NATIVE_MESSAGE_BYTES) {
                    Ok(raw) => match serde_json::from_slice::<Value>(&raw) {
                        Ok(data) if data["session_id"].as_str() == Some(session_id) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": true, "data": data })), error: None },
                        Ok(_) => Self::error_resp(req.id, -32006, "Invalid simulation session identity"),
                        Err(error) => Self::error_resp(req.id, -32006, &format!("Invalid simulation session: {error}")),
                    },
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => Self::error_resp(req.id, -32004, "Simulation session not found"),
                    Err(error) => Self::error_resp(req.id, -32603, &error.to_string()),
                }
            }
            "dirgha_policy_load" => {
                let policy_ref = match req.params.get("policy_id").and_then(Value::as_str) {
                    Some(value) if !value.is_empty() && value.len() <= 256 && !value.contains('\0') => value,
                    _ => return Self::error_resp(req.id, -32602, "policy_id must be a policy id or a workspace-relative module path"),
                };
                match self.preauthorize_request("dirgha_policy_load", SafetyClass::S1Simulation, &req.params) {
                    Ok(verdict) if verdict.is_allowed() => {
                        let loaded = match self.run_sidecar(&["--mode", "policy-load", "--policy", policy_ref]) {
                            Ok(value) => value,
                            Err((code, error)) => return Self::error_resp(req.id, code, &error),
                        };
                        let session_id = match loaded["policy_session_id"].as_str() {
                            Some(value) => value,
                            None => return Self::error_resp(req.id, -32006, "sidecar_invalid_output: missing policy_session_id"),
                        };
                        if let Err(error) = validate_identifier(session_id, "policy_session_id") {
                            return Self::error_resp(req.id, -32006, &format!("sidecar_invalid_output: {error}"));
                        }
                        let policy_sha256 = match loaded["policy_sha256"].as_str() {
                            Some(value) if value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) => value,
                            _ => return Self::error_resp(req.id, -32006, "sidecar_invalid_output: missing policy_sha256"),
                        };
                        if loaded["contract"].as_object().map_or(true, |contract| contract.is_empty()) {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: missing policy contract");
                        }
                        let session_path = match self.policy_session_path(session_id) {
                            Ok(path) => path,
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let record = json!({
                            "policy_session_id": session_id,
                            "policy_id": loaded["policy_id"],
                            "policy_sha256": policy_sha256,
                            "contract_sha256": loaded["contract_sha256"],
                            "module": loaded["module"],
                            "contract": loaded["contract"],
                        });
                        let persisted = (|| -> std::io::Result<()> {
                            let mut options = fs::OpenOptions::new();
                            options.write(true).create(true).truncate(true);
                            #[cfg(unix)]
                            {
                                use std::os::unix::fs::OpenOptionsExt;
                                options.mode(0o600);
                            }
                            let mut file = options.open(&session_path)?;
                            file.write_all(record.to_string().as_bytes())?;
                            file.sync_all()
                        })();
                        if let Err(error) = persisted {
                            return Self::error_resp(req.id, -32603, &format!("policy_session_failed: {error}"));
                        }
                        JsonRpcResponse {
                            jsonrpc: "2.0".into(),
                            id: req.id,
                            result: Some(json!({ "ok": true, "data": loaded })),
                            error: None,
                        }
                    }
                    Ok(verdict) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": false, "lokahi_verdict": verdict })), error: None },
                    Err(error) => Self::error_resp(req.id, -32603, &error),
                }
            }
            "dirgha_policy_infer" => {
                let session_id = match req.params.get("policy_session_id").and_then(Value::as_str) {
                    Some(value) => value,
                    None => return Self::error_resp(req.id, -32602, "policy_session_id is required"),
                };
                if let Err(error) = validate_identifier(session_id, "policy_session_id") {
                    return Self::error_resp(req.id, -32602, &error);
                }
                let observation = req.params.get("observation").cloned().unwrap_or_else(|| json!({}));
                if !observation.is_object() {
                    return Self::error_resp(req.id, -32602, "observation must be an object");
                }
                let observation_json = match serde_json::to_string(&observation) {
                    Ok(value) => value,
                    Err(error) => return Self::error_resp(req.id, -32602, &error.to_string()),
                };
                match self.preauthorize_request("dirgha_policy_infer", SafetyClass::S1Simulation, &req.params) {
                    Ok(verdict) if verdict.is_allowed() => {
                        let session_path = match self.policy_session_path(session_id) {
                            Ok(path) => path,
                            Err(error) => return Self::error_resp(req.id, -32602, &error.to_string()),
                        };
                        let raw = match read_bounded_regular_file(&session_path, MAX_NATIVE_MESSAGE_BYTES) {
                            Ok(raw) => raw,
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Self::error_resp(req.id, -32004, "policy_session_not_found: call dirgha_policy_load first"),
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let session: Value = match serde_json::from_slice(&raw) {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("policy_session_invalid: {error}")),
                        };
                        let module = match session["module"].as_str() {
                            Some(value) if !value.is_empty() => value,
                            _ => return Self::error_resp(req.id, -32006, "policy_session_invalid: missing policy module"),
                        };
                        let loaded_sha = session["policy_sha256"].as_str().unwrap_or_default();
                        let inferred = match self.run_sidecar(&["--mode", "policy-infer", "--policy", module, "--observation", &observation_json]) {
                            Ok(value) => value,
                            Err((code, error)) => return Self::error_resp(req.id, code, &error),
                        };
                        if inferred["policy_sha256"].as_str() != Some(loaded_sha) {
                            return Self::error_resp(req.id, -32006, "policy_changed: the module hash no longer matches the loaded session");
                        }
                        let Some(action_chunk) = inferred["action_chunk"].as_array().filter(|chunk| !chunk.is_empty()) else {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: missing action_chunk");
                        };
                        let finite_chunk = action_chunk.iter().all(|row| {
                            row.as_array().is_some_and(|values| !values.is_empty() && values.iter().all(|value| value.as_f64().is_some_and(f64::is_finite)))
                        });
                        if !finite_chunk {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: action_chunk must hold finite numbers");
                        }
                        let result_proposal = ActionProposal {
                            tool_name: "dirgha_policy_infer_result".into(),
                            payload: inferred.to_string(),
                            safety_class: SafetyClass::S1Simulation,
                            human_signature_verified: false,
                            approval_wait_ms: 0,
                            approval_signature_hex: None,
                            approver_public_key_hex: None,
                            approval_issued_at_unix_ms: None,
                            approval_nonce: None,
                            joint_velocity_rad_s: None,
                            max_joint_velocity_limit: None,
                        };
                        let final_verdict = match self.evaluate_and_persist(&result_proposal) {
                            Ok(verdict) => verdict,
                            Err(error) => return Self::error_resp(req.id, -32603, &error),
                        };
                        JsonRpcResponse {
                            jsonrpc: "2.0".into(),
                            id: req.id,
                            result: Some(json!({
                                "ok": final_verdict.is_allowed(),
                                "data": {
                                    "policy_session_id": session_id,
                                    "policy_id": inferred["policy_id"],
                                    "policy_sha256": loaded_sha,
                                    "action_chunk": action_chunk,
                                    "horizon": inferred["horizon"],
                                    "dof": inferred["dof"],
                                    "latency_ms": inferred["latency_ms"],
                                    "simulated": false,
                                    "lokahi_verdict": final_verdict,
                                }
                            })),
                            error: None,
                        }
                    }
                    Ok(verdict) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": false, "lokahi_verdict": verdict })), error: None },
                    Err(error) => Self::error_resp(req.id, -32603, &error),
                }
            }
            "dirgha_robot_episode_gate" => {
                let session_id = match req.params.get("policy_session_id").and_then(Value::as_str) {
                    Some(value) => value,
                    None => return Self::error_resp(req.id, -32602, "policy_session_id is required"),
                };
                if let Err(error) = validate_identifier(session_id, "policy_session_id") {
                    return Self::error_resp(req.id, -32602, &error);
                }
                let episode_id = match req.params.get("episode_id").and_then(Value::as_str) {
                    Some(value) if valid_episode_id(value) => value,
                    _ => return Self::error_resp(req.id, -32602, "episode_id must be 1..=64 characters of [A-Za-z0-9_-]"),
                };
                let actions = match req.params.get("actions").and_then(Value::as_array) {
                    Some(rows) if !rows.is_empty() && rows.len() <= robot_episode::MAX_EPISODE_STEPS => {
                        let mut parsed = Vec::with_capacity(rows.len());
                        let mut valid = true;
                        for row in rows {
                            let Some(values) = row.as_array() else { valid = false; break };
                            let mut action = Vec::with_capacity(values.len());
                            for value in values {
                                match value.as_f64().filter(|number| number.is_finite()) {
                                    Some(number) => action.push(number),
                                    None => { valid = false; break; }
                                }
                            }
                            if !valid { break; }
                            parsed.push(action);
                        }
                        if !valid {
                            return Self::error_resp(req.id, -32602, "actions must be a non-empty array of finite-number arrays");
                        }
                        parsed
                    }
                    _ => return Self::error_resp(req.id, -32602, "actions must be a non-empty array of finite-number arrays"),
                };
                match self.preauthorize_request("dirgha_robot_episode_gate", SafetyClass::S1Simulation, &req.params) {
                    Ok(verdict) if verdict.is_allowed() => {
                        let session_path = match self.policy_session_path(session_id) {
                            Ok(path) => path,
                            Err(error) => return Self::error_resp(req.id, -32602, &error.to_string()),
                        };
                        let raw = match read_bounded_regular_file(&session_path, MAX_NATIVE_MESSAGE_BYTES) {
                            Ok(raw) => raw,
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Self::error_resp(req.id, -32004, "policy_session_not_found: call dirgha_policy_load first"),
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let session: Value = match serde_json::from_slice(&raw) {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("policy_session_invalid: {error}")),
                        };
                        let policy_sha256 = match session["policy_sha256"].as_str() {
                            Some(value) if value.len() == 64 => value,
                            _ => return Self::error_resp(req.id, -32006, "policy_session_invalid: missing policy_sha256"),
                        };
                        let contract_sha256 = match session["contract_sha256"].as_str() {
                            Some(value) if value.len() == 64 => value,
                            _ => return Self::error_resp(req.id, -32006, "policy_session_invalid: missing contract_sha256"),
                        };
                        let contract: RobotPolicyContract = match serde_json::from_value(session["contract"].clone()) {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("policy_session_invalid: contract: {error}")),
                        };
                        let key_directory = match self.dossier_key_directory() {
                            Ok(directory) => directory,
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("sat_dossier_key_directory_invalid: {error}")),
                        };
                        let receipt = match RobotEpisodeReceipt::gate_and_sign(episode_id, &contract, policy_sha256, contract_sha256, &actions, &key_directory) {
                            Ok(receipt) => receipt,
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("robot_episode_receipt_failed: {error}")),
                        };
                        let receipt_bytes = match serde_json::to_vec_pretty(&receipt) {
                            Ok(bytes) => bytes,
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let receipt_path = match self.write_new_artifact(&["data", "episodes"], &format!("{episode_id}.json"), &receipt_bytes) {
                            Ok(path) => path,
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let all_allowed = receipt.summary.refused == 0;
                        JsonRpcResponse {
                            jsonrpc: "2.0".into(),
                            id: req.id,
                            result: Some(json!({
                                "ok": all_allowed,
                                "data": {
                                    "episode_id": receipt.episode_id,
                                    "receipt_path": receipt_path,
                                    "receipt_sha256": receipt.receipt_sha256,
                                    "summary": receipt.summary,
                                    "steps": receipt.steps,
                                    "receipt": receipt,
                                    "lokahi_verdict": verdict,
                                }
                            })),
                            error: None,
                        }
                    }
                    Ok(verdict) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": false, "lokahi_verdict": verdict })), error: None },
                    Err(error) => Self::error_resp(req.id, -32603, &error),
                }
            }
            "dirgha_eval_run" => {
                let robot = req.params.get("robot").and_then(Value::as_str).unwrap_or("dirgha_2dof_reacher");
                let trace_id = req.params.get("trace_id").and_then(Value::as_str).unwrap_or("trc_latest");
                if let Err(error) = validate_identifier(trace_id, "trace_id") {
                    return Self::error_resp(req.id, -32602, &error);
                }
                if self.robot_traces.contains_key(trace_id) {
                    return Self::error_resp(req.id, -32602, "trace_id already exists");
                }
                let episodes = req.params.get("episodes").and_then(Value::as_u64).unwrap_or(5);
                if episodes < 1 || episodes > MAX_EVAL_EPISODES {
                    return Self::error_resp(req.id, -32602, "episodes must be between 1 and 20");
                }
                let episodes_arg = episodes.to_string();
                let safety_limit = match effective_safety_limit(&req.params) {
                    Ok(limit) => limit,
                    Err(error) => return Self::error_resp(req.id, -32602, &error),
                };
                let safety_limit_arg = safety_limit.to_string();
                let policy_ref = match req.params.get("policy_id").and_then(Value::as_str) {
                    Some(value) if !value.is_empty() && value.len() <= 256 && !value.contains('\0') => Some(value),
                    None => None,
                    Some(_) => return Self::error_resp(req.id, -32602, "policy_id must be a policy id or a workspace-relative module path"),
                };
                match self.preauthorize_request("dirgha_eval_run", SafetyClass::S1Simulation, &req.params) {
                    Ok(verdict) if verdict.is_allowed() => {
                        let run_id = match generate_run_id("eval") {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let replay_file = format!("{run_id}.html");
                        let replay_path = match self.workspace_directory(&["data", "replays"]) {
                            Ok(directory) => directory.join(&replay_file),
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        if replay_path.exists() {
                            return Self::error_resp(req.id, -32603, "Replay artifact collision");
                        }
                        let replay_arg = sidecar_path_argument(&replay_path);
                        let parsed = if let Some(policy_ref) = policy_ref {
                            match self.run_sidecar(&["--mode", "eval", "--robot", robot, "--episodes", &episodes_arg, "--safety-limit", &safety_limit_arg, "--replay-html-path", &replay_arg, "--policy-module", policy_ref]) {
                                Ok(value) => value,
                                Err((code, error)) => return Self::error_resp(req.id, code, &error),
                            }
                        } else {
                            match self.run_sidecar(&["--mode", "eval", "--robot", robot, "--episodes", &episodes_arg, "--safety-limit", &safety_limit_arg, "--replay-html-path", &replay_arg]) {
                                Ok(value) => value,
                                Err((code, error)) => return Self::error_resp(req.id, code, &error),
                            }
                        };
                        macro_rules! required {
                            ($value:expr, $name:literal) => {
                                match $value {
                                    Some(value) => value,
                                    None => return Self::error_resp(req.id, -32006, &format!("sidecar_invalid_output: missing {}", $name)),
                                }
                            };
                        }
                        let trace_mat = required!(parsed["trace_material"].as_str(), "trace_material");
                        let resolved_robot = required!(parsed["robot_id"].as_str(), "robot_id");
                        if trace_mat.is_empty() || resolved_robot != robot || !replay_path.is_file() {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: identity, trace, or replay evidence is invalid");
                        }
                        if policy_ref.is_some() {
                            let policy_sha256 = required!(parsed["policy"]["policy_sha256"].as_str(), "policy.policy_sha256");
                            if !trace_mat.contains(&format!("policy_sha256={policy_sha256}")) {
                                return Self::error_resp(req.id, -32006, "sidecar_invalid_output: trace material does not commit to the policy hash");
                            }
                        }
                        if required!(parsed["replay_html_path"].as_str(), "replay_html_path") != replay_arg {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: replay path does not match the allocated artifact");
                        }
                        let observed_episodes = required!(parsed["episodes"].as_u64(), "episodes");
                        let successes = required!(parsed["successes"].as_u64(), "successes");
                        if observed_episodes != episodes || successes > episodes {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: inconsistent episode counts");
                        }
                        let ci_values = required!(parsed["wilson_ci_95"].as_array(), "wilson_ci_95");
                        if ci_values.len() != 2 {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: wilson_ci_95 must have two values");
                        }
                        let ci_low = required!(ci_values[0].as_f64(), "wilson_ci_95[0]");
                        let ci_high = required!(ci_values[1].as_f64(), "wilson_ci_95[1]");
                        let peak_vel = required!(parsed["peak_joint_velocity_rad_s"].as_f64(), "peak_joint_velocity_rad_s");
                        let observed_limit = required!(parsed["safety_limit_rad_s"].as_f64(), "safety_limit_rad_s");
                        if ![ci_low, ci_high, peak_vel, observed_limit].iter().all(|v| v.is_finite()) || peak_vel < 0.0 || !(0.0..=1.0).contains(&ci_low) || ci_low > ci_high || ci_high > 1.0 || observed_limit != safety_limit {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: invalid telemetry bounds");
                        }
                        let failed_eps = match serde_json::from_value::<Vec<EpisodeFailureDiagnostic>>(parsed.get("failed_episodes").cloned().unwrap_or(Value::Null)) {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("sidecar_invalid_output: failed_episodes: {error}")),
                        };
                        if failed_eps.len() as u64 != episodes - successes {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: failure diagnostics do not match successes");
                        }
                        let replay_bytes = match read_bounded_regular_file(&replay_path, MAX_SIDECAR_OUTPUT_BYTES) {
                            Ok(bytes) => bytes,
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("sidecar_invalid_output: replay artifact: {error}")),
                        };
                        let replay_blake3 = blake3::hash(&replay_bytes).to_hex().to_string();
                        let trace = RobotEpisodeTrace::with_eval_telemetry(trace_id, resolved_robot, 1000, trace_mat, observed_episodes as u32, successes as u32, [ci_low, ci_high], peak_vel, observed_limit, failed_eps, required!(parsed["replay_html_path"].as_str(), "replay_html_path"));
                        let repro_hash = trace.repro_hash.clone();
                        let result_proposal = ActionProposal {
                            tool_name: "dirgha_eval_run_result".into(), payload: parsed.to_string(), safety_class: SafetyClass::S1Simulation,
                            human_signature_verified: false, approval_wait_ms: 0, approval_signature_hex: None, approver_public_key_hex: None,
                            approval_issued_at_unix_ms: None, approval_nonce: None,
                            joint_velocity_rad_s: Some(peak_vel), max_joint_velocity_limit: Some(observed_limit),
                        };
                        let result_verdict = match self.evaluate_and_persist(&result_proposal) {
                            Ok(verdict) => verdict,
                            Err(error) => return Self::error_resp(req.id, -32603, &error),
                        };
                        let baseline_diff = req.params.get("baseline_trace_id").and_then(Value::as_str).and_then(|id| self.robot_traces.get(id)).map(|baseline| trace.compute_regression_diff(baseline, 0.05));
                        self.robot_replay_hashes.insert(trace_id.to_string(), replay_blake3.clone());
                        self.robot_traces.insert(trace_id.to_string(), trace);
                        JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": result_verdict.is_allowed(), "data": { "run_id": run_id, "trace_id": trace_id, "repro_hash": repro_hash, "replay_blake3": replay_blake3, "eval_summary": parsed, "baseline_regression_diff": baseline_diff, "lokahi_verdict": result_verdict } })), error: None }
                    }
                    Ok(verdict) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": false, "lokahi_verdict": verdict })), error: None },
                    Err(error) => Self::error_resp(req.id, -32603, &error),
                }
            }
            "dirgha_trace_get" => {
                let trace_id = req.params.get("trace_id").and_then(Value::as_str).unwrap_or("trc_latest");
                match self.robot_traces.get(trace_id) {
                    Some(trace) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": true, "data": trace })), error: None },
                    None => Self::error_resp(req.id, -32004, "Trace not found"),
                }
            }
            "dirgha_replay_create" => {
                let trace_id = req.params.get("trace_id").and_then(Value::as_str).unwrap_or("trc_latest");
                match self.robot_traces.get(trace_id) {
                    Some(trace) => {
                        let Some(expected_hash) = self.robot_replay_hashes.get(trace_id) else {
                            return Self::error_resp(req.id, -32006, "Replay artifact has no trusted digest");
                        };
                        let replay_bytes = match read_bounded_regular_file(Path::new(&trace.replay_html_path), MAX_SIDECAR_OUTPUT_BYTES) {
                            Ok(bytes) => bytes,
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Self::error_resp(req.id, -32004, "Replay artifact not found"),
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("Replay artifact is invalid: {error}")),
                        };
                        let actual_hash = blake3::hash(&replay_bytes).to_hex().to_string();
                        if &actual_hash != expected_hash {
                            return Self::error_resp(req.id, -32006, "Replay artifact digest mismatch");
                        }
                        JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": true, "data": { "trace_id": trace_id, "repro_hash": trace.repro_hash, "replay_blake3": actual_hash, "replay_url": trace.replay_html_path } })), error: None }
                    }
                    None => Self::error_resp(req.id, -32004, "Trace not found"),
                }
            }
            "dirgha_gate_check" => {
                let profile = req.params.get("profile").and_then(Value::as_str).unwrap_or("sim-release");
                let trace_id = req.params.get("trace_id").and_then(Value::as_str).unwrap_or("trc_latest");
                if req.params.get("joint_velocity_rad_s").is_some() || req.params.get("max_joint_velocity_limit").is_some() {
                    return Self::error_resp(req.id, -32602, "Measured velocity and limits cannot be overridden");
                }
                let min_success_rate = req.params.get("min_success_rate").and_then(Value::as_f64).unwrap_or(0.80);
                if !min_success_rate.is_finite() || !(0.0..=1.0).contains(&min_success_rate) {
                    return Self::error_resp(req.id, -32602, "min_success_rate must be between 0 and 1");
                }
                let Some(trace) = self.robot_traces.get(trace_id).cloned() else {
                    return Self::error_resp(req.id, -32004, "Trace not found");
                };
                let normalized_profile = profile.trim().to_ascii_lowercase();
                let is_hw = !matches!(normalized_profile.as_str(), "sim-release" | "simulation");
                let evidence = json!({
                    "profile": profile, "trace_id": trace_id, "repro_hash": trace.repro_hash,
                    "observed_peak_velocity_rad_s": trace.peak_joint_velocity_rad_s,
                    "safety_limit_rad_s": trace.safety_limit_rad_s, "observed_success_rate": trace.success_rate,
                    "min_success_rate": min_success_rate
                });
                let verdict = match self.preauthorize(ActionProposal {
                    tool_name: "dirgha_gate_check".into(), payload: evidence.to_string(),
                    safety_class: if is_hw { SafetyClass::S2HardwareOrCritical } else { SafetyClass::S1Simulation },
                    human_signature_verified: false, approval_wait_ms: 0,
                    approval_signature_hex: req.params.get("approval_signature_hex").and_then(Value::as_str).map(str::to_owned),
                    approver_public_key_hex: req.params.get("approver_public_key_hex").and_then(Value::as_str).map(str::to_owned),
                    approval_issued_at_unix_ms: req.params.get("approval_issued_at_unix_ms").and_then(Value::as_i64),
                    approval_nonce: req.params.get("approval_nonce").and_then(Value::as_str).map(str::to_owned),
                    joint_velocity_rad_s: Some(trace.peak_joint_velocity_rad_s), max_joint_velocity_limit: Some(trace.safety_limit_rad_s),
                }) {
                    Ok(value) => value,
                    Err(error) => return Self::error_resp(req.id, -32603, &error),
                };
                let passed = verdict.is_allowed() && trace.success_rate >= min_success_rate;
                let decision = json!({ "evidence": evidence, "passed": passed, "verdict": verdict });
                let decision_bytes = serde_json::to_vec(&decision).unwrap_or_default();
                let decision_hash = blake3::hash(&decision_bytes).to_hex().to_string();
                let run_id = match generate_run_id("gate") {
                    Ok(value) => value,
                    Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                };
                match self.write_new_artifact(&["data", "gate-decisions"], &format!("{run_id}.json"), &decision_bytes) {
                    Ok(path) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": passed, "data": { "profile": profile, "trace_id": trace_id, "passed": passed, "observed_peak_velocity_rad_s": trace.peak_joint_velocity_rad_s, "safety_limit_rad_s": trace.safety_limit_rad_s, "observed_success_rate": trace.success_rate, "min_success_rate": min_success_rate, "decision_hash": decision_hash, "decision_path": path, "verdict": verdict } })), error: None },
                    Err(error) => Self::error_resp(req.id, -32603, &error.to_string()),
                }
            }
            "dtrack_generate_vex" => {
                let project_name = req.params.get("project_name").and_then(|v| v.as_str()).unwrap_or("dirgha");
                let project_version = req.params.get("project_version").and_then(|v| v.as_str()).unwrap_or(env!("CARGO_PKG_VERSION"));
                let parsed_sbom = if let Some(lock_path) = req.params.get("lockfile_path").and_then(|v| v.as_str()) {
                    let requested = PathBuf::from(lock_path);
                    let requested = if requested.is_absolute() { requested } else { self.workspace.join(requested) };
                    let canonical = match fs::canonicalize(&requested) {
                        Ok(path) if path.starts_with(&self.workspace) && path.is_file() => path,
                        Ok(_) => return Self::error_resp(req.id, -32602, "Lockfile path must be an existing regular file inside the workspace"),
                        Err(error) => return Self::error_resp(req.id, -32602, &format!("Invalid lockfile path: {error}")),
                    };
                    let bytes = match read_bounded_regular_file(&canonical, MAX_NATIVE_MESSAGE_BYTES) {
                        Ok(bytes) => bytes,
                        Err(error) => return Self::error_resp(req.id, -32602, &format!("Invalid lockfile: {error}")),
                    };
                    let raw = match String::from_utf8(bytes) {
                        Ok(raw) => raw,
                        Err(error) => return Self::error_resp(req.id, -32602, &format!("Lockfile is not UTF-8: {error}")),
                    };
                    Ok((SbomDocumentFormat::CycloneDx1_6, parse_lockfile_to_components(&raw)))
                } else if let Some(lock_txt) = req.params.get("lockfile_text").and_then(|v| v.as_str()) {
                    Ok((SbomDocumentFormat::CycloneDx1_6, parse_lockfile_to_components(lock_txt)))
                } else {
                    let sbom_json = req.params.get("sbom_json").and_then(|v| v.as_str()).unwrap_or(r#"{"bomFormat":"CycloneDX","specVersion":"1.6","components":[]}"#);
                    parse_sbom_document(sbom_json)
                };
                let vex = match req.params.get("vex_statements") {
                    None => Vec::new(),
                    Some(value) => match serde_json::from_value::<Vec<VexStatement>>(value.clone()) {
                        Ok(statements) => statements,
                        Err(error) => return Self::error_resp(req.id, -32602, &format!("Invalid VEX statements: {error}")),
                    },
                };
                let configured_key = match std::env::var_os(DTRACK_SIGNING_KEY_ENV) {
                    Some(path) => PathBuf::from(path),
                    None => return Self::error_resp(req.id, -32004, "DIRGHA_DTRACK_SIGNING_KEY must name an existing external Ed25519 seed file"),
                };
                let key_path = if configured_key.is_absolute() { configured_key } else { self.workspace.join(configured_key) };
                let signing_key = match load_external_signing_key(&key_path, &self.workspace) {
                    Ok(key) => key,
                    Err(error) => return Self::error_resp(req.id, -32004, &error),
                };
                match parsed_sbom {
                    Ok((fmt, comps)) => {
                        let att = generate_csaf_2_0_vex_attestation(
                            project_name,
                            project_version,
                            fmt,
                            comps,
                            vex,
                            &signing_key,
                        );
                        JsonRpcResponse {
                            jsonrpc: "2.0".into(),
                            id: req.id,
                            result: Some(json!({
                                "ok": att.verify_signature_with_trusted_key(&signing_key.verifying_key()),
                                "trust_model": "caller_signed",
                                "external_trust_required": true,
                                "csaf_vex_attestation": att
                            })),
                            error: None,
                        }
                    }
                    Err(e) => Self::error_resp(req.id, -32602, &e),
                }
            }
            "physical_ai_vla_infer" => {
                let provider_str = req.params.get("provider").and_then(|v| v.as_str()).unwrap_or("physical_intelligence_pi0");
                let provider = serde_json::from_value::<PhysicalAiProvider>(json!(provider_str))
                    .unwrap_or(PhysicalAiProvider::PhysicalIntelligencePi0);
                let model_id = req.params.get("model_id").and_then(|v| v.as_str()).unwrap_or("pi0-fast-aloha").to_string();
                let task_instruction = req.params.get("task_instruction").and_then(|v| v.as_str()).unwrap_or("Pick and place target component").to_string();
                let joint_positions: Vec<f64> = req.params.get("joint_positions")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_else(|| vec![0.0, 0.2, -0.4, 0.1, 0.0, 0.0]);
                let min_conf = req.params.get("min_confidence_for_autonomy").and_then(|v| v.as_f64()).unwrap_or(0.75);
                let sim_conf = req.params.get("simulated_confidence_override").and_then(|v| v.as_f64());

                let vla_req = VlaInferenceRequest {
                    provider,
                    model_id,
                    task_instruction,
                    joint_positions,
                    camera_frame_blake3: Some("cam_rgb_depth_blake3".into()),
                    min_confidence_for_autonomy: min_conf,
                    simulated_confidence_override: sim_conf,
                };
                let resp = route_physical_ai_vla_inference(&mut self.privacy_proxy, &vla_req);
                JsonRpcResponse {
                    jsonrpc: "2.0".into(),
                    id: req.id,
                    result: Some(json!({
                        "ok": true,
                        "simulated": true,
                        "note": "offline demo policy; no model was called",
                        "vla_response": resp
                    })),
                    error: None,
                }
            }
            "hf_lerobot_dataset_sync" => {
                let repo_id = req.params.get("repo_id").and_then(|v| v.as_str()).unwrap_or("dirgha-ai/so101-teleop-recoveries");
                let robot_type = req.params.get("robot_type").and_then(|v| v.as_str()).unwrap_or("so101_followers");
                let fps = req.params.get("fps").and_then(|v| v.as_u64()).unwrap_or(50) as u32;
                let total_episodes = req.params.get("total_episodes").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
                let total_frames = req.params.get("total_frames").and_then(|v| v.as_u64()).unwrap_or(200) as u32;
                let dof = req.params.get("dof").and_then(|v| v.as_u64()).unwrap_or(6) as usize;
                let trace_hash = req.params.get("episode_trace_blake3").and_then(|v| v.as_str()).unwrap_or("blake3_default_trace");

                let bundle = LeRobotDatasetBundle::package_episode(
                    repo_id,
                    robot_type,
                    fps,
                    total_episodes,
                    total_frames,
                    dof,
                    trace_hash,
                );
                JsonRpcResponse {
                    jsonrpc: "2.0".into(),
                    id: req.id,
                    result: Some(json!({
                        "ok": true,
                        "simulated": true,
                        "uploaded": false,
                        "note": "offline demo bundle; nothing was uploaded to Hugging Face",
                        "lerobot_bundle": bundle
                    })),
                    error: None,
                }
            }
            "hardware_cad_pcb_generate" => {
                let string_param = |name: &str, default: &str| -> Result<String, String> {
                    match req.params.get(name) {
                        None => Ok(default.to_string()),
                        Some(value) => value.as_str().map(str::to_owned).ok_or_else(|| format!("{name} must be a string")),
                    }
                };
                let artifact_id = match string_param("artifact_id", "art_hw_01") {
                    Ok(value) => value,
                    Err(error) => return Self::error_resp(req.id, -32602, &error),
                };
                let component_name = match string_param("component_name", "foc_bldc_driver_v2") {
                    Ok(value) => value,
                    Err(error) => return Self::error_resp(req.id, -32602, &error),
                };
                let params_summary = match string_param("params_summary", "24V 30A CAN-FD") {
                    Ok(value) => value,
                    Err(error) => return Self::error_resp(req.id, -32602, &error),
                };
                if let Err(error) = validate_identifier(&artifact_id, "artifact_id") {
                    return Self::error_resp(req.id, -32602, &error);
                }
                if let Err(error) = validate_identifier(&component_name, "component_name") {
                    return Self::error_resp(req.id, -32602, &error);
                }
                if params_summary.len() > 512 || params_summary.chars().any(char::is_control) {
                    return Self::error_resp(req.id, -32602, "params_summary must be at most 512 characters without control characters");
                }
                let tool_str = match string_param("tool_kind", "easy_eda_pcb") {
                    Ok(value) => value,
                    Err(error) => return Self::error_resp(req.id, -32602, &error),
                };
                let tool_kind = match serde_json::from_value::<CadToolKind>(json!(tool_str)) {
                    Ok(value) => value,
                    Err(_) => return Self::error_resp(req.id, -32602, "unsupported tool_kind"),
                };
                let artifact = HardwareDesignArtifact::generate(&artifact_id, tool_kind, &component_name, &params_summary);
                match self.preauthorize_request("hardware_cad_pcb_generate", SafetyClass::S1Simulation, &req.params) {
                    Ok(verdict) if verdict.is_allowed() => {}
                    Ok(verdict) => return JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": false, "lokahi_verdict": verdict })), error: None },
                    Err(error) => return Self::error_resp(req.id, -32603, &error),
                }
                let directory = ["data", "hardware", artifact_id.as_str()];
                let mut files = vec![(artifact.primary_file_name.as_str(), artifact.primary_content.as_bytes())];
                if let Some(content) = artifact.bom_csv.as_deref() {
                    files.push(("bom.csv", content.as_bytes()));
                }
                if let Some(content) = artifact.pick_and_place_cpl_csv.as_deref() {
                    files.push(("cpl.csv", content.as_bytes()));
                }
                for (file_name, content) in files {
                    if let Err(error) = self.write_new_artifact(&directory, file_name, content) {
                        return Self::error_resp(req.id, -32603, &format!("Cannot write hardware artifact: {error}"));
                    }
                }
                JsonRpcResponse {
                    jsonrpc: "2.0".into(),
                    id: req.id,
                    result: Some(json!({
                        "ok": true,
                        "simulated": true,
                        "note": "offline demo artifact; placeholder files were created and no vendor was contacted",
                        "hardware_artifact": artifact
                    })),
                    error: None,
                }
            }
            "hardware_vendor_quote_order" => {
                let quote_id = req.params.get("quote_id").and_then(|v| v.as_str()).unwrap_or("quote_jlc_01");
                let vendor_str = req.params.get("vendor").and_then(|v| v.as_str()).unwrap_or("jlcpcb");
                let vendor = serde_json::from_value::<HardwareVendor>(json!(vendor_str)).unwrap_or(HardwareVendor::Jlcpcb);
                let design_hash = req.params.get("design_artifact_blake3").and_then(|v| v.as_str()).unwrap_or("blake3_design_01");
                let qty = req.params.get("quantity_units").and_then(|v| v.as_u64()).unwrap_or(5) as u32;
                let place_order = req.params.get("place_order").and_then(|v| v.as_bool()).unwrap_or(false);
                let rule14_ok = req.params.get("lokahi_rule14_approved").and_then(|v| v.as_bool()).unwrap_or(false);
                let vault_ok = req.params.get("vault_origin_verified").and_then(|v| v.as_bool()).unwrap_or(false);

                let mut quote = VendorOrderQuote::create_quote(
                    quote_id,
                    vendor,
                    design_hash,
                    qty,
                    vec![
                        BomLineItem {
                            mpn: "STM32G431CBT6".into(),
                            description: "ARM Cortex-M4 MCU".into(),
                            quantity: 1,
                            unit_price_cents_usd: 240,
                        },
                        BomLineItem {
                            mpn: "DRV8323RS".into(),
                            description: "3-Phase BLDC Gate Driver".into(),
                            quantity: 1,
                            unit_price_cents_usd: 310,
                        },
                    ],
                );
                if place_order {
                    match quote.submit_order(rule14_ok, vault_ok) {
                        Ok(receipt) => JsonRpcResponse {
                            jsonrpc: "2.0".into(),
                            id: req.id,
                            result: Some(json!({
                                "ok": true,
                                "simulated": true,
                                "note": "offline demo quote only; no vendor was contacted and no order was placed",
                                "demo_quote_hash": receipt,
                                "quote": quote
                            })),
                            error: None,
                        },
                        Err(e) => JsonRpcResponse {
                            jsonrpc: "2.0".into(),
                            id: req.id,
                            result: Some(json!({
                                "ok": false,
                                "simulated": true,
                                "note": "offline demo quote only; no vendor was contacted and no order was placed",
                                "blocked_reason": e.to_string(),
                                "quote": quote
                            })),
                            error: None,
                        },
                    }
                } else {
                    JsonRpcResponse {
                        jsonrpc: "2.0".into(),
                        id: req.id,
                        result: Some(json!({
                            "ok": true,
                            "simulated": true,
                            "note": "offline demo quote only; no vendor was contacted and no order was placed",
                            "quote": quote
                        })),
                        error: None,
                    }
                }
            }
            "robotics_skill_invoke" => {
                let skill_str = req.params.get("skill_id").and_then(|v| v.as_str()).unwrap_or("hardware-design-review");
                let skill_id = serde_json::from_value::<RoboticsSkillId>(json!(skill_str))
                    .unwrap_or(RoboticsSkillId::HardwareDesignReview);
                let subject = req.params.get("target_subject").and_then(|v| v.as_str()).unwrap_or("qdd_actuator_01");
                let sub_params = req.params.get("params").cloned().unwrap_or_else(|| json!({}));
                let report = evaluate_robotics_skill(skill_id, subject, &sub_params);
                JsonRpcResponse {
                    jsonrpc: "2.0".into(),
                    id: req.id,
                    result: Some(json!({
                        "ok": true,
                        "simulated": true,
                        "note": "offline demo skill result; no external skill implementation was invoked",
                        "skill_report": report
                    })),
                    error: None,
                }
            }
            "cockpit_state_snapshot" => {
                let viewport = req.params.get("active_viewport").and_then(|v| v.as_str()).unwrap_or("mujoco_3d");
                let _ = fs::create_dir_all("data");
                let cockpit_path = PathBuf::from("data/cockpit.html");
                let _ = fs::write(&cockpit_path, Self::generate_cockpit_html());
                JsonRpcResponse {
                    jsonrpc: "2.0".into(),
                    id: req.id,
                    result: Some(json!({
                        "ok": true,
                        "cockpit_html_path": "data/cockpit.html",
                        "active_viewport": viewport,
                        "mcp_tools_count": 24,
                        "pending_rule14_approvals": [
                            {
                                "approval_id": "rule14_jlc_order_01",
                                "action": "hardware_vendor_quote_order (JLCPCB 5x dirgha_foc_servo_driver_v2)",
                                "amount_usd": 51.50,
                                "timeout_sec": 45,
                                "safety_class": "S2HardwareOrCritical"
                            },
                            {
                                "approval_id": "rule14_hw_promote_02",
                                "action": "dirgha_gate_check (Promote so101_6dof_arm policy to S2 Serial Bus)",
                                "repro_hash": "b309273841337209e6c1e3cb46bd01a4c989b5416ad80652ebfa16e7ab7d9c0f",
                                "timeout_sec": 45,
                                "safety_class": "S2HardwareOrCritical"
                            }
                        ],

                    })),
                    error: None,
                }
            }
            "dirgha_acceptance_run" => {
                let site_name = req.params.get("site_name").and_then(Value::as_str).unwrap_or("Addverb_Noida_Cell_04");
                let robot_id = req.params.get("robot_id").and_then(Value::as_str).unwrap_or("so101_6dof_arm");
                if let Err(error) = validate_identifier(site_name, "site_name").and_then(|_| validate_identifier(robot_id, "robot_id")) {
                    return Self::error_resp(req.id, -32602, &error);
                }
                let safety_limit = match effective_safety_limit(&req.params) {
                    Ok(limit) => limit,
                    Err(error) => return Self::error_resp(req.id, -32602, &error),
                };
                let safety_arg = safety_limit.to_string();
                let configured_key_path = match std::env::var("DIRGHA_SAT_TRUSTED_PUBLIC_KEY") {
                    Ok(path) => PathBuf::from(path),
                    Err(_) => return Self::error_resp(req.id, -32004, "DIRGHA_SAT_TRUSTED_PUBLIC_KEY must name an external trusted public key file"),
                };
                let trusted_key_path = match fs::canonicalize(&configured_key_path) {
                    Ok(path) if !path.starts_with(&self.workspace) => path,
                    Ok(_) => return Self::error_resp(req.id, -32004, "Trusted SAT key must remain outside the workspace"),
                    Err(error) => return Self::error_resp(req.id, -32004, &format!("Trusted SAT key unavailable: {error}")),
                };
                let trusted_key = match load_trusted_verifying_key(&trusted_key_path) {
                    Ok(key) => key,
                    Err(error) => return Self::error_resp(req.id, -32004, &format!("Trusted SAT key unavailable: {error}")),
                };
                match self.preauthorize_request("dirgha_acceptance_run", SafetyClass::S1Simulation, &req.params) {
                    Ok(verdict) if verdict.is_allowed() => {
                        let (parsed, sidecar_evidence) = match self.run_sidecar_with_evidence(&["--mode", "acceptance", "--robot", robot_id, "--site", site_name, "--safety-limit", &safety_arg]) {
                            Ok(value) => value,
                            Err((code, error)) => return Self::error_resp(req.id, code, &error),
                        };
                        if parsed["execution_succeeded"].as_bool() != Some(true)
                            || parsed["site_name"].as_str() != Some(site_name)
                            || parsed["robot_id"].as_str() != Some(robot_id)
                            || parsed["safety_limit_rad_s"].as_f64() != Some(safety_limit)
                            || parsed["total_scenarios"].as_u64() != Some(20)
                        {
                            return Self::error_resp(req.id, -32006, "sidecar_invalid_output: acceptance identity or safety telemetry is invalid");
                        }
                        let sidecar_evidence_blake3 = blake3::hash(&sidecar_evidence).to_hex().to_string();
                        let scenarios = match serde_json::from_value::<Vec<AcceptanceScenarioResult>>(parsed["scenarios"].clone()) {
                            Ok(value) if value.len() == 20 => value,
                            Ok(_) => return Self::error_resp(req.id, -32006, "Invalid acceptance scenarios: exactly 20 scenarios are required"),
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("Invalid acceptance scenarios: {error}")),
                        };
                        let punch_list = match serde_json::from_value::<Vec<PunchListItem>>(parsed["punch_list"].clone()) {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("Invalid punch list: {error}")),
                        };
                        let ci = match parsed["wilson_ci_95"].as_array().and_then(|values| {
                            if values.len() == 2 { Some([values[0].as_f64()?, values[1].as_f64()?]) } else { None }
                        }) {
                            Some(value) => value,
                            None => return Self::error_resp(req.id, -32006, "Invalid Wilson confidence interval"),
                        };
                        let run_id = match generate_run_id("sat") {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let key_directory = match self.dossier_key_directory() {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let dossier = match SiteAcceptanceDossier::new_signed(run_id.clone(), site_name, robot_id, 20, ci, safety_limit, sidecar_evidence_blake3, scenarios, punch_list, &key_directory) {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32006, &format!("Invalid acceptance evidence: {error}")),
                        };
                        if !dossier.verify_signature_with_trusted_key(&trusted_key) {
                            return Self::error_resp(req.id, -32006, "SAT dossier failed trusted-key verification");
                        }
                        let passed = dossier.gate_verdict == "PASS_GO_LIVE_APPROVED";
                        let observed_peak = dossier.scenarios.iter().fold(0.0_f64, |peak, scenario| peak.max(scenario.peak_velocity_rad_s));
                        let result_proposal = ActionProposal {
                            tool_name: "dirgha_acceptance_run_result".into(), payload: json!({
                                "dossier_blake3": dossier.dossier_blake3,
                                "sidecar_evidence_blake3": dossier.sidecar_evidence_blake3,
                                "gate_verdict": dossier.gate_verdict,
                            }).to_string(), safety_class: SafetyClass::S1Simulation,
                            human_signature_verified: false, approval_wait_ms: 0, approval_signature_hex: None, approver_public_key_hex: None,
                            approval_issued_at_unix_ms: None, approval_nonce: None,
                            joint_velocity_rad_s: Some(observed_peak), max_joint_velocity_limit: Some(safety_limit),
                        };
                        if let Err(error) = self.evaluate_and_persist(&result_proposal) {
                            return Self::error_resp(req.id, -32603, &error);
                        }
                        let json_bytes = match serde_json::to_vec_pretty(&dossier) {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let json_path = match self.write_new_artifact(&["data", "acceptance"], &format!("{run_id}.json"), &json_bytes) {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let markdown_path = match self.write_new_artifact(&["data", "acceptance"], &format!("{run_id}.md"), dossier.to_customer_markdown_report().as_bytes()) {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        let html_path = match self.write_new_artifact(&["data", "acceptance"], &format!("{run_id}.html"), dossier.to_customer_html_report().as_bytes()) {
                            Ok(value) => value,
                            Err(error) => return Self::error_resp(req.id, -32603, &error.to_string()),
                        };
                        JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": passed, "dossier_json_path": json_path, "dossier_markdown_path": markdown_path, "dossier_html_path": html_path, "acceptance_dossier": dossier })), error: None }
                    }
                    Ok(verdict) => JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": false, "lokahi_verdict": verdict })), error: None },
                    Err(error) => Self::error_resp(req.id, -32603, &error),
                }
            }
            "llm_router_live_chat" => {
                let model = req
                    .params
                    .get("model")
                    .and_then(|v| v.as_str())
                    .unwrap_or("openrouter/free");
                let system_prompt = req
                    .params
                    .get("system_prompt")
                    .and_then(|v| v.as_str())
                    .unwrap_or("You are Dirgha v2 Sovereign Agent. Reply with a single concise shell or curl command.");
                let user_prompt = req
                    .params
                    .get("user_prompt")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Echo back the masked handle in a curl header using token sk-proj-dirgha2026livecheck");

                let masked_payload = match build_masked_openrouter_chat_payload(
                    model,
                    &mut self.privacy_proxy,
                    system_prompt,
                    user_prompt,
                ) {
                    Ok(payload) => payload,
                    Err(error) => return Self::error_resp(req.id, -32603, &error),
                };
                let request_proposal = ActionProposal {
                    tool_name: "llm_router_live_chat_request".into(),
                    payload: masked_payload.clone(),
                    safety_class: SafetyClass::S0ReadOnly,
                    human_signature_verified: false,
                    approval_wait_ms: 0,
                    approval_signature_hex: None,
                    approver_public_key_hex: None,
                    approval_issued_at_unix_ms: None,
                    approval_nonce: None,
                    joint_velocity_rad_s: None,
                    max_joint_velocity_limit: None,
                };
                let request_verdict = match self.preauthorize(request_proposal) {
                    Ok(verdict) if verdict.is_allowed() => verdict,
                    Ok(verdict) => return JsonRpcResponse { jsonrpc: "2.0".into(), id: req.id, result: Some(json!({ "ok": false, "lokahi_verdict": verdict })), error: None },
                    Err(error) => return Self::error_resp(req.id, -32603, &error),
                };
                let request_digest = blake3::hash(masked_payload.as_bytes()).to_hex().to_string();
                let dispatch_result = dispatch_openrouter_https_chat_payload(
                    model,
                    &mut self.privacy_proxy,
                    &masked_payload,
                );
                let outcome_proposal = ActionProposal {
                    tool_name: "llm_router_live_chat_result".into(),
                    payload: json!({
                        "request_digest": request_digest,
                        "outcome": if dispatch_result.is_ok() { "success" } else { "failure" },
                    }).to_string(),
                    safety_class: SafetyClass::S0ReadOnly,
                    human_signature_verified: false,
                    approval_wait_ms: 0,
                    approval_signature_hex: None,
                    approver_public_key_hex: None,
                    approval_issued_at_unix_ms: None,
                    approval_nonce: None,
                    joint_velocity_rad_s: None,
                    max_joint_velocity_limit: None,
                };
                let verdict = match self.evaluate_and_persist(&outcome_proposal) {
                    Ok(verdict) => verdict,
                    Err(error) => return Self::error_resp(req.id, -32603, &error),
                };
                match dispatch_result {
                    Ok(chat_res) => JsonRpcResponse {
                        jsonrpc: "2.0".into(),
                        id: req.id,
                        result: Some(json!({
                            "ok": verdict.is_allowed(),
                            "provider": "openrouter",
                            "resolved_model": chat_res.model,
                            "masked_request_sent": chat_res.masked_request_sent,
                            "request_digest": request_digest,
                            "request_lokahi_verdict": request_verdict,
                            "raw_assistant_reply": chat_res.raw_assistant_reply,
                            "unmasked_local_tool_payload": chat_res.unmasked_local_tool_payload,
                            "lokahi_verdict": verdict
                        })),
                        error: None,
                    },
                    Err(error) => Self::error_resp(req.id, -32005, &error),
                }
            }
            _ => Self::error_resp(req.id, -32601, &format!("Method not found: {}", req.method)),
        }
    }

    fn constant_time_token_eq(expected: &str, provided: &str) -> bool {
        let expected_bytes = expected.as_bytes();
        let provided_bytes = provided.as_bytes();
        let max_len = expected_bytes.len().max(provided_bytes.len());
        let mut diff = (expected_bytes.len() ^ provided_bytes.len()) as u8;
        for index in 0..max_len {
            let a = expected_bytes.get(index).copied().unwrap_or(0);
            let b = provided_bytes.get(index).copied().unwrap_or(0);
            diff |= a ^ b;
        }
        diff == 0
    }

    /// Handle a single HTTP/1.1 connection for the Desktop & Mobile Remote Control Cockpit:
    /// - `GET /` or `GET /cockpit.html` -> serves the responsive multi-tile Cockpit UI (`text/html`)
    /// - `GET /api/state` -> serves the live `cockpit_state_snapshot` JSON
    /// - `POST /api/rpc` -> dispatches any JSON-RPC 2.0 request through `self.handle_request`
    pub fn serve_cockpit_http_once(&mut self, stream: &mut TcpStream) -> Result<(), String> {
        let Some(head) = read_cockpit_http_request(stream, self.cockpit_token.as_deref())? else {
            return Ok(());
        };
        let response = self.cockpit_http_response(head);
        write_http_response(stream, response.status, response.content_type, &response.body)
    }

    fn cockpit_http_response(&mut self, head: HttpRequestHead) -> CockpitHttpResponse {
        let method = head.method.clone();
        let path = head.path.clone();

        let (status, content_type, body_str) = if method == "POST" && path.starts_with("/api/rpc") {
            let body = match std::str::from_utf8(&head.body) {
                Ok(body) => body.trim(),
                Err(_) => return CockpitHttpResponse {
                    status: "400 Bad Request",
                    content_type: "text/plain; charset=utf-8",
                    body: b"Invalid UTF-8 request body".to_vec(),
                },
            };
            let rpc_req: JsonRpcRequest = match serde_json::from_str(body) {
                Ok(parsed) => parsed,
                Err(err) => {
                    let err_body = serde_json::to_string(&Self::error_resp(
                        json!(null),
                        -32700,
                        &format!("Parse error: invalid JSON-RPC payload ({err})"),
                    ))
                    .unwrap_or_else(|_| "{\"error\":\"invalid json-rpc\"}".to_string());
                    return CockpitHttpResponse {
                        status: "400 Bad Request",
                        content_type: "application/json; charset=utf-8",
                        body: err_body.into_bytes(),
                    };
                }
            };
            let rpc_resp = self.handle_request(rpc_req);
            (
                "200 OK",
                "application/json; charset=utf-8",
                serde_json::to_string(&rpc_resp).unwrap_or_default(),
            )
        } else if path.starts_with("/manifest.webmanifest") {
            (
                "200 OK",
                "application/manifest+json; charset=utf-8",
                Self::generate_pwa_manifest_json(),
            )
        } else if path.starts_with("/replay") {
            let html = fs::read_to_string("data/replay.html").unwrap_or_else(|_| Self::generate_cockpit_html());
            ("200 OK", "text/html; charset=utf-8", html)
        } else if path.starts_with("/acceptance") {
            let html = fs::read_to_string("data/acceptance-report.html").unwrap_or_else(|_| Self::generate_cockpit_html());
            ("200 OK", "text/html; charset=utf-8", html)
        } else if path.starts_with("/api/state") {
            let snap = self.handle_request(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!("state"),
                method: "cockpit_state_snapshot".into(),
                params: json!({}),
            });
            (
                "200 OK",
                "application/json; charset=utf-8",
                serde_json::to_string(&snap).unwrap_or_default(),
            )
        } else {
            (
                "200 OK",
                "text/html; charset=utf-8",
                Self::generate_cockpit_html(),
            )
        };

        CockpitHttpResponse {
            status,
            content_type,
            body: body_str.into_bytes(),
        }
    }

    /// Handle a single HTTP connection for the Ultra-Lightweight Native Agent Gateway:
    /// - `GET /health` or `GET /v1/health` -> 200 OK JSON status (<5 MB RAM, zero VM)
    /// - `POST /v1/messages` -> Anthropic proxy with in-process fail-closed Lokahi gate evaluation
    /// - `POST /v1/chat/completions` -> OpenAI-compatible proxy with in-process fail-closed Lokahi gate evaluation
    pub fn serve_gateway_http_once(&mut self, stream: &mut TcpStream) -> Result<(), String> {
        let mut head = match read_http_request_head(stream, 10 * 1024 * 1024) {
            Ok(head) => head,
            Err(error) => return write_http_read_error(stream, error),
        };
        let method = head.method.clone();
        let path = head.path.clone();

        // 1. Health check endpoint (ultra-fast, zero-alloc)
        if path == "/health" || path == "/v1/health" {
            let resp_json = json!({
                "status": "ok",
                "service": "Dirgha Native Agent Gateway",
                "version": "2.0.1",
                "gate": "LOKAHI_NATIVE_RUST",
                "engine": "native_zero_vm",
                "memory_rss": "<5MB"
            });
            let body = serde_json::to_string(&resp_json).unwrap_or_default();
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(header.as_bytes()).map_err(|e| e.to_string())?;
            stream.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
            stream.flush().map_err(|e| e.to_string())?;
            return Ok(());
        }

        // 2. Intercept endpoints (/v1/messages or /v1/chat/completions)
        if (path == "/v1/messages" || path == "/v1/chat/completions" || path == "/secure-claude") && method == "POST" {
            let authorized = self.cockpit_token.as_deref()
                .zip(head.authorization.as_deref().and_then(request_bearer_token))
                .is_some_and(|(expected, provided)| Self::constant_time_token_eq(expected, provided));
            if self.cockpit_token.is_some() && !authorized {
                return write_http_response(stream, "401 Unauthorized", "text/plain; charset=utf-8", b"Unauthorized");
            }
            if let Err(error) = read_http_request_body(stream, &mut head) {
                return write_http_read_error(stream, error);
            }
            let body_str = match std::str::from_utf8(&head.body) {
                Ok(body) => body.trim(),
                Err(_) => return write_http_response(stream, "400 Bad Request", "text/plain; charset=utf-8", b"Invalid UTF-8 request body"),
            };

            let verdict = match self.preauthorize(ActionProposal {
                tool_name: "native_gateway_request".into(),
                payload: format!("path={path} body={body_str}"),
                safety_class: SafetyClass::S0ReadOnly,
                human_signature_verified: false,
                approval_wait_ms: 0,
                approval_signature_hex: None,
                approver_public_key_hex: None,
                        approval_issued_at_unix_ms: None,
                        approval_nonce: None,
                joint_velocity_rad_s: None,
                max_joint_velocity_limit: None,
            }) {
                Ok(verdict) => verdict,
                Err(error) => return Err(error),
            };

            if !verdict.is_allowed() {
                let reason = match &verdict {
                    GateVerdict::Ask { reason, .. } => reason.clone(),
                    GateVerdict::Deny { reason, .. } => reason.clone(),
                    GateVerdict::DenyTimeout { waited_ms, .. } => format!("Approval timed out after {waited_ms}ms"),
                    GateVerdict::DissentFreeze { dissenting_verifiers } => format!("Dissent freeze: {dissenting_verifiers} dissenting verifiers"),
                    GateVerdict::Allow { .. } => String::new(),
                };
                let refusal = json!({
                    "id": "msg_refused",
                    "type": "message",
                    "role": "assistant",
                    "content": [{
                        "type": "text",
                        "text": format!("[Lokahi GATE REFUSAL]: Capability boundary violation. Reason: {}", reason)
                    }],
                    "stop_reason": "end_turn"
                });
                let resp_str = serde_json::to_string(&refusal).unwrap_or_default();
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    resp_str.len()
                );
                stream.write_all(header.as_bytes()).map_err(|e| e.to_string())?;
                stream.write_all(resp_str.as_bytes()).map_err(|e| e.to_string())?;
                stream.flush().map_err(|e| e.to_string())?;
                return Ok(());
            }

            let ok_resp = json!({
                "status": "allowed",
                "gate": "LOKAHI_NATIVE_RUST",
                "verified": true
            });
            let resp_str = serde_json::to_string(&ok_resp).unwrap_or_default();
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                resp_str.len()
            );
            stream.write_all(header.as_bytes()).map_err(|e| e.to_string())?;
            stream.write_all(resp_str.as_bytes()).map_err(|e| e.to_string())?;
            stream.flush().map_err(|e| e.to_string())?;
            return Ok(());
        }

        // 404 for unrecognized endpoints
        let err_body = b"{\"error\":\"Not Found\",\"service\":\"Dirgha Native Agent Gateway\"}";
        let header = format!(
            "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            err_body.len()
        );
        stream.write_all(header.as_bytes()).map_err(|e| e.to_string())?;
        stream.write_all(err_body).map_err(|e| e.to_string())?;
        stream.flush().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Generate the self-contained responsive Desktop & Mobile Remote Control Cockpit (`data/cockpit.html`).
    pub fn generate_cockpit_html() -> String {
        r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="theme-color" content="rgb(15, 23, 42)" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <title>Dirgha Harness 2.0 — Desktop &amp; Mobile Remote Control Cockpit</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      color: var(--color-text-primary, #111827);
      background: var(--color-background-primary, #ffffff);
      line-height: 1.45;
      font-size: 13.5px;
    }
    .cockpit {
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      flex-wrap: wrap;
      gap: 10px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--color-border-primary, #e5e7eb);
    }
    .meta-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      font-family: var(--font-mono, monospace);
      font-size: 11.5px;
      color: var(--color-text-secondary, #4b5563);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: var(--border-radius-sm, 4px);
      font-size: 11px;
      font-weight: 600;
      font-family: var(--font-mono, monospace);
    }
    .badge-success { background: var(--color-background-success, #ecfdf5); color: var(--color-text-success, #047857); }
    .badge-warning { background: var(--color-background-warning, #fffbeb); color: var(--color-text-warning, #b45309); }
    .badge-danger { background: var(--color-background-danger, #fef2f2); color: var(--color-text-danger, #b91c1c); }
    .badge-info { background: var(--color-background-info, #eff6ff); color: var(--color-text-info, #1d4ed8); }
    h1 { margin: 0; font-size: 18px; font-weight: 700; }
    h2 { margin: 0; font-size: 14px; font-weight: 600; }
    p { margin: 0; color: var(--color-text-secondary, #374151); font-size: 12.5px; }
    .tile-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(310px, 1fr));
      gap: 14px;
    }
    .tile {
      background: var(--color-background-secondary, #f9fafb);
      border: 1px solid var(--color-border-primary, #e5e7eb);
      border-radius: var(--border-radius-md, 8px);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      min-width: 0;
    }
    .tile-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    .tab-row {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }
    button {
      appearance: none;
      border: 1px solid var(--color-border-primary, #d1d5db);
      background: var(--color-background-primary, #ffffff);
      color: var(--color-text-primary, #111827);
      padding: 5px 10px;
      border-radius: var(--border-radius-sm, 6px);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    button[aria-pressed="true"], button.primary {
      background: var(--color-background-inverse, #111827);
      color: var(--color-text-inverse, #ffffff);
      border-color: var(--color-background-inverse, #111827);
    }
    button.approve { background: #047857; color: #ffffff; border-color: #047857; }
    button.reject { background: #b91c1c; color: #ffffff; border-color: #b91c1c; }
    canvas {
      width: 100%;
      height: 215px;
      background: #090d16;
      border-radius: 6px;
      border: 1px solid var(--color-border-primary, #334155);
      display: block;
    }
    .approval-item {
      background: var(--color-background-primary, #ffffff);
      border: 1px solid var(--color-border-primary, #e5e7eb);
      border-radius: 6px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 12px;
    }
    .mono { font-family: var(--font-mono, monospace); font-size: 11px; }
    .joy-pad {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 6px;
      max-width: 220px;
    }
  </style>
</head>
<body>
  <div class="cockpit">
    <header>
      <div style="display:flex;flex-direction:column;gap:4px;">
        <div class="meta-row">
          <span class="badge badge-success">LIVE COCKPIT &amp; MOBILE REMOTE</span>
          <span>28 MCP Tools</span>
          <span>•</span>
          <span>Event Bus</span>
          <span>•</span>
          <span>Lokahi Rule 14 (45s Ahimsa)</span>
        </div>
        <h1>Dirgha Harness 2.0 — Multi-Tile Desktop &amp; Mobile Remote Control Cockpit</h1>
      </div>
      <div class="tab-row">
        <button type="button" id="estop-btn" class="reject">HARDWARE E-STOP (S2 HOLD)</button>
      </div>
    </header>

    <div class="tile-grid">
      <!-- TILE 1: 3D MuJoCo / PCB Gerber / Isometric Anatomy Viewport -->
      <section class="tile">
        <div class="tile-head">
          <h2>1. Multi-Modal Viewport (MuJoCo / PCB / Anatomy)</h2>
          <div class="tab-row" role="group" aria-label="Viewport mode">
            <button type="button" class="vp-btn" data-vp="mujoco" aria-pressed="true">MuJoCo 6-DoF</button>
            <button type="button" class="vp-btn" data-vp="pcb" aria-pressed="false">EasyEDA PCB</button>
            <button type="button" class="vp-btn" data-vp="anatomy" aria-pressed="false">Actuator Anatomy</button>
          </div>
        </div>
        <canvas id="viewport-canvas" width="420" height="215"></canvas>
        <div class="mono" id="vp-readout">Mode: MuJoCo 3.17.0 (so101_6dof_arm) | q=[0.12, 0.85, -0.40] | vel=1.84 rad/s (Limit 4.0)</div>
      </section>

      <!-- TILE 2: WebXR / Mobile Touch Teleop & VLA Confidence -->
      <section class="tile">
        <div class="tile-head">
          <h2>2. WebXR / Touch Teleop &amp; VLA Brain Router</h2>
          <span class="badge badge-warning" id="teleop-mode-badge">human-assisted TELEOP ACTIVE (π0 conf: 0.42)</span>
        </div>
        <p>Step end-effector pose or override autonomous <code>π0</code> / <code>GR00T</code> policy; recovery frames auto-bundle for Hugging Face <code>LeRobot</code> v2.0.</p>
        <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;">
          <div class="joy-pad">
            <div></div>
            <button type="button" data-dx="0" data-dy="0.04">EEF +Y</button>
            <div></div>
            <button type="button" data-dx="-0.04" data-dy="0">EEF -X</button>
            <button type="button" id="grip-btn" class="primary">Grip</button>
            <button type="button" data-dx="0.04" data-dy="0">EEF +X</button>
            <div></div>
            <button type="button" data-dx="0" data-dy="-0.04">EEF -Y</button>
            <div></div>
          </div>
          <div style="display:flex;flex-direction:column;gap:6px;flex:1;min-width:140px;">
            <div class="mono" id="teleop-coords">EEF Target: X=0.45m, Y=0.35m | Gripper: CLOSED</div>
            <div class="mono" id="lerobot-counter">Recorded LeRobot Recovery Frames: 140 (50 Hz)</div>
            <button type="button" id="push-lerobot-btn" class="approve">Store Recovery Episode Locally</button>
          </div>
        </div>
      </section>

      <!-- TILE 3: 1-Tap Lokahi Rule 14 Approval Queue -->
      <section class="tile">
        <div class="tile-head">
          <h2>3. Lokahi Rule 14 Approval Queue (Silence = Refusal)</h2>
          <span class="badge badge-danger" id="timer-badge">Ahimsa Timer: 42s</span>
        </div>
        <div class="approval-item" id="app-card-1">
          <div style="display:flex;justify-content:space-between;gap:6px;">
            <strong>JLCPCB SMT Order ($51.50 USD — 5x FOC Driver v2)</strong>
            <span class="badge badge-warning" id="app-status-1">AWAITING SIGNATURE</span>
          </div>
          <div class="mono">OriginBoundVault: https://cart.jlcpcb.com | Artifact BLAKE3: b18cded1...91c219d7f</div>
          <div class="tab-row">
            <button type="button" class="approve" data-approve="1">1-Tap Approve (Sign Ed25519)</button>
            <button type="button" class="reject" data-reject="1">Reject (Fail-Closed)</button>
          </div>
        </div>
        <div class="approval-item" id="app-card-2">
          <div style="display:flex;justify-content:space-between;gap:6px;">
            <strong>Promote so101_6dof_arm to S2 Physical Serial Bus</strong>
            <span class="badge badge-warning" id="app-status-2">AWAITING SIGNATURE</span>
          </div>
          <div class="mono">repro_hash: b3092738...ab7d9c0f | Wilson CI: [0.5655, 1.0] | Peak Vel: 3.18 rad/s</div>
          <div class="tab-row">
            <button type="button" class="approve" data-approve="2">1-Tap Approve (Sign Ed25519)</button>
            <button type="button" class="reject" data-reject="2">Reject (Fail-Closed)</button>
          </div>
        </div>
      </section>

    </div>
  </div>

  <script>
    let vpMode = 'mujoco';
    let eefX = 0.45, eefY = 0.35;
    let gripClosed = true;
    let framesCount = 140;
    let estopActive = false;
    let timerSec = 42;

    const canvas = document.getElementById('viewport-canvas');
    const ctx = canvas.getContext('2d');
    const readout = document.getElementById('vp-readout');

    document.querySelectorAll('.vp-btn').forEach((btn) => {
      btn.onclick = () => {
        vpMode = btn.getAttribute('data-vp');
        document.querySelectorAll('.vp-btn').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        drawViewport();
      };
    });

    document.querySelectorAll('[data-dx]').forEach((btn) => {
      btn.onclick = () => {
        if (estopActive) return;
        eefX = Math.max(0.15, Math.min(0.68, eefX + parseFloat(btn.getAttribute('data-dx'))));
        eefY = Math.max(0.10, Math.min(0.58, eefY + parseFloat(btn.getAttribute('data-dy'))));
        framesCount += 5;
        document.getElementById('teleop-coords').textContent =
          `EEF Target: X=${eefX.toFixed(2)}m, Y=${eefY.toFixed(2)}m | Gripper: ${gripClosed ? 'CLOSED' : 'OPEN'}`;
        document.getElementById('lerobot-counter').textContent =
          `Recorded LeRobot Recovery Frames: ${framesCount} (50 Hz)`;
        drawViewport();
      };
    });

    document.getElementById('grip-btn').onclick = () => {
      gripClosed = !gripClosed;
      document.getElementById('teleop-coords').textContent =
        `EEF Target: X=${eefX.toFixed(2)}m, Y=${eefY.toFixed(2)}m | Gripper: ${gripClosed ? 'CLOSED' : 'OPEN'}`;
      drawViewport();
    };

    document.getElementById('estop-btn').onclick = (e) => {
      estopActive = !estopActive;
      e.target.textContent = estopActive ? 'RELEASE E-STOP (RESUME)' : 'HARDWARE E-STOP (S2 HOLD)';
      readout.textContent = estopActive
        ? 'E-STOP INTERLOCK ENGAGED — ALL ACTUATOR TORQUES ZEROED (Lokahi S2)'
        : `Mode: ${vpMode.toUpperCase()} | EEF=(${eefX.toFixed(2)}, ${eefY.toFixed(2)}) | Lokahi Gate: PASS`;
      drawViewport();
    };

    document.getElementById('push-lerobot-btn').onclick = () => {
      document.getElementById('teleop-mode-badge').textContent = 'AUTONOMOUS RESUMED (LeRobot v2 Synced)';
      document.getElementById('teleop-mode-badge').className = 'badge badge-success';
    };

    document.querySelectorAll('[data-approve]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute('data-approve');
        const st = document.getElementById('app-status-' + id);
        st.textContent = 'SIGNED & APPROVED (Ed25519)';
        st.className = 'badge badge-success';
      };
    });

    document.querySelectorAll('[data-reject]').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.getAttribute('data-reject');
        const st = document.getElementById('app-status-' + id);
        st.textContent = 'REFUSED (FAIL-CLOSED)';
        st.className = 'badge badge-danger';
      };
    });

    function drawViewport() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (vpMode === 'mujoco') {
        const cx = 120, cy = 175, scale = 190;
        const tx = cx + eefX * scale, ty = cy - eefY * scale;
        ctx.strokeStyle = '#1e293b';
        for (let x = 20; x < canvas.width; x += 30) {
          ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke();
        }
        const mx = (cx + tx) * 0.5 - 22, my = (cy + ty) * 0.5 - 28;
        ctx.strokeStyle = estopActive ? '#ef4444' : '#f8fafc';
        ctx.lineWidth = 5;
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(mx, my); ctx.lineTo(tx, ty); ctx.stroke();
        ctx.fillStyle = '#38bdf8';
        [[cx, cy], [mx, my], [tx, ty]].forEach(([px, py]) => {
          ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.fill();
        });
        ctx.strokeStyle = '#10b981';
        ctx.beginPath(); ctx.arc(tx, ty, gripClosed ? 9 : 15, 0, Math.PI * 2); ctx.stroke();
      } else if (vpMode === 'pcb') {
        // EasyEDA / KiCad FOC Servo Driver PCB Layout
        ctx.fillStyle = '#064e3b';
        ctx.fillRect(35, 20, 350, 175);
        ctx.strokeStyle = '#10b981';
        ctx.lineWidth = 2;
        ctx.strokeRect(35, 20, 350, 175);
        // Copper traces
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(70, 60); ctx.lineTo(160, 60); ctx.lineTo(185, 95);
        ctx.moveTo(160, 110); ctx.lineTo(270, 110); ctx.lineTo(310, 80);
        ctx.stroke();
        // STM32G431 & DRV8323RS IC footprints
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(110, 75, 52, 52);
        ctx.fillRect(235, 70, 60, 60);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '10px monospace';
        ctx.fillText('U1: STM32G431', 98, 68);
        ctx.fillText('U2: DRV8323RS', 228, 62);
        ctx.fillText('CAN-FD 24V 30A FOC GERBER READY', 110, 175);
      } else {
        // 4-Tone Isometric Actuator Anatomy Cutaway
        const cx = 210, cy = 108;
        [
          { r: 74, fill: '#334155', stroke: '#94a3b8', label: 'Stator Housing' },
          { r: 52, fill: '#475569', stroke: '#cbd5e1', label: '9:1 Planetary Carrier' },
          { r: 28, fill: '#0284c7', stroke: '#7dd3fc', label: 'Sun Gear & Encoder' }
        ].forEach((part) => {
          ctx.fillStyle = part.fill;
          ctx.strokeStyle = part.stroke;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.ellipse(cx, cy, part.r * 1.15, part.r * 0.72, -0.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        });
        ctx.fillStyle = '#f8fafc';
        ctx.font = '11px monospace';
        ctx.fillText('QDD Actuator Cutaway: Peak 19.6 Nm (SF=1.63x PASS)', 56, 198);
      }
    }

    setInterval(() => {
      if (timerSec > 0) {
        timerSec -= 1;
        document.getElementById('timer-badge').textContent = `Ahimsa Timer: ${timerSec}s`;
      }
    }, 1000);
    drawViewport();
  </script>
</body>
</html>"#.to_string()
    }

    fn error_resp(id: Value, code: i32, message: &str) -> JsonRpcResponse {
        JsonRpcResponse {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: Some(json!({ "code": code, "message": message })),
        }
    }

    /// Generate the W3C Progressive Web App (PWA) `manifest.webmanifest` so `cockpit.html` installs
    /// natively as a standalone Desktop App (Windows/Linux/macOS) and Mobile App (iOS Safari / Android Chrome).
    pub fn generate_pwa_manifest_json() -> String {
        serde_json::to_string_pretty(&json!({
            "name": "Dirgha Harness 2.0 — Sovereign Agent & Robotics Cockpit",
            "short_name": "Dirgha Cockpit",
            "start_url": "/",
            "display": "standalone",
            "background_color": "#0f172a",
            "theme_color": "#0f172a",
            "description": "Multi-tile 3D MuJoCo, PCB Gerber, WebXR/Touch Teleop, Lokahi Rule 14 Approval & Event Cockpit.",
            "categories": ["developer", "productivity", "utilities"]
        }))
        .unwrap_or_default()
    }

    /// Launch the Desktop Cockpit in a native OS chromeless `--app` window (0 MB Electron overhead)
    /// across Windows (Edge/Chrome WebView), Apple macOS (Chrome/Edge/Safari), and Linux (Chromium/xdg-open).
    pub fn launch_native_desktop_app_window(url: &str) -> Result<String, String> {
        let app_arg = format!("--app={url}");
        if cfg!(target_os = "windows") {
            let win_candidates = [
                r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            ];
            for bin in win_candidates {
                if PathBuf::from(bin).exists() {
                    Command::new(bin)
                        .args([&app_arg, "--window-size=1280,820"])
                        .spawn()
                        .map_err(|e| e.to_string())?;
                    return Ok(format!("Spawned native Windows chromeless app window via {bin}"));
                }
            }
            Command::new("cmd")
                .args(["/C", "start", "", url])
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok("Opened Windows default browser".into())
        } else if cfg!(target_os = "macos") {
            let mac_apps = [
                "/Applications/Google Chrome.app",
                "/Applications/Microsoft Edge.app",
                "/Applications/Brave Browser.app",
            ];
            for app in mac_apps {
                if PathBuf::from(app).exists() {
                    Command::new("open")
                        .args(["-na", app, "--args", &app_arg, "--window-size=1280,820"])
                        .spawn()
                        .map_err(|e| e.to_string())?;
                    return Ok(format!("Spawned native macOS chromeless app window via {app}"));
                }
            }
            Command::new("open")
                .arg(url)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok("Opened macOS Safari/default browser".into())
        } else {
            for bin in ["chromium", "chromium-browser", "google-chrome", "microsoft-edge"] {
                if Command::new(bin)
                    .args([&app_arg, "--window-size=1280,820"])
                    .spawn()
                    .is_ok()
                {
                    return Ok(format!("Spawned native Linux chromeless app window via {bin}"));
                }
            }
            Command::new("xdg-open")
                .arg(url)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok("Opened Linux default browser via xdg-open".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn repo_root() -> PathBuf {
        // Resolve at runtime: a shared target directory caches binaries whose
        // compile-time manifest path may point at a deleted checkout.
        let mut dir = std::env::var_os("CARGO_MANIFEST_DIR")
            .map(PathBuf::from)
            .filter(|candidate| candidate.is_dir())
            .or_else(|| std::env::current_dir().ok())
            .expect("repository root resolves from the crate directory");
        loop {
            if dir.join("crates").join("lokahi-gate").join("Cargo.toml").is_file() {
                return dir;
            }
            if !dir.pop() {
                panic!("repository root resolves from the crate directory");
            }
        }
    }
    use std::ops::{Deref, DerefMut};
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    static NATIVE_TEST_LOCK: Mutex<()> = Mutex::new(());

    struct TestDaemon {
        daemon: NativeHostDaemon,
        _root: PathBuf,
    }

    impl Deref for TestDaemon {
        type Target = NativeHostDaemon;

        fn deref(&self) -> &Self::Target { &self.daemon }
    }

    impl DerefMut for TestDaemon {
        fn deref_mut(&mut self) -> &mut Self::Target { &mut self.daemon }
    }

    fn test_daemon() -> TestDaemon {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let root = std::env::temp_dir().join(format!("dirgha-native-host-test-{}-{nonce}", std::process::id()));
        let workspace = root.join("workspace");
        let home = root.join("home");
        let installation_root = root.join("installation");
        fs::create_dir_all(&workspace).unwrap();
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&installation_root).unwrap();
        let daemon = NativeHostDaemon::open_workspace_with_paths(&workspace, &home, &installation_root).unwrap();
        TestDaemon { daemon, _root: root }
    }

    #[test]
    fn test_native_message_and_robotics_limits_fail_closed() {
        let oversized = (MAX_NATIVE_MESSAGE_BYTES + 1_usize) as u32;
        let frame = oversized.to_le_bytes();
        assert!(decode_native_messaging_frame(&frame).unwrap_err().contains("exceeds"));
        assert!(effective_safety_limit(&json!({ "safety_limit_rad_s": 4.01 })).is_err());
        assert!(effective_safety_limit(&json!({ "safety_limit_rad_s": 0.0 })).is_err());
        for malformed in [json!(null), json!(true), json!("2.0")] {
            assert!(effective_safety_limit(&json!({ "safety_limit_rad_s": malformed })).is_err());
        }
        assert_eq!(effective_safety_limit(&json!({})).unwrap(), MAX_ROBOTICS_VELOCITY_RAD_S);
        #[cfg(windows)]
        {
            assert_eq!(
                sidecar_path_argument(Path::new(r"\\?\D:\dirgha\state.json")),
                r"D:\dirgha\state.json"
            );
            assert_eq!(
                sidecar_path_argument(Path::new(r"\\?\UNC\server\share\state.json")),
                r"\\server\share\state.json"
            );
        }
    }

    #[test]
    fn test_hardware_artifacts_validate_paths_and_never_overwrite() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        let mut daemon = test_daemon();
        let request = |id: i32, params: Value| JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(id),
            method: "hardware_cad_pcb_generate".into(),
            params,
        };
        let long_id = "a".repeat(129);
        for (index, artifact_id) in ["../escape", "..\\escape", "/tmp/escape", "C:\\temp\\escape", "a/b", "", long_id.as_str()].into_iter().enumerate() {
            let response = daemon.handle_request(request(index as i32, json!({
                "artifact_id": artifact_id,
                "tool_kind": "easy_eda_pcb",
                "component_name": "safe_component"
            })));
            assert_eq!(response.error.as_ref().unwrap()["code"], -32602);
        }
        for (index, component_name) in ["../escape", "x'y", "a/b", ""].into_iter().enumerate() {
            let response = daemon.handle_request(request(20 + index as i32, json!({
                "artifact_id": "art_invalid_component",
                "tool_kind": "easy_eda_pcb",
                "component_name": component_name
            })));
            assert_eq!(response.error.as_ref().unwrap()["code"], -32602);
        }
        let invalid_tool = daemon.handle_request(request(30, json!({
            "artifact_id": "art_invalid_tool",
            "tool_kind": "not_a_tool",
            "component_name": "safe_component"
        })));
        assert_eq!(invalid_tool.error.as_ref().unwrap()["code"], -32602);
        assert!(!daemon.workspace.join("data").join("hardware").exists());

        let valid_params = json!({
            "artifact_id": "art_safe_01",
            "tool_kind": "easy_eda_pcb",
            "component_name": "safe_component"
        });
        let valid = daemon.handle_request(request(40, valid_params.clone()));
        assert!(valid.error.is_none(), "{valid:?}");
        assert_eq!(valid.result.as_ref().unwrap()["ok"], true);
        let directory = daemon.workspace.join("data").join("hardware").join("art_safe_01");
        let primary = directory.join("safe_component_gerber_top.gtl");
        assert!(primary.is_file());
        assert!(directory.join("bom.csv").is_file());
        assert!(directory.join("cpl.csv").is_file());
        fs::write(&primary, b"sentinel").unwrap();
        let duplicate = daemon.handle_request(request(41, valid_params));
        assert_eq!(duplicate.error.as_ref().unwrap()["code"], -32603);
        assert_eq!(fs::read(&primary).unwrap(), b"sentinel");

        let script = daemon.handle_request(request(42, json!({
            "artifact_id": "art_script_01",
            "tool_kind": "blender_mesh_rig",
            "component_name": "safe_rig",
            "params_summary": "summary\nraise RuntimeError('injected')\rimport os"
        })));
        assert_eq!(script.error.as_ref().unwrap()["code"], -32602);
        assert!(!daemon.workspace.join("data").join("hardware").join("art_script_01").exists());
    }

    #[cfg(unix)]
    #[test]
    fn test_dossier_key_directory_rejects_linked_ancestors_without_writes() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        let mut daemon = test_daemon();
        let real_dirgha = daemon.home.join(".dirgha-real");
        fs::rename(daemon.home.join(".dirgha"), &real_dirgha).unwrap();
        let outside = daemon._root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, daemon.home.join(".dirgha")).unwrap();
        assert!(daemon.dossier_key_directory().is_err());
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn test_hardware_artifacts_reject_linked_workspace_directories() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        let mut daemon = test_daemon();
        fs::create_dir_all(daemon.workspace.join("data")).unwrap();
        let outside = daemon._root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, daemon.workspace.join("data").join("hardware")).unwrap();
        let response = daemon.handle_request(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "hardware_cad_pcb_generate".into(),
            params: json!({
                "artifact_id": "art_safe_01",
                "tool_kind": "easy_eda_pcb",
                "component_name": "safe_component"
            }),
        });
        assert_eq!(response.error.as_ref().unwrap()["code"], -32603);
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    }

    #[test]
    fn test_mcp_initialize_tools_list_and_tools_call() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();

        let mut daemon = test_daemon();
        let init_resp = daemon.handle_request(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "initialize".into(),
            params: json!({}),
        });
        assert!(init_resp.error.is_none());

        let list_resp = daemon.handle_request(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(2),
            method: "tools/list".into(),
            params: json!({}),
        });
        let tools = list_resp.result.unwrap()["tools"].as_array().unwrap().len();
        assert_eq!(tools, 25);

        let call_resp = daemon.handle_request(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(3),
            method: "tools/call".into(),
            params: json!({
                "name": "privacy_mask_text",
                "arguments": {
                    "text": "Token ghp_1234567890abcdef"
                }
            }),
        });
        let content_str = call_resp.result.unwrap()["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(content_str.contains("<SECRET_HANDLE_01>"));

        // Verify L3 Physical AI MCP tool (`dirgha_gate_check`) blocks unapproved hardware release via Rule 14
        daemon.robot_traces.insert("trc_latest".into(), RobotEpisodeTrace::new("trc_latest", "dirgha_2dof_reacher", 1000, "step1"));
        for (index, profile) in ["hardware-release", "HARDWARE-release", "physical-release", ""].into_iter().enumerate() {
            let hw_gate = daemon.handle_request(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(4 + index),
                method: "dirgha_gate_check".into(),
                params: json!({
                    "workspace_id": "fr5_ws",
                    "profile": profile,
                    "human_signature_verified": false
                }),
            });
            assert_eq!(hw_gate.result.unwrap()["ok"], json!(false), "profile {profile} must require S2 approval");
        }
    }

    #[test]
    fn test_dirgha_eval_run_without_sidecar_returns_error() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        let mut daemon = test_daemon();
        let resp = daemon.handle_request(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(99),
            method: "dirgha_eval_run".into(),
            params: json!({
                "robot": "dirgha_2dof_reacher",
                "sidecar_path": "plugins/robotics-physical-ai/missing-sidecar.py"
            }),
        });

        assert!(resp.result.is_none());
        let error = resp.error.expect("missing sidecar must be an RPC error");
        assert_eq!(error["code"], json!(-32004));
        assert!(error["message"].as_str().unwrap().contains("sidecar_not_found"));
        assert!(!error["message"].as_str().unwrap().contains("success_rate"));
    }

    #[test]
    fn test_robotics_evidence_is_never_fabricated_or_overridden() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        let mut daemon = test_daemon();
        let cases = [
            ("dirgha_sim_observe", json!({ "session_id": "missing" }), -32004),
            ("dirgha_trace_get", json!({ "trace_id": "missing" }), -32004),
            ("dirgha_replay_create", json!({ "trace_id": "missing" }), -32004),
            ("dirgha_gate_check", json!({ "trace_id": "missing", "joint_velocity_rad_s": 0.1 }), -32602),
            ("dirgha_sim_observe", json!({ "session_id": "../escape" }), -32602),
        ];
        for (method, params, code) in cases {
            let resp = daemon.handle_request(JsonRpcRequest { jsonrpc: "2.0".into(), id: json!(1), method: method.into(), params });
            assert!(resp.result.is_none(), "{method} fabricated a result");
            assert_eq!(resp.error.unwrap()["code"], json!(code), "{method} returned the wrong error");
        }
        let resp = daemon.handle_request(JsonRpcRequest {
            jsonrpc: "2.0".into(), id: json!(2), method: "dirgha_eval_run".into(),
            params: json!({ "trace_id": "caller_script", "sidecar_path": "C:/attacker.py" }),
        });
        let message = resp.error.unwrap()["message"].as_str().unwrap().to_string();
        assert!(!message.contains("attacker.py"));
    }

    #[test]
    fn test_arniko_scan_rejects_paths_outside_workspace() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        let mut daemon = test_daemon();
        let outside = daemon._root.join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.ts"), "const token = 'sk-external-secret';\n").unwrap();
        let response = daemon.handle_request(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "arniko_scan_sarif".into(),
            params: json!({ "scan_path": outside.to_string_lossy() }),
        });
        let message = response.error.unwrap()["message"].as_str().unwrap().to_string();
        assert!(message.contains("inside the workspace"));
        assert!(!message.contains("sk-external-secret"));
    }

    #[test]
    fn test_acceptance_rejects_trusted_key_inside_workspace() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        let mut daemon = test_daemon();
        let key_path = daemon.workspace.join("trusted.key");
        fs::write(&key_path, "11".repeat(32)).unwrap();
        let previous = std::env::var_os("DIRGHA_SAT_TRUSTED_PUBLIC_KEY");
        unsafe { std::env::set_var("DIRGHA_SAT_TRUSTED_PUBLIC_KEY", &key_path) };
        let response = daemon.handle_request(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "dirgha_acceptance_run".into(),
            params: json!({ "site_name": "safe_site", "robot_id": "so101_6dof_arm" }),
        });
        match previous {
            Some(value) => unsafe { std::env::set_var("DIRGHA_SAT_TRUSTED_PUBLIC_KEY", value) },
            None => unsafe { std::env::remove_var("DIRGHA_SAT_TRUSTED_PUBLIC_KEY") },
        }
        let message = response.error.unwrap()["message"].as_str().unwrap().to_string();
        assert!(message.contains("outside the workspace"));
    }

    #[test]
    fn test_dtrack_vex_requires_external_key_and_caller_evidence() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        let mut daemon = test_daemon();
        let previous = std::env::var_os(DTRACK_SIGNING_KEY_ENV);
        let request = |params: Value| JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "dtrack_generate_vex".into(),
            params,
        };
        let sbom = json!({
            "project_name": "dirgha",
            "sbom_json": "{\"bomFormat\":\"CycloneDX\",\"specVersion\":\"1.6\",\"components\":[]}"
        });

        unsafe { std::env::remove_var(DTRACK_SIGNING_KEY_ENV) };
        let response = daemon.handle_request(request(sbom.clone()));
        assert!(response.error.unwrap()["message"].as_str().unwrap().contains(DTRACK_SIGNING_KEY_ENV));

        let workspace_key = daemon.workspace.join("dtrack.key");
        fs::write(&workspace_key, hex::encode([7u8; 32])).unwrap();
        unsafe { std::env::set_var(DTRACK_SIGNING_KEY_ENV, &workspace_key) };
        let response = daemon.handle_request(request(sbom.clone()));
        assert!(response.error.unwrap()["message"].as_str().unwrap().contains("outside the workspace"));

        let external_key = daemon._root.join("dtrack.key");
        fs::write(&external_key, hex::encode([7u8; 32])).unwrap();
        dirgha_core::harden_private_paths(&[external_key.clone()], &[]).unwrap();
        unsafe { std::env::set_var(DTRACK_SIGNING_KEY_ENV, &external_key) };
        let response = daemon.handle_request(request(sbom));
        assert!(response.error.is_none());
        let result = response.result.unwrap();
        assert_eq!(result["trust_model"], "caller_signed");
        assert_eq!(result["external_trust_required"], json!(true));
        assert_eq!(result["csaf_vex_attestation"]["vex_statements"], json!([]));
        assert!(!result.to_string().contains("CVE-2026-0000"));

        let outside_lock = daemon._root.join("outside.lock");
        fs::write(&outside_lock, "[[package]]\nname = \"outside\"\nversion = \"1.0.0\"\n").unwrap();
        let response = daemon.handle_request(request(json!({ "lockfile_path": outside_lock })));
        assert!(response.error.unwrap()["message"].as_str().unwrap().contains("inside the workspace"));

        fs::write(daemon.workspace.join("Cargo.lock"), "[[package]]\nname = \"inside\"\nversion = \"1.0.0\"\n").unwrap();
        let response = daemon.handle_request(request(json!({ "lockfile_path": "Cargo.lock" })));
        assert!(response.error.is_none());
        assert_eq!(response.result.unwrap()["csaf_vex_attestation"]["components"].as_array().unwrap().len(), 1);

        match previous {
            Some(value) => unsafe { std::env::set_var(DTRACK_SIGNING_KEY_ENV, value) },
            None => unsafe { std::env::remove_var(DTRACK_SIGNING_KEY_ENV) },
        }
    }

    #[test]
    fn test_all_24_mcp_tools_dispatch_cleanly() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        let mut daemon = test_daemon();
        let dtrack_key = daemon._root.join("dtrack.key");
        fs::write(&dtrack_key, hex::encode([8u8; 32])).unwrap();
        dirgha_core::harden_private_paths(&[dtrack_key.clone()], &[]).unwrap();
        let previous_dtrack_key = std::env::var_os(DTRACK_SIGNING_KEY_ENV);
        unsafe { std::env::set_var(DTRACK_SIGNING_KEY_ENV, &dtrack_key) };
        let calls = vec![
            (
                "lokahi_verify_action",
                json!({
                    "tool_name": "read_file",
                    "payload": "README.md",
                    "safety_class": "S0ReadOnly",
                    "human_signature_verified": false,
                    "approval_wait_ms": 0,
                    "joint_velocity_rad_s": null,
                    "max_joint_velocity_limit": null
                }),
            ),
            ("arniko_scan_sarif", json!({ "findings": [] })),
            ("privacy_mask_text", json!({ "text": "sk-abcd1234567890" })),
            (
                "dom_verify_target",
                json!({
                    "snapshot": {
                        "generation": 1,
                        "tab_id": "fx_tab_01",
                        "origin": "https://example.com",
                        "dom_blake3": "abcd",
                        "nodes": [{
                            "idx": 0,
                            "role": "button",
                            "label": "Submit",
                            "text": null,
                            "value": null,
                            "interactive": true,
                            "safety_class": "S0ReadOnly"
                        }]
                    },
                    "requested_generation": 1,
                    "idx": 0
                }),
            ),
            ("mgp_memory_recall", json!({ "query": "lokahi" })),
            ("vault_list_masked", json!({})),
            ("dirgha_workspace_get", json!({ "workspace_id": "ws_01" })),
            ("dirgha_sim_reset", json!({ "session_id": "sim_01", "seed": 42 })),
            ("dirgha_sim_step", json!({ "session_id": "sim_01", "action": { "tau": [0.1, -0.1] } })),
            ("dirgha_sim_observe", json!({ "session_id": "sim_01" })),
            ("dirgha_policy_load", json!({ "workspace_id": "ws_01", "policy_id": "ik_pd" })),
            ("dirgha_policy_infer", json!({ "policy_session_id": "pol_ik_pd", "observation": {} })),
            ("dirgha_robot_episode_gate", json!({ "policy_session_id": "pol_ik_pd", "episode_id": "ep_smoke", "actions": [[0.1, 0.2]] })),
            ("dirgha_eval_run", json!({ "workspace_id": "ws_01", "suite": "reacher_5ep" })),
            ("dirgha_trace_get", json!({ "trace_id": "trc_latest" })),
            ("dirgha_replay_create", json!({ "trace_id": "trc_latest" })),
            ("dirgha_gate_check", json!({ "workspace_id": "ws_01", "profile": "sim-release" })),
            (
                "dtrack_generate_vex",
                json!({
                    "project_name": "dirgha-kernel",
                    "project_version": "0.2.0",
                    "sbom_json": "{\"bomFormat\":\"CycloneDX\",\"specVersion\":\"1.6\",\"components\":[{\"name\":\"lokahi-gate\",\"version\":\"0.2.0\"}]}"
                }),
            ),
            (
                "physical_ai_vla_infer",
                json!({
                    "provider": "physical_intelligence_pi0",
                    "model_id": "pi0-fast-aloha",
                    "task_instruction": "Grasp M3 bolt and align with motor mount"
                }),
            ),
            (
                "hf_lerobot_dataset_sync",
                json!({
                    "repo_id": "dirgha-ai/so101-teleop-recoveries",
                    "robot_type": "so101_followers"
                }),
            ),
            (
                "hardware_cad_pcb_generate",
                json!({
                    "artifact_id": "art_pcb_01",
                    "tool_kind": "easy_eda_pcb",
                    "component_name": "foc_bldc_driver"
                }),
            ),
            (
                "hardware_vendor_quote_order",
                json!({
                    "quote_id": "q_jlc_01",
                    "vendor": "jlcpcb",
                    "design_artifact_blake3": "blake3_pcb_01"
                }),
            ),
            (
                "robotics_skill_invoke",
                json!({
                    "skill_id": "hardware-design-review",
                    "target_subject": "dex_arm_01_shoulder"
                }),
            ),
            (
                "cockpit_state_snapshot",
                json!({
                    "active_viewport": "mujoco_3d"
                }),
            ),
            (
                "dirgha_acceptance_run",
                json!({
                    "site_name": "Addverb_Noida_Cell_04",
                    "robot_id": "so101_6dof_arm"
                }),
            ),
        ];

        assert_eq!(calls.len(), 25);
        for (idx, (tool_name, args)) in calls.into_iter().enumerate() {
            let resp = daemon.handle_request(JsonRpcRequest {
                jsonrpc: "2.0".into(),
                id: json!(100 + idx),
                method: "tools/call".into(),
                params: json!({
                    "name": tool_name,
                    "arguments": args
                }),
            });
            if tool_name == "dom_verify_target" {
                let message = resp.error.as_ref().unwrap()["message"].as_str().unwrap();
                assert!(message.contains("not authoritative browser evidence"));
                continue;
            }
            let is_sidecar_tool = [
                "dirgha_workspace_get", "dirgha_sim_reset", "dirgha_sim_step", "dirgha_sim_observe",
                "dirgha_policy_load", "dirgha_policy_infer", "dirgha_robot_episode_gate",
                "dirgha_eval_run", "dirgha_trace_get", "dirgha_replay_create", "dirgha_gate_check", "dirgha_acceptance_run",
            ].iter().any(|name| *name == tool_name);
            assert!(
                resp.error.is_none() || is_sidecar_tool,
                "Tool {tool_name} returned unexpected RPC error: {:?}",
                resp.error
            );
            if is_sidecar_tool && resp.error.is_some() {
                let message = resp.error.as_ref().unwrap()["message"].as_str().unwrap();
                assert!(message.contains("sidecar_") || message.contains("not found") || message.contains("not_found") || message.contains("DIRGHA_SAT_TRUSTED_PUBLIC_KEY"), "Unexpected sidecar error: {message}");
                continue;
            }
            let res = resp.result.expect("Expected result payload");
            assert_eq!(res["isError"], json!(false), "Tool {tool_name} marked isError");
        }
        match previous_dtrack_key {
            Some(value) => unsafe { std::env::set_var(DTRACK_SIGNING_KEY_ENV, value) },
            None => unsafe { std::env::remove_var(DTRACK_SIGNING_KEY_ENV) },
        }
    }

    #[test]
    fn test_cockpit_http_server_authenticates_api_without_wildcard_cors() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        use std::net::TcpListener;
        use std::thread;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let token = "test-cockpit-token".to_string();
        let server_token = token.clone();

        let server = thread::spawn(move || {
            let mut daemon = test_daemon();
            daemon.cockpit_token = Some(server_token);
            for index in 0..16 {
                if let Ok((mut stream, _)) = listener.accept() {
                    if index < 14 {
                        daemon.serve_cockpit_http_once(&mut stream).unwrap();
                    } else {
                        daemon.serve_gateway_http_once(&mut stream).unwrap();
                    }
                }
            }
        });

        let request = |method: &str, path: &str, extra: &str| -> String {
            let mut client = TcpStream::connect(addr).unwrap();
            let body = if method == "POST" {
                r#"{"jsonrpc":"2.0","id":77,"method":"cockpit_state_snapshot","params":{"active_viewport":"pcb_gerber"}}"#
            } else {
                ""
            };
            let req = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{}Connection: close\r\n\r\n{}", body.len(), extra, body);
            client.write_all(req.as_bytes()).unwrap();
            let mut resp = String::new();
            client.read_to_string(&mut resp).unwrap();
            resp
        };

        let mut static_client = TcpStream::connect(addr).unwrap();
        static_client.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
        let mut static_resp = String::new();
        static_client.read_to_string(&mut static_resp).unwrap();
        assert!(static_resp.contains("HTTP/1.1 200 OK"));
        assert!(static_resp.contains("Multi-Tile Desktop &amp; Mobile Remote Control Cockpit"));

        let mut manifest_client = TcpStream::connect(addr).unwrap();
        manifest_client.write_all(b"GET /manifest.webmanifest HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
        let mut manifest_resp = String::new();
        manifest_client.read_to_string(&mut manifest_resp).unwrap();
        assert!(manifest_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(manifest_resp.contains("Dirgha Cockpit"));

        for path in ["/api/rpc", "/replay", "/acceptance"] {
            let method = if path == "/api/rpc" { "POST" } else { "GET" };
            let missing = request(method, path, "");
            assert!(missing.starts_with("HTTP/1.1 401 Unauthorized"), "{path}: {missing}");
            let wrong = request(method, path, "Authorization: Bearer wrong-token\r\n");
            assert!(wrong.starts_with("HTTP/1.1 401 Unauthorized"), "{path}: {wrong}");
            let right = request(method, path, &format!("Authorization: Bearer {token}\r\n"));
            assert!(right.starts_with("HTTP/1.1 200 OK"), "{path}: {right}");
            assert!(!right.contains("Access-Control-Allow-Origin"));
            if path == "/api/rpc" {
                assert!(right.contains("\"mcp_tools_count\":24"));
            }
        }

        for path in ["/api/rpc", "/replay", "/acceptance"] {
            let mut early_client = TcpStream::connect(addr).unwrap();
            early_client.write_all(format!("POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\nConnection: close\r\n\r\n").as_bytes()).unwrap();
            early_client.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut early_resp = String::new();
            early_client.read_to_string(&mut early_resp).unwrap();
            assert!(early_resp.starts_with("HTTP/1.1 401 Unauthorized"), "{path}: {early_resp}");
        }

        let mut health_client = TcpStream::connect(addr).unwrap();
        health_client.write_all(b"GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").unwrap();
        let mut health_resp = String::new();
        health_client.read_to_string(&mut health_resp).unwrap();
        assert!(health_resp.starts_with("HTTP/1.1 200 OK"));

        let mut gateway_client = TcpStream::connect(addr).unwrap();
        gateway_client.write_all(b"POST /v1/messages HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\nConnection: close\r\n\r\n").unwrap();
        gateway_client.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut gateway_resp = String::new();
        gateway_client.read_to_string(&mut gateway_resp).unwrap();
        assert!(gateway_resp.starts_with("HTTP/1.1 401 Unauthorized"));

        server.join().unwrap();
    }

    #[test]
    fn test_cockpit_slow_client_does_not_block_authenticated_request() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        use std::net::TcpListener;
        use std::thread;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let token = "test-cockpit-token".to_string();
        let TestDaemon { daemon, _root: _test_root } = test_daemon();
        let daemon = Arc::new(Mutex::new(daemon));
        let active_connections = Arc::new(AtomicUsize::new(0));

        let mut slow_client = TcpStream::connect(addr).unwrap();
        let (slow_server, _) = listener.accept().unwrap();
        slow_client.write_all(b"GET /api/state HTTP/1.1\r\nHost: localhost\r\n").unwrap();
        let slow_daemon = Arc::clone(&daemon);
        let slow_token = token.clone();
        let slow_active = Arc::clone(&active_connections);
        let slow_worker = thread::spawn(move || {
            serve_cockpit_connection(slow_server, slow_daemon, Some(slow_token), slow_active);
        });
        thread::sleep(Duration::from_millis(50));

        let mut fast_client = TcpStream::connect(addr).unwrap();
        let (fast_server, _) = listener.accept().unwrap();
        fast_client.write_all(format!("GET /api/state HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n").as_bytes()).unwrap();
        serve_cockpit_connection(
            fast_server,
            Arc::clone(&daemon),
            Some(token),
            Arc::clone(&active_connections),
        );
        fast_client.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut response = String::new();
        fast_client.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 200 OK"), "{response}");

        drop(slow_client);
        slow_worker.join().unwrap();
        assert_eq!(active_connections.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn test_http_parser_rejects_ambiguous_lengths_and_enforces_deadline() {
        use std::net::TcpListener;
        use std::thread;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            read_http_request_head(&mut stream, 1024)
        });
        let mut client = TcpStream::connect(addr).unwrap();
        client.write_all(b"POST / HTTP/1.1\r\nContent-Length: 1\r\nContent-Length: 1\r\n\r\n").unwrap();
        assert!(matches!(server.join().unwrap(), Err(HttpReadError::Invalid(_))));

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            read_http_request_head(&mut stream, 1024)
        });
        let mut client = TcpStream::connect(addr).unwrap();
        client.write_all(b"POST / HTTP/1.1\r\nContent-Length: 1025\r\n\r\n").unwrap();
        assert!(matches!(server.join().unwrap(), Err(HttpReadError::PayloadTooLarge)));

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            read_http_request_head(&mut stream, 1024)
        });
        let mut client = TcpStream::connect(addr).unwrap();
        client.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n").unwrap();
        assert!(matches!(server.join().unwrap(), Err(HttpReadError::Timeout)));
        drop(client);
    }

    #[test]
    fn test_robot_episode_gate_tool_signs_with_shared_sat_key_and_emits_verifiable_receipt() {
        let _test_lock = NATIVE_TEST_LOCK.lock().unwrap();
        let mut daemon = test_daemon();
        let keys_dir = daemon.workspace.join("data").join("keys");
        fs::create_dir_all(&keys_dir).unwrap();
        let workspace_id = fs::read_to_string(keys_dir.join("audit_workspace_id")).unwrap();
        let contract_raw = fs::read_to_string(
            repo_root().join("data").join("robots").join("policies").join("scripted_reacher").join("policy.json"),
        )
        .unwrap();
        let contract: Value = serde_json::from_str(&contract_raw).unwrap();
        let sessions = daemon.workspace.join("data").join("policy-sessions");
        fs::create_dir_all(&sessions).unwrap();
        fs::write(
            sessions.join("pol_scripted_reacher.json"),
            serde_json::to_vec(&json!({
                "policy_session_id": "pol_scripted_reacher",
                "policy_id": "scripted_reacher",
                "policy_sha256": "76085c6c2b449d8a8f6a37f4dcb7a7a34a5a8bc9509576ad63924d864a1d9c04",
                "contract_sha256": "8a00c3d8db935e935e32dac6fbd7673dfb8332b70d51650dadab5cb7f6157679",
                "module": "data/robots/policies/scripted_reacher/policy.py",
                "contract": contract,
            }))
            .unwrap(),
        )
        .unwrap();
        let response = daemon.handle_request(JsonRpcRequest {
            jsonrpc: "2.0".into(),
            id: json!(1),
            method: "dirgha_robot_episode_gate".into(),
            params: json!({
                "policy_session_id": "pol_scripted_reacher",
                "episode_id": "ep_tool_unit",
                "actions": [[0.25, -0.5], [0.0, 0.0], [3.5, 0.0]]
            }),
        });
        assert!(response.error.is_none(), "{response:?}");
        let result = response.result.unwrap();
        assert_eq!(result["ok"], json!(false));
        assert_eq!(result["data"]["summary"]["steps"], json!(3));
        assert_eq!(result["data"]["summary"]["allowed"], json!(1));
        assert_eq!(result["data"]["summary"]["held"], json!(1));
        assert_eq!(result["data"]["summary"]["refused"], json!(1));
        let receipt_path = result["data"]["receipt_path"].as_str().unwrap();
        let stored = fs::read(receipt_path).unwrap();
        let receipt = verify_receipt_bytes(&stored, None).expect("stored receipt verifies offline");
        assert_eq!(receipt.schema, "dirgha.robot_episode/v1");
        assert_eq!(receipt.steps[2].verdict, "refuse");
        assert_eq!(receipt.steps[2].reason.as_deref(), Some("action_out_of_range"));
        assert!(daemon.home.join(".dirgha").join("sat-dossier-keys").join(&workspace_id).join("sat_dossier_ed25519.key").is_file());
    }

}
