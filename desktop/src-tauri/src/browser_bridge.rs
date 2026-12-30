//! Browser-use webview bridge for the desktop shell.
//!
//! The browser-use panel drives a child webview attached to the `main` window.
//! Everything here keeps the same narrow policy as
//! `desktop/src/features/browser/previewOrigin.ts`: only loopback pages load
//! unless the caller allowlists an origin. The child webview receives no Tauri
//! capability (its label is not in `capabilities/main.json`), and its
//! initialization script strips the Tauri IPC globals so the page under test
//! cannot reach the shell's commands.

use crate::sidecar::BridgeError;
use serde::{Deserialize, Serialize};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, State, Url, WebviewBuilder, WebviewUrl,
};

const CONSOLE_LIMIT: usize = 200;

const CONSOLE_INIT_SCRIPT: &str = r#"(function () {
  try {
    delete window.__TAURI_INTERNALS__;
    delete window.__TAURI__;
  } catch (_) {}
  if (window.__DIRGHA_BROWSER_CONSOLE__) return;
  var limit = 200;
  var entries = [];
  var nextId = 1;
  function stringify(value) {
    try {
      if (typeof value === "string") return value;
      if (value && value.stack) return String(value.stack);
      return JSON.stringify(value);
    } catch (_) {
      return String(value);
    }
  }
  function push(level, args) {
    try {
      var text = Array.prototype.map.call(args, stringify).join(" ").slice(0, 4000);
      entries.push({
        id: nextId++,
        level: level,
        text: text,
        source: location ? String(location.href) : null,
        timestamp: new Date().toISOString(),
      });
      if (entries.length > limit) entries.splice(0, entries.length - limit);
    } catch (_) {}
  }
  var levels = ["debug", "info", "log", "warn", "error"];
  levels.forEach(function (name) {
    var original = console[name];
    if (typeof original !== "function") return;
    console[name] = function () {
      var level = name === "log" ? "info" : name;
      push(level, arguments);
      return original.apply(this, arguments);
    };
  });
  window.addEventListener("error", function (event) {
    push("error", [event.message || "error"]);
  });
  window.addEventListener("unhandledrejection", function (event) {
    push("error", ["Unhandled rejection", event.reason]);
  });
  window.__DIRGHA_BROWSER_CONSOLE__ = {
    entries: function () { return entries.slice(); },
    clear: function () { entries.length = 0; },
  };
})();"#;

const CONSOLE_READ_SCRIPT: &str = r#"(function () {
  try {
    if (!window.__DIRGHA_BROWSER_CONSOLE__) return "[]";
    return JSON.stringify(window.__DIRGHA_BROWSER_CONSOLE__.entries());
  } catch (_) {
    return "[]";
  }
})()"#;

fn refusal(code: &str, message: impl Into<String>) -> BridgeError {
    BridgeError::new(code, message, false)
}

// ---------------------------------------------------------------------------
// Origin policy (parity with previewOrigin.ts)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OriginBlockReason {
    Empty,
    InvalidUrl,
    UnsupportedScheme,
    OriginNotAllowed,
}

impl OriginBlockReason {
    pub fn code(&self) -> &'static str {
        match self {
            OriginBlockReason::Empty => "BROWSER_URL_EMPTY",
            OriginBlockReason::InvalidUrl => "BROWSER_URL_INVALID",
            OriginBlockReason::UnsupportedScheme => "BROWSER_URL_SCHEME_UNSUPPORTED",
            OriginBlockReason::OriginNotAllowed => "BROWSER_ORIGIN_BLOCKED",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OriginRefusal {
    pub reason: OriginBlockReason,
    pub url: Option<String>,
    pub origin: Option<String>,
    pub message: String,
}

impl OriginRefusal {
    pub fn into_error(self) -> BridgeError {
        refusal(self.reason.code(), self.message)
    }
}

#[derive(Clone, Debug)]
pub struct AllowedOrigin {
    pub url: String,
    pub origin: String,
    pub parsed: Url,
}

/// Accept what people paste: `localhost:3000` means `http://localhost:3000`.
pub fn normalize_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let Some(end) = scheme_prefix_len(trimmed) else {
        return format!("http://{trimmed}");
    };
    let rest = &trimmed[end..];
    let digits = rest.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits > 0 {
        let after = &rest[digits..];
        if after.is_empty() || after.starts_with('/') {
            return format!("http://{trimmed}");
        }
    }
    trimmed.to_string()
}

fn scheme_prefix_len(input: &str) -> Option<usize> {
    let mut chars = input.char_indices();
    let (_, first) = chars.next()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    for (index, ch) in chars {
        if ch == ':' {
            return Some(index + 1);
        }
        if !(ch.is_ascii_alphanumeric() || ch == '+' || ch == '-' || ch == '.') {
            return None;
        }
    }
    None
}

pub fn is_loopback_host(hostname: &str) -> bool {
    let host = hostname.to_ascii_lowercase();
    host == "localhost"
        || host.ends_with(".localhost")
        || host == "127.0.0.1"
        || host == "[::1]"
        || host == "::1"
}

fn parse_allowlist_entry(entry: &str) -> Option<Url> {
    let trimmed = entry.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if scheme_prefix_len(trimmed).is_some() {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    Url::parse(&candidate).ok()
}

/// An entry matches on its exact origin or on its hostname (any scheme or
/// port), the same rule as `previewOrigin.ts`.
fn allowlist_matches(url: &Url, allowlist: &[String]) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let origin = url.origin().ascii_serialization();
    allowlist.iter().any(|entry| {
        let Some(parsed) = parse_allowlist_entry(entry) else {
            return false;
        };
        if parsed.origin().ascii_serialization() == origin {
            return true;
        }
        matches!(
            parsed.host_str(),
            Some(other) if other.eq_ignore_ascii_case(host)
        )
    })
}

pub fn check_origin(raw: &str, allowlist: &[String]) -> Result<AllowedOrigin, OriginRefusal> {
    let normalized = normalize_url(raw);
    if normalized.is_empty() {
        return Err(OriginRefusal {
            reason: OriginBlockReason::Empty,
            url: None,
            origin: None,
            message: "Enter a URL to preview.".to_string(),
        });
    }
    let Ok(url) = Url::parse(&normalized) else {
        return Err(OriginRefusal {
            reason: OriginBlockReason::InvalidUrl,
            url: Some(normalized),
            origin: None,
            message: format!("\"{}\" is not a valid URL.", raw.trim()),
        });
    };
    let scheme = url.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(OriginRefusal {
            reason: OriginBlockReason::UnsupportedScheme,
            url: Some(normalized),
            origin: None,
            message: format!(
                "Only http and https pages can be previewed; {scheme}: is not supported."
            ),
        });
    }
    let origin = url.origin().ascii_serialization();
    let loopback = url.host_str().map(is_loopback_host).unwrap_or(false);
    if loopback || allowlist_matches(&url, allowlist) {
        return Ok(AllowedOrigin {
            url: url.to_string(),
            origin,
            parsed: url,
        });
    }
    Err(OriginRefusal {
        reason: OriginBlockReason::OriginNotAllowed,
        url: Some(url.to_string()),
        origin: Some(origin.clone()),
        message: format!(
            "Blocked {origin}: only localhost pages and allowlisted origins can be previewed."
        ),
    })
}

// ---------------------------------------------------------------------------
// Console ring buffer
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserConsoleEntry {
    pub id: u64,
    pub level: String,
    pub text: String,
    pub source: Option<String>,
    pub timestamp: String,
}

#[derive(Clone, Debug)]
pub struct PageConsoleEntry {
    pub id: u64,
    pub level: String,
    pub text: String,
    pub source: Option<String>,
    pub timestamp: String,
}

#[derive(Clone, Debug)]
pub struct ConsoleRing {
    capacity: usize,
    next_id: u64,
    entries: Vec<BrowserConsoleEntry>,
}

impl ConsoleRing {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            next_id: 1,
            entries: Vec::new(),
        }
    }

    pub fn push(
        &mut self,
        level: impl Into<String>,
        text: impl Into<String>,
        source: Option<String>,
        timestamp: impl Into<String>,
    ) -> BrowserConsoleEntry {
        let entry = BrowserConsoleEntry {
            id: self.next_id,
            level: normalize_level(&level.into()),
            text: text.into(),
            source,
            timestamp: timestamp.into(),
        };
        self.next_id += 1;
        if self.entries.len() == self.capacity {
            self.entries.remove(0);
        }
        self.entries.push(entry.clone());
        entry
    }

    /// Merge page-side entries newer than `last_page_id`, returning the new
    /// high-water mark. Page ids only deduplicate; the panel sees Rust ids.
    pub fn merge_page_entries(&mut self, entries: &[PageConsoleEntry], last_page_id: u64) -> u64 {
        let mut high_water = last_page_id;
        let mut fresh: Vec<&PageConsoleEntry> =
            entries.iter().filter(|entry| entry.id > last_page_id).collect();
        fresh.sort_by_key(|entry| entry.id);
        for entry in fresh {
            self.push(
                entry.level.clone(),
                entry.text.clone(),
                entry.source.clone(),
                entry.timestamp.clone(),
            );
            if entry.id > high_water {
                high_water = entry.id;
            }
        }
        high_water
    }

    pub fn entries(&self) -> &[BrowserConsoleEntry] {
        &self.entries
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

fn normalize_level(raw: &str) -> String {
    match raw.to_ascii_lowercase().as_str() {
        "debug" => "debug",
        "warn" | "warning" => "warn",
        "error" => "error",
        _ => "info",
    }
    .to_string()
}

// ---------------------------------------------------------------------------
// Artifact naming and PNG encoding
// ---------------------------------------------------------------------------

/// Convert days since 1970-01-01 to a civil (year, month, day) date.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

pub fn artifact_filename(timestamp_ms: u64, sequence: u64) -> String {
    let seconds = (timestamp_ms / 1000) as i64;
    let millis = timestamp_ms % 1000;
    let days = seconds.div_euclid(86_400);
    let secs_of_day = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    format!(
        "browser-screenshot-{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}{millis:03}Z-{sequence:03}.png"
    )
}

/// Encode native cairo ARGB32 pixels (premultiplied) as 8-bit RGBA PNG.
pub fn encode_argb32_to_png(
    data: &[u8],
    stride: usize,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    let width_usize = width as usize;
    let height_usize = height as usize;
    if width_usize == 0 || height_usize == 0 {
        return Err("snapshot is empty".to_string());
    }
    if stride < width_usize * 4 || data.len() < stride * height_usize {
        return Err("snapshot buffer is smaller than its dimensions".to_string());
    }
    let mut rgba = Vec::with_capacity(width_usize * height_usize * 4);
    for row in 0..height_usize {
        let line = &data[row * stride..row * stride + width_usize * 4];
        for pixel in line.chunks_exact(4) {
            if cfg!(target_endian = "little") {
                // cairo ARGB32 on little-endian: B, G, R, A
                rgba.extend_from_slice(&[pixel[2], pixel[1], pixel[0], pixel[3]]);
            } else {
                // cairo ARGB32 on big-endian: A, R, G, B
                rgba.extend_from_slice(&[pixel[1], pixel[2], pixel[3], pixel[0]]);
            }
        }
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(&rgba).map_err(|e| e.to_string())?;
    }
    Ok(out)
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Session state and commands
// ---------------------------------------------------------------------------

#[derive(Default)]
struct BridgeInner {
    webview_label: Option<String>,
    url: Option<String>,
    title: String,
    agent_control: bool,
    console: Option<ConsoleRing>,
    last_page_console_id: u64,
    sequence: u64,
    screenshot_sequence: u64,
}

pub struct BrowserBridgeState {
    inner: Arc<Mutex<BridgeInner>>,
    allowlist: Arc<Mutex<Vec<String>>>,
    load_signal: Arc<Mutex<Option<Sender<()>>>>,
}

impl Default for BrowserBridgeState {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(BridgeInner::default())),
            allowlist: Arc::new(Mutex::new(Vec::new())),
            load_signal: Arc::new(Mutex::new(None)),
        }
    }
}

impl BrowserBridgeState {
    fn lock_inner(&self) -> std::sync::MutexGuard<'_, BridgeInner> {
        self.inner.lock().unwrap_or_else(|error| error.into_inner())
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

fn std_size(width: f64, height: f64) -> (f64, f64) {
    (
        if width.is_finite() && width >= 1.0 {
            width
        } else {
            1.0
        },
        if height.is_finite() && height >= 1.0 {
            height
        } else {
            1.0
        },
    )
}

fn session_webview(
    app: &AppHandle,
    state: &BrowserBridgeState,
) -> Result<tauri::Webview<tauri::Wry>, BridgeError> {
    let label = state
        .lock_inner()
        .webview_label
        .clone()
        .ok_or_else(|| refusal("BROWSER_BRIDGE_NO_SESSION", "No browser session is open."))?;
    app.get_webview(&label)
        .ok_or_else(|| refusal("BROWSER_BRIDGE_NO_SESSION", "The browser webview is no longer open."))
}

fn spawn_child_webview(
    app: &AppHandle,
    state: &BrowserBridgeState,
    url: Url,
    bounds: Option<BrowserBounds>,
) -> Result<tauri::Webview<tauri::Wry>, BridgeError> {
    let window = app
        .get_window("main")
        .ok_or_else(|| refusal("BROWSER_BRIDGE_NO_WINDOW", "The main window is not open."))?;
    let label = {
        let mut inner = state.lock_inner();
        inner.sequence += 1;
        format!("browser-bridge-{}", inner.sequence)
    };
    let allowed = state.allowlist.clone();
    let inner_handle = state.inner.clone();
    let signal = state.load_signal.clone();
    let inner_title = state.inner.clone();
    let builder = WebviewBuilder::new(label.clone(), WebviewUrl::External(url))
        .auto_resize()
        .initialization_script(CONSOLE_INIT_SCRIPT)
        .on_navigation(move |candidate| {
            let allow = allowed.lock().map(|guard| guard.clone()).unwrap_or_default();
            check_origin(candidate.as_str(), &allow).is_ok()
        })
        .on_page_load(move |_webview, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            if let Ok(mut inner) = inner_handle.lock() {
                inner.url = Some(payload.url().to_string());
            }
            if let Ok(mut slot) = signal.lock() {
                if let Some(sender) = slot.take() {
                    let _ = sender.send(());
                }
            }
        })
        .on_document_title_changed(move |_webview, title| {
            if let Ok(mut inner) = inner_title.lock() {
                inner.title = title;
            }
        });
    let (position, size) = match bounds {
        Some(bounds) => {
            let (w, h) = std_size(bounds.width, bounds.height);
            (
                LogicalPosition::new(
                    if bounds.x.is_finite() { bounds.x } else { 0.0 },
                    if bounds.y.is_finite() { bounds.y } else { 0.0 },
                ),
                LogicalSize::new(w, h),
            )
        }
        None => {
            let physical = window
                .inner_size()
                .map_err(|error| refusal("BROWSER_BRIDGE_WEBVIEW_FAILED", error.to_string()))?;
            (
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(physical.width as f64, physical.height as f64),
            )
        }
    };
    let webview = window
        .add_child(builder, position, size)
        .map_err(|error| refusal("BROWSER_BRIDGE_WEBVIEW_FAILED", error.to_string()))?;
    state.lock_inner().webview_label = Some(label);
    Ok(webview)
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserPageInfo {
    pub url: String,
    pub title: String,
}

#[tauri::command]
pub async fn browser_bridge_load(
    app: AppHandle,
    state: State<'_, BrowserBridgeState>,
    url: String,
    allowlist: Option<Vec<String>>,
    bounds: Option<BrowserBounds>,
) -> Result<BrowserPageInfo, BridgeError> {
    let allow = allowlist.unwrap_or_default();
    let decision = check_origin(&url, &allow).map_err(|refusal| refusal.into_error())?;
    {
        let mut guard = state.allowlist.lock().unwrap_or_else(|error| error.into_inner());
        *guard = allow;
    }
    let (tx, rx) = mpsc::channel::<()>();
    {
        let mut slot = state.load_signal.lock().unwrap_or_else(|error| error.into_inner());
        *slot = Some(tx);
    }
    let existing = {
        let mut inner = state.lock_inner();
        inner.url = Some(decision.url.clone());
        inner.title.clear();
        inner.last_page_console_id = 0;
        inner.console = None;
        inner.webview_label.clone()
    };
    let navigated = existing
        .as_ref()
        .and_then(|label| app.get_webview(label))
        .map(|webview| {
            webview
                .navigate(decision.parsed.clone())
                .map_err(|error| refusal("BROWSER_BRIDGE_NAVIGATE_FAILED", error.to_string()))
        });
    match navigated {
        Some(Ok(())) => {}
        _ => {
            spawn_child_webview(&app, &state, decision.parsed.clone(), bounds)?;
        }
    }
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let _ = rx.recv_timeout(Duration::from_secs(15));
    })
    .await;
    let inner = state.lock_inner();
    Ok(BrowserPageInfo {
        url: inner.url.clone().unwrap_or(decision.url),
        title: inner.title.clone(),
    })
}

#[tauri::command]
pub fn browser_bridge_set_agent_control(
    app: AppHandle,
    state: State<'_, BrowserBridgeState>,
    active: bool,
) -> Result<(), BridgeError> {
    let webview = session_webview(&app, &state)?;
    let script = agent_control_script(active);
    webview
        .eval(script)
        .map_err(|error| refusal("BROWSER_BRIDGE_EVAL_FAILED", error.to_string()))?;
    state.lock_inner().agent_control = active;
    Ok(())
}

#[derive(Clone, Debug, Deserialize)]
pub struct BrowserActionInput {
    pub kind: String,
    pub target: String,
}

#[tauri::command]
pub fn browser_bridge_run_action(
    app: AppHandle,
    state: State<'_, BrowserBridgeState>,
    action: BrowserActionInput,
) -> Result<(), BridgeError> {
    let script = action_script(&action.kind, &action.target)?;
    let webview = session_webview(&app, &state)?;
    webview
        .eval(script)
        .map_err(|error| refusal("BROWSER_BRIDGE_EVAL_FAILED", error.to_string()))
}

#[tauri::command]
pub async fn browser_bridge_console_entries(
    app: AppHandle,
    state: State<'_, BrowserBridgeState>,
) -> Result<Vec<BrowserConsoleEntry>, BridgeError> {
    let webview = session_webview(&app, &state)?;
    let (tx, rx) = mpsc::channel::<String>();
    webview
        .eval_with_callback(CONSOLE_READ_SCRIPT, move |value| {
            let _ = tx.send(value);
        })
        .map_err(|error| refusal("BROWSER_BRIDGE_CONSOLE_FAILED", error.to_string()))?;
    let raw = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(Duration::from_millis(1500)).unwrap_or_default()
    })
    .await
    .unwrap_or_default();
    let page_entries = parse_console_payload(&raw);
    let mut inner = state.lock_inner();
    let last_page_id = inner.last_page_console_id;
    let console = inner
        .console
        .get_or_insert_with(|| ConsoleRing::new(CONSOLE_LIMIT));
    let high_water = console.merge_page_entries(&page_entries, last_page_id);
    let entries = console.entries().to_vec();
    inner.last_page_console_id = high_water;
    Ok(entries)
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserScreenshotArtifact {
    pub filename: String,
    pub media_type: String,
    pub data: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

#[tauri::command]
pub async fn browser_bridge_screenshot(
    app: AppHandle,
    state: State<'_, BrowserBridgeState>,
) -> Result<BrowserScreenshotArtifact, BridgeError> {
    let webview = session_webview(&app, &state)?;
    let (data, width, height) = capture_png(webview).await?;
    let sequence = {
        let mut inner = state.lock_inner();
        inner.screenshot_sequence += 1;
        inner.screenshot_sequence
    };
    Ok(BrowserScreenshotArtifact {
        filename: artifact_filename(now_unix_ms(), sequence),
        media_type: "image/png".to_string(),
        data,
        width,
        height,
    })
}

#[tauri::command]
pub fn browser_bridge_stop(
    app: AppHandle,
    state: State<'_, BrowserBridgeState>,
) -> Result<(), BridgeError> {
    let label = state.lock_inner().webview_label.take();
    if let Some(label) = label {
        if let Some(webview) = app.get_webview(&label) {
            let _ = webview.close();
        }
    }
    {
        let mut inner = state.lock_inner();
        inner.url = None;
        inner.title.clear();
        inner.agent_control = false;
        inner.console = None;
        inner.last_page_console_id = 0;
    }
    if let Ok(mut slot) = state.load_signal.lock() {
        *slot = None;
    }
    Ok(())
}

fn agent_control_script(active: bool) -> String {
    format!(
        r#"(function (active) {{
  var id = "__dirgha-agent-control";
  var existing = document.getElementById(id);
  if (active) {{
    if (!existing) {{
      var overlay = document.createElement("div");
      overlay.id = id;
      overlay.setAttribute("data-dirgha-agent-control", "true");
      overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,0.02);cursor:not-allowed;";
      (document.documentElement || document.body).appendChild(overlay);
    }}
    if (document.documentElement) document.documentElement.setAttribute("data-dirgha-agent-control", "active");
  }} else {{
    if (existing) existing.remove();
    if (document.documentElement) document.documentElement.removeAttribute("data-dirgha-agent-control");
  }}
}})({active});"#
    )
}

fn action_script(kind: &str, target: &str) -> Result<String, BridgeError> {
    let selector = serde_json::to_string(target).unwrap_or_else(|_| "\"\"".to_string());
    let script = match kind {
        "click" => format!(
            r#"(function () {{
  var el = document.querySelector({selector});
  if (!el) throw new Error("selector not found");
  if (el.scrollIntoView) el.scrollIntoView({{ block: "center" }});
  if (typeof el.click === "function") el.click();
}})();"#
        ),
        "type" => {
            return Err(refusal(
                "BROWSER_ACTION_UNSUPPORTED",
                "Type actions need a text payload; BrowserAction carries only a target selector.",
            ))
        }
        "key" => format!(
            r#"(function () {{
  var target = document.activeElement || document.body;
  var init = {{ key: {selector}, bubbles: true, cancelable: true }};
  target.dispatchEvent(new KeyboardEvent("keydown", init));
  target.dispatchEvent(new KeyboardEvent("keyup", init));
}})();"#
        ),
        "read" => format!(
            r#"(function () {{
  var el = document.querySelector({selector});
  if (el && el.scrollIntoView) el.scrollIntoView({{ block: "center" }});
}})();"#
        ),
        "navigate" => {
            return Err(refusal(
                "BROWSER_ACTION_UNSUPPORTED",
                "Navigate through the load command so the origin policy runs.",
            ))
        }
        other => {
            return Err(refusal(
                "BROWSER_ACTION_UNSUPPORTED",
                format!("Unsupported browser action: {other}"),
            ))
        }
    };
    Ok(script)
}

fn parse_console_payload(raw: &str) -> Vec<PageConsoleEntry> {
    let outer: serde_json::Value = serde_json::from_str(raw).unwrap_or(serde_json::Value::Null);
    let parsed: serde_json::Value = match outer {
        serde_json::Value::String(inner) => {
            serde_json::from_str(&inner).unwrap_or(serde_json::Value::Null)
        }
        other => other,
    };
    let Some(items) = parsed.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let id = item.get("id")?.as_u64()?;
            let level = item.get("level")?.as_str()?.to_string();
            let text = item.get("text")?.as_str()?.to_string();
            let source = item
                .get("source")
                .and_then(|value| value.as_str())
                .map(|value| value.to_string());
            let timestamp = item
                .get("timestamp")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            Some(PageConsoleEntry {
                id,
                level,
                text,
                source,
                timestamp,
            })
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Screenshot capture
// ---------------------------------------------------------------------------

#[cfg(target_os = "linux")]
fn encode_surface_png(surface: &cairo::Surface) -> Result<(Vec<u8>, u32, u32), String> {
    use cairo::{Context, Format, ImageSurface};
    let mapped = surface.map_to_image(None).map_err(|error| error.to_string())?;
    let width = mapped.width();
    let height = mapped.height();
    if width <= 0 || height <= 0 {
        return Err("snapshot is empty".to_string());
    }
    let mut target =
        ImageSurface::create(Format::ARgb32, width, height).map_err(|error| error.to_string())?;
    {
        let context = Context::new(&target).map_err(|error| error.to_string())?;
        context
            .set_source_surface(surface.clone(), 0.0, 0.0)
            .map_err(|error| error.to_string())?;
        context.paint().map_err(|error| error.to_string())?;
    }
    let stride = target.stride() as usize;
    let data = target.data().map_err(|error| error.to_string())?;
    let png = encode_argb32_to_png(&data, stride, width as u32, height as u32)?;
    Ok((png, width as u32, height as u32))
}

#[cfg(target_os = "linux")]
async fn capture_png(
    webview: tauri::Webview<tauri::Wry>,
) -> Result<(Vec<u8>, u32, u32), BridgeError> {
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};
    let (tx, rx) = mpsc::channel::<Result<(Vec<u8>, u32, u32), String>>();
    webview
        .with_webview(move |platform| {
            let inner = platform.inner();
            inner.snapshot(
                SnapshotRegion::Visible,
                SnapshotOptions::NONE,
                None::<&webkit2gtk::gio::Cancellable>,
                move |result| {
                    let encoded = match result {
                        Ok(surface) => encode_surface_png(&surface),
                        Err(error) => Err(error.to_string()),
                    };
                    let _ = tx.send(encoded);
                },
            );
        })
        .map_err(|error| refusal("BROWSER_BRIDGE_SCREENSHOT_FAILED", error.to_string()))?;
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(Duration::from_secs(10))
            .map_err(|_| "screenshot timed out".to_string())?
    })
    .await
    .map_err(|error| refusal("BROWSER_BRIDGE_SCREENSHOT_FAILED", error.to_string()))?
    .map_err(|message| refusal("BROWSER_BRIDGE_SCREENSHOT_FAILED", message))?;
    Ok(outcome)
}

#[cfg(not(target_os = "linux"))]
async fn capture_png(
    _webview: tauri::Webview<tauri::Wry>,
) -> Result<(Vec<u8>, u32, u32), BridgeError> {
    Err(refusal(
        "BROWSER_BRIDGE_SCREENSHOT_UNSUPPORTED",
        "Native page capture is only wired on Linux in this build.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_accepts_bare_host_and_port() {
        assert_eq!(normalize_url(" localhost:3000 "), "http://localhost:3000");
        assert_eq!(normalize_url("127.0.0.1:5173/x"), "http://127.0.0.1:5173/x");
        assert_eq!(normalize_url("https://localhost:8443"), "https://localhost:8443");
        assert_eq!(normalize_url(""), "");
    }

    #[test]
    fn loopback_hosts_match_the_ts_policy() {
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("dev.localhost"));
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("[::1]"));
        assert!(is_loopback_host("::1"));
        assert!(!is_loopback_host("example.com"));
        assert!(!is_loopback_host("127.0.0.2"));
        assert!(!is_loopback_host("localhost.example.com"));
    }

    #[test]
    fn loopback_urls_are_allowed() {
        let allowed = check_origin("http://localhost:3000/app", &[]).expect("loopback allowed");
        assert_eq!(allowed.url, "http://localhost:3000/app");
        assert_eq!(allowed.origin, "http://localhost:3000");
        let ipv6 = check_origin("http://[::1]:5173/", &[]).expect("ipv6 loopback allowed");
        assert_eq!(ipv6.origin, "http://[::1]:5173");
    }

    #[test]
    fn non_loopback_is_refused_with_a_code() {
        let refusal = check_origin("https://example.com/", &[]).expect_err("blocked");
        assert_eq!(refusal.reason, OriginBlockReason::OriginNotAllowed);
        assert_eq!(refusal.reason.code(), "BROWSER_ORIGIN_BLOCKED");
        let error = refusal.into_error();
        assert_eq!(error.code, "BROWSER_ORIGIN_BLOCKED");
        assert!(error.message.contains("https://example.com"));
    }

    #[test]
    fn allowlist_matches_origin_or_hostname() {
        let allow = vec!["https://staging.example.test".to_string()];
        assert!(check_origin("https://staging.example.test/page", &allow).is_ok());
        // previewOrigin.ts matches on the hostname either way, so the scheme
        // entry also admits the same host over http.
        assert!(check_origin("http://staging.example.test/page", &allow).is_ok());
        let host_only = vec!["staging.example.test".to_string()];
        assert!(check_origin("http://staging.example.test:8080/", &host_only).is_ok());
        assert!(check_origin("http://other.example.test/", &host_only).is_err());
    }

    #[test]
    fn invalid_and_unsupported_urls_are_refused() {
        let empty = check_origin("   ", &[]).expect_err("empty");
        assert_eq!(empty.reason.code(), "BROWSER_URL_EMPTY");
        let scheme = check_origin("file:///etc/passwd", &[]).expect_err("file scheme");
        assert_eq!(scheme.reason, OriginBlockReason::UnsupportedScheme);
        assert_eq!(scheme.reason.code(), "BROWSER_URL_SCHEME_UNSUPPORTED");
        let bad = check_origin("http://[::1", &[]).expect_err("malformed");
        assert_eq!(bad.reason, OriginBlockReason::InvalidUrl);
    }

    #[test]
    fn console_ring_evicts_oldest_beyond_capacity() {
        let mut ring = ConsoleRing::new(3);
        for index in 0..5 {
            ring.push("log", format!("line {index}"), None, "2026-01-01T00:00:00Z");
        }
        let entries = ring.entries();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].text, "line 2");
        assert_eq!(entries[2].text, "line 4");
        assert_eq!(entries[0].level, "info");
        assert_eq!(entries[2].id, 5);
    }

    #[test]
    fn console_ring_merges_only_new_page_entries() {
        let mut ring = ConsoleRing::new(4);
        let page = vec![
            PageConsoleEntry {
                id: 2,
                level: "warn".to_string(),
                text: "second".to_string(),
                source: Some("http://localhost:3000".to_string()),
                timestamp: "t2".to_string(),
            },
            PageConsoleEntry {
                id: 1,
                level: "log".to_string(),
                text: "first".to_string(),
                source: None,
                timestamp: "t1".to_string(),
            },
        ];
        let high = ring.merge_page_entries(&page, 0);
        assert_eq!(high, 2);
        let texts: Vec<_> = ring.entries().iter().map(|e| e.text.as_str()).collect();
        assert_eq!(texts, vec!["first", "second"]);
        let again = ring.merge_page_entries(&page, high);
        assert_eq!(again, 2);
        assert_eq!(ring.entries().len(), 2);
        assert_eq!(ring.entries()[1].level, "warn");
    }

    #[test]
    fn artifact_filename_is_sorted_utc_with_sequence() {
        assert_eq!(
            artifact_filename(0, 1),
            "browser-screenshot-19700101T000000000Z-001.png"
        );
        assert_eq!(
            artifact_filename(1_700_000_000_123, 12),
            "browser-screenshot-20231114T221320123Z-012.png"
        );
        assert_eq!(
            artifact_filename(1_709_164_800_000, 2),
            "browser-screenshot-20240229T000000000Z-002.png"
        );
    }

    #[test]
    fn png_encoding_writes_rgba_signature() {
        // One pixel, little-endian cairo BGRA: blue=10, green=20, red=30, alpha=255.
        let pixels = [10u8, 20, 30, 255];
        let png = encode_argb32_to_png(&pixels, 4, 1, 1).expect("png");
        assert_eq!(&png[..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        let decoder = png::Decoder::new(std::io::Cursor::new(&png));
        let mut reader = decoder.read_info().expect("header");
        let mut buffer = vec![0u8; reader.output_buffer_size().unwrap_or(4)];
        let info = reader.next_frame(&mut buffer).expect("frame");
        assert_eq!((info.width, info.height), (1, 1));
        assert_eq!(&buffer[..4], &[30, 20, 10, 255]);
    }

    #[test]
    fn console_payload_parses_quoted_json_string() {
        let page = r#"[{"id":3,"level":"error","text":"boom","source":null,"timestamp":"t"}]"#;
        let quoted = serde_json::to_string(page).unwrap();
        let parsed = parse_console_payload(&quoted);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, 3);
        assert_eq!(parsed[0].text, "boom");
        let direct = parse_console_payload(page);
        assert_eq!(direct.len(), 1);
        assert!(parse_console_payload("").is_empty());
    }

    #[test]
    fn action_scripts_escape_selectors() {
        let script = action_script("click", "a[href=\"x\"]").expect("click script");
        assert!(script.contains(r#""a[href=\"x\"]""#));
        assert!(action_script("navigate", "http://localhost").is_err());
        assert!(action_script("type", "#email").is_err());
        assert!(action_script("bogus", "x").is_err());
    }
}
