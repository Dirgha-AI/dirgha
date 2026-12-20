//! SSO platform bridge (DESK-28): open the authorization URL and bind a
//! single-use loopback listener.
//!
//! The renderer's `SsoPlatform` (`ports.ts`) needs two host capabilities a
//! webview cannot do itself: hand the authorization URL to the system
//! browser, and bind `127.0.0.1` on an ephemeral port to receive the redirect.
//! This module provides both, and only both — the OS keystore-backed vault is
//! a separate piece of remaining work (the renderer keeps using its in-memory
//! vault, which the UI already labels "not persisted").
//!
//! Safety shape:
//! - `open_external` accepts only `http(s)://` targets and refuses everything
//!   else (`SSO_URL_SCHEME_REFUSED`).
//! - The listener binds loopback only, answers exactly one `/callback`
//!   redirect, returns a page that echoes no query parameter, and a replay is
//!   refused by socket closure. A cancel flag and a time budget stop a
//!   sign-in that never arrives.

use crate::sidecar::BridgeError;
use serde::Serialize;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::AppHandle;

const LOOPBACK_HOST: &str = "127.0.0.1";
const LOOPBACK_CALLBACK_PATH: &str = "/callback";
const MAX_REQUEST_LINE_BYTES: usize = 8192;
const SLICE_MS: u64 = 25;

/// The default authorization wait, matching `DEFAULT_LOOPBACK_TIMEOUT_MS`.
const DEFAULT_TIMEOUT_MS: u64 = 180_000;

const CLOSE_PAGE: &str = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
<title>Dirgha sign-in complete</title></head>\
<body style=\"font-family:system-ui,sans-serif;margin:3rem auto;max-width:32rem\">\
<h1>Sign-in complete</h1><p>You can close this window and return to Dirgha.</p>\
</body></html>";

fn refusal(code: &str, message: impl Into<String>) -> BridgeError {
    BridgeError::new(code, message, false)
}

fn timeout_error() -> BridgeError {
    refusal("SSO_LOOPBACK_TIMEOUT", "the browser never called back")
}

fn cancelled_error() -> BridgeError {
    refusal("SSO_CANCELLED", "sign-in was cancelled")
}

type CallbackResult = Result<String, BridgeError>;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SsoListenerInfo {
    pub handle: u64,
    pub redirect_uri: String,
}

struct ActiveSso {
    handle: u64,
    receiver: Arc<Mutex<Receiver<CallbackResult>>>,
    cancel: Arc<AtomicBool>,
}

pub struct SsoBroker {
    slot: Mutex<Option<ActiveSso>>,
    next_handle: AtomicU64,
}

impl SsoBroker {
    pub fn new() -> Self {
        Self {
            slot: Mutex::new(None),
            next_handle: AtomicU64::new(1),
        }
    }

    pub(crate) fn listen(&self, timeout_ms: u64) -> Result<SsoListenerInfo, BridgeError> {
        {
            let slot = self.slot.lock().unwrap_or_else(|p| p.into_inner());
            if slot.is_some() {
                return Err(refusal("SSO_ALREADY_LISTENING", "a sign-in is already in progress"));
            }
        }
        let listener = TcpListener::bind((LOOPBACK_HOST, 0))
            .map_err(|error| refusal("SSO_LOOPBACK_UNAVAILABLE", format!("could not bind a local port: {error}")))?;
        let port = listener
            .local_addr()
            .map_err(|error| refusal("SSO_LOOPBACK_UNAVAILABLE", format!("no local port assigned: {error}")))?
            .port();
        listener
            .set_nonblocking(true)
            .map_err(|error| refusal("SSO_LOOPBACK_UNAVAILABLE", format!("could not arm the listener: {error}")))?;

        let redirect_uri = format!("http://{LOOPBACK_HOST}:{port}{LOOPBACK_CALLBACK_PATH}");
        let handle = self.next_handle.fetch_add(1, Ordering::Relaxed);
        let cancel = Arc::new(AtomicBool::new(false));
        let (sender, receiver) = mpsc::channel();

        let cancel_for_thread = Arc::clone(&cancel);
        std::thread::Builder::new()
            .name("deepcode-sso-loopback".into())
            .spawn(move || sso_accept_loop(listener, port, timeout_ms, cancel_for_thread, sender))
            .ok();

        *self.slot.lock().unwrap_or_else(|p| p.into_inner()) = Some(ActiveSso {
            handle,
            receiver: Arc::new(Mutex::new(receiver)),
            cancel,
        });
        Ok(SsoListenerInfo { handle, redirect_uri })
    }

    pub(crate) fn wait(&self, handle: u64, timeout_ms: u64) -> Result<String, BridgeError> {
        let receiver = {
            let slot = self.slot.lock().unwrap_or_else(|p| p.into_inner());
            match slot.as_ref() {
                Some(active) if active.handle == handle => Arc::clone(&active.receiver),
                _ => return Err(refusal("SSO_NO_LISTENER", "no loopback listener is active")),
            }
        };
        // The accept loop is the only writer; a slightly longer wait lets its
        // own timeout/cancel message arrive instead of a spurious one here.
        let result = receiver
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .recv_timeout(Duration::from_millis(timeout_ms + 2_000));
        // Single use: the flow is over once a result (or timeout) arrives.
        if let Ok(mut slot) = self.slot.lock() {
            if slot.as_ref().map(|a| a.handle) == Some(handle) {
                *slot = None;
            }
        }
        match result {
            Ok(Ok(url)) => Ok(url),
            Ok(Err(error)) => Err(error),
            Err(RecvTimeoutError::Timeout) => Err(timeout_error()),
            Err(RecvTimeoutError::Disconnected) => Err(cancelled_error()),
        }
    }

    /// Idempotent: clearing a listener that already finished is a no-op.
    pub(crate) fn cancel(&self, handle: u64) -> Result<(), BridgeError> {
        let slot = self.slot.lock().unwrap_or_else(|p| p.into_inner());
        match slot.as_ref() {
            Some(active) if active.handle == handle => {
                active.cancel.store(true, Ordering::SeqCst);
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

impl Default for SsoBroker {
    fn default() -> Self {
        Self::new()
    }
}

/// Accept until the first `/callback`, the time budget, or a cancel. Sends
/// exactly one message and exits.
fn sso_accept_loop(
    listener: TcpListener,
    port: u16,
    timeout_ms: u64,
    cancel: Arc<AtomicBool>,
    sender: mpsc::Sender<CallbackResult>,
) {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = sender.send(Err(cancelled_error()));
            return;
        }
        if Instant::now() >= deadline {
            let _ = sender.send(Err(timeout_error()));
            return;
        }
        match listener.accept() {
            Ok((mut stream, _addr)) => {
                if let Some(url) = handle_connection(&mut stream, port) {
                    let _ = sender.send(Ok(url));
                    return;
                }
                // A non-callback request (404) does not end the wait.
            }
            Err(ref error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(SLICE_MS));
            }
            Err(_) => {
                let _ = sender.send(Err(cancelled_error()));
                return;
            }
        }
    }
}

fn read_request_line(stream: &mut TcpStream) -> std::io::Result<String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut line = Vec::new();
    let mut reader = BufReader::new(&mut *stream);
    reader.read_until(b'\n', &mut line)?;
    if line.len() > MAX_REQUEST_LINE_BYTES {
        line.truncate(MAX_REQUEST_LINE_BYTES);
    }
    Ok(String::from_utf8_lossy(&line).trim_end().to_owned())
}

fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body.as_bytes());
}

/// Serve one accepted connection. Returns the absolute callback URL when this
/// is the first `/callback` redirect, or `None` for any other request.
fn handle_connection(stream: &mut TcpStream, port: u16) -> Option<String> {
    let line = match read_request_line(stream) {
        Ok(line) if !line.is_empty() => line,
        _ => {
            respond(stream, "400 Bad Request", "Bad request.");
            return None;
        }
    };
    let mut parts = line.split_whitespace();
    let _method = parts.next();
    let target = parts.next().unwrap_or("/").to_owned();
    if !target.starts_with('/') {
        respond(stream, "400 Bad Request", "Bad request.");
        return None;
    }
    if target != LOOPBACK_CALLBACK_PATH && !target.starts_with(&format!("{LOOPBACK_CALLBACK_PATH}?")) {
        respond(stream, "404 Not Found", "Not found.");
        return None;
    }
    // The first redirect completes the flow; the absolute URL is rebuilt from
    // the fixed loopback origin, never from a Host header the browser could
    // have spoofed.
    respond(stream, "200 OK", CLOSE_PAGE);
    Some(format!("http://{LOOPBACK_HOST}:{port}{target}"))
}

/// Validate and open the authorization URL in the system browser.
pub fn open_external(app: &AppHandle, url: &str) -> Result<(), BridgeError> {
    if !effective_scheme_ok(url) {
        return Err(refusal(
            "SSO_URL_SCHEME_REFUSED",
            "the authorization URL must use http(s)",
        ));
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url.to_owned(), None::<&str>)
        .map_err(|error| BridgeError::new("SSO_OPEN_FAILED", format!("could not open the sign-in page: {error}"), false))
}

pub(crate) fn effective_timeout(timeout_ms: Option<u64>) -> u64 {
    timeout_ms
        .filter(|ms| *ms > 0)
        .unwrap_or(DEFAULT_TIMEOUT_MS)
        .min(10 * 60 * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opener_refuses_non_http_schemes() {
        // These validations run without an AppHandle available in a unit test:
        // assert the scheme rule the command applies.
        assert!(effective_scheme_ok("https://idp.example/authorize"));
        assert!(effective_scheme_ok("http://127.0.0.1:8080/auth"));
        assert!(!effective_scheme_ok("javascript:alert(1)"));
        assert!(!effective_scheme_ok("file:///etc/passwd"));
        assert!(!effective_scheme_ok(""));
    }

    #[test]
    fn timeout_is_bounded_and_defaulted() {
        assert_eq!(effective_timeout(None), DEFAULT_TIMEOUT_MS);
        assert_eq!(effective_timeout(Some(0)), DEFAULT_TIMEOUT_MS);
        assert_eq!(effective_timeout(Some(5_000)), 5_000);
        assert_eq!(effective_timeout(Some(u64::MAX)), 10 * 60 * 1000);
    }
}

/// The scheme rule `open_external` enforces, split out for unit-testing.
fn effective_scheme_ok(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}