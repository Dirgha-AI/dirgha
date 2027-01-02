use dirgha_core::exec_env::{
    scrub_launcher_env as core_scrub_launcher_env, ScrubDelta, APPIMAGE_SCOPED_VARS,
    INTERPRETER_VARS, PATH_LIST_VARS,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fmt;
use std::io::{BufRead, BufReader, Write};
#[cfg(debug_assertions)]
use std::path::Path;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const PROTOCOL_VERSION: &str = "1.0";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
// Waited beyond the service's own budget, so its timeout message arrives first.
const RESPONSE_MARGIN: Duration = Duration::from_secs(5);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
const SHUTDOWN_EXIT_GRACE: Duration = Duration::from_secs(35);
/// Frame limit used when the service does not advertise one. Matches the App
/// Server's own 4 MiB frame cap so a large tool result can always cross the
/// bridge.
const DEFAULT_MAX_MESSAGE_BYTES: usize = 4 * 1024 * 1024;
const MIN_MAX_MESSAGE_BYTES: usize = 64 * 1024;
const MAX_MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
/// Bounded auto-restart after an unexpected App Server exit: exponential
/// backoff from 500 ms capped at 15 s, at most this many attempts in a row.
const AUTO_RESTART_MAX_ATTEMPTS: u32 = 5;
const AUTO_RESTART_BASE_DELAY: Duration = Duration::from_millis(500);
const AUTO_RESTART_MAX_DELAY: Duration = Duration::from_secs(15);
/// How long a sidecar must stay ready before the crash-restart counter resets,
/// so an immediate crash loop still exhausts `AUTO_RESTART_MAX_ATTEMPTS`.
const AUTO_RESTART_HEALTHY_UPTIME: Duration = Duration::from_secs(60);
/// Windows `CREATE_NO_WINDOW` process-creation flag (0x0800_0000). The release
/// desktop host is a windowed process (`windows_subsystem = "windows"` in
/// main.rs) with no console of its own, so a console-mode App Server launched
/// with the default creation flags gets a fresh console: the black window
/// Windows users saw beside the app. CREATE_NO_WINDOW, not DETACHED_PROCESS,
/// for the reason the vendored CLI service records
/// (app_server/_upstream/cli/service_cli.py): the hidden console is shared by
/// every console program the sidecar starts later (shells, the node launcher,
/// MCP stdio servers) instead of each opening a window of its own.
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

type PendingResult = Result<Value, BridgeError>;

struct PendingRequest {
    sender: SyncSender<PendingResult>,
    method: String,
    safe: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl BridgeError {
    pub(crate) fn new(
        code: impl Into<String>,
        message: impl Into<String>,
        retryable: bool,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retryable,
            data: None,
        }
    }

    fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }
}

impl fmt::Display for BridgeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for BridgeError {}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarStatus {
    pub phase: SidecarPhase,
    pub message: Option<String>,
    pub launch_source: Option<String>,
    pub server_info: Option<Value>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SidecarPhase {
    Starting,
    Ready,
    Stopping,
    Stopped,
    Crashed,
}

impl Default for SidecarStatus {
    fn default() -> Self {
        Self {
            phase: SidecarPhase::Stopped,
            message: None,
            launch_source: None,
            server_info: None,
        }
    }
}

struct SidecarProcess {
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
}

struct LaunchSpec {
    program: PathBuf,
    args: Vec<String>,
    current_dir: Option<PathBuf>,
    source: String,
}

pub struct RpcBridge {
    app: AppHandle,
    process: Mutex<Option<SidecarProcess>>,
    pending: Mutex<HashMap<u64, PendingRequest>>,
    next_id: AtomicU64,
    generation: AtomicU64,
    status: Mutex<SidecarStatus>,
    restart_attempts: Mutex<u32>,
}

impl RpcBridge {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            process: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            generation: AtomicU64::new(0),
            status: Mutex::new(SidecarStatus::default()),
            restart_attempts: Mutex::new(0),
        }
    }

    pub fn status(&self) -> SidecarStatus {
        self.lock_status().clone()
    }

    pub fn start(self: &Arc<Self>) -> Result<SidecarStatus, BridgeError> {
        self.prepare_for_start()?;
        let generation = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        self.update_status(SidecarStatus {
            phase: SidecarPhase::Starting,
            message: None,
            launch_source: None,
            server_info: None,
        });

        let launch = match resolve_launch_spec(&self.app) {
            Ok(launch) => launch,
            Err(error) => {
                self.mark_crashed(error.message.clone());
                return Err(error);
            }
        };
        let mut command = Command::new(&launch.program);
        hide_console_window(&mut command);
        scrub_launcher_env(&mut command);
        command
            .args(&launch.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(current_dir) = &launch.current_dir {
            command.current_dir(current_dir);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                let bridge_error = BridgeError::new(
                    "SIDECAR_LAUNCH_FAILED",
                    format!("failed to launch {}: {error}", launch.program.display()),
                    true,
                );
                self.mark_crashed(bridge_error.message.clone());
                return Err(bridge_error);
            }
        };
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            let _ = child.kill();
            let _ = child.wait();
            let error = BridgeError::new(
                "SIDECAR_PIPE_FAILED",
                "one or more App Server stdio pipes were unavailable",
                true,
            );
            self.mark_crashed(error.message.clone());
            return Err(error);
        };

        *self.lock_process() = Some(SidecarProcess {
            child,
            stdin: Arc::new(Mutex::new(stdin)),
        });
        {
            let mut status = self.lock_status();
            status.launch_source = Some(launch.source);
        }
        self.emit_status();

        self.spawn_stdout_reader(stdout, generation);
        self.spawn_stderr_reader(stderr);

        let handshake = self.request_with_timeout(
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "clientInfo": {
                    "name": "deepcode-desktop-host",
                    "version": env!("CARGO_PKG_VERSION"),
                    "surface": "desktop"
                }
            }),
            STARTUP_TIMEOUT,
        );
        match handshake {
            Ok(server_info) => {
                if matches!(self.status().phase, SidecarPhase::Crashed) {
                    // The child crashed while the initialize reply was in
                    // flight; keep the crashed state so the scheduled restart
                    // is not cancelled by a late Ready.
                    return Err(BridgeError::new(
                        "SIDECAR_CRASHED",
                        "App Server exited during the initialize handshake".to_string(),
                        true,
                    ));
                }
                self.arm_restart_attempt_reset(generation);
                self.update_status(SidecarStatus {
                    phase: SidecarPhase::Ready,
                    message: None,
                    launch_source: self.status().launch_source,
                    server_info: Some(server_info),
                });
                Ok(self.status())
            }
            Err(error) => {
                // A handshake that never answers is a startup timeout, not an
                // unknown-result mutation: say so, so the shell can offer a
                // retry instead of a generic failure.
                let still_running = matches!(
                    self.lock_process()
                        .as_mut()
                        .map(|process| process.child.try_wait()),
                    Some(Ok(None))
                );
                let error = if still_running
                    && (error.code == "RESULT_UNKNOWN" || error.code == "RESPONSE_TIMEOUT")
                {
                    startup_timeout_error()
                } else {
                    error
                };
                self.mark_crashed(error.message.clone());
                self.force_kill();
                Err(error)
            }
        }
    }

    pub fn request(self: &Arc<Self>, method: &str, params: Value) -> PendingResult {
        let timeout = request_timeout(self.lock_status().server_info.as_ref(), method);
        self.request_with_timeout(method, params, timeout)
    }

    pub fn restart(self: &Arc<Self>) -> Result<SidecarStatus, BridgeError> {
        self.reset_restart_attempts();
        self.shutdown();
        self.start()
    }

    pub fn shutdown(self: &Arc<Self>) {
        if self.lock_process().is_none() {
            self.update_phase(SidecarPhase::Stopped, None);
            return;
        }
        self.update_phase(SidecarPhase::Stopping, None);
        let _ = self.request_with_timeout("shutdown", json!({}), SHUTDOWN_REQUEST_TIMEOUT);

        // The child is a native RPC attachment. Shutdown closes its connection;
        // allow pipe and transport cleanup to finish before reaping the relay.
        // The shared service retains the application and accepted tasks.
        let deadline = Instant::now() + SHUTDOWN_EXIT_GRACE;
        loop {
            let exited = {
                let mut process_slot = self.lock_process();
                match process_slot.as_mut() {
                    Some(process) => match process.child.try_wait() {
                        Ok(Some(_)) => {
                            process_slot.take();
                            true
                        }
                        Ok(None) => false,
                        Err(_) => false,
                    },
                    None => true,
                }
            };
            if exited || Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        self.force_kill();
        self.fail_all(|request| {
            if request.safe {
                BridgeError::new("SIDECAR_STOPPED", "the App Server has stopped", true)
            } else {
                result_unknown(&request.method)
            }
        });
        self.update_status(SidecarStatus {
            phase: SidecarPhase::Stopped,
            message: None,
            launch_source: self.status().launch_source,
            server_info: None,
        });
    }

    fn prepare_for_start(&self) -> Result<(), BridgeError> {
        let mut process = self.lock_process();
        if let Some(active) = process.as_mut() {
            match active.child.try_wait() {
                Ok(Some(_)) => {
                    process.take();
                }
                Ok(None) => {
                    return Err(BridgeError::new(
                        "SIDECAR_ALREADY_RUNNING",
                        "the App Server is already running",
                        false,
                    ));
                }
                Err(error) => {
                    return Err(BridgeError::new(
                        "SIDECAR_STATE_FAILED",
                        format!("could not inspect the App Server process: {error}"),
                        true,
                    ));
                }
            }
        }
        Ok(())
    }

    fn request_with_timeout(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> PendingResult {
        let request_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let safe = is_safe_retry(self.lock_status().server_info.as_ref(), method, &params);
        let (sender, receiver) = mpsc::sync_channel(1);
        self.lock_pending().insert(
            request_id,
            PendingRequest {
                sender,
                method: method.to_owned(),
                safe,
            },
        );

        let message = json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": params,
        });
        let encoded = match serde_json::to_vec(&message) {
            Ok(encoded) => encoded,
            Err(error) => {
                self.lock_pending().remove(&request_id);
                return Err(BridgeError::new(
                    "RPC_ENCODE_FAILED",
                    format!("could not encode request: {error}"),
                    false,
                ));
            }
        };
        let frame_limit = self.frame_limit();
        if encoded.len() > frame_limit {
            self.lock_pending().remove(&request_id);
            return Err(BridgeError::new(
                "REQUEST_TOO_LARGE",
                format!("Request exceeds the service message limit ({frame_limit} bytes)"),
                false,
            ));
        }

        let stdin = {
            let process = self.lock_process();
            process.as_ref().map(|process| Arc::clone(&process.stdin))
        };
        let Some(stdin) = stdin else {
            self.lock_pending().remove(&request_id);
            return Err(BridgeError::new(
                "NOT_CONNECTED",
                "the App Server is not running",
                true,
            ));
        };
        let write_result = {
            let mut writer = stdin
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            writer
                .write_all(&encoded)
                .and_then(|_| writer.write_all(b"\n"))
                .and_then(|_| writer.flush())
        };
        if let Err(error) = write_result {
            self.lock_pending().remove(&request_id);
            let _ = self.app.emit(
                "deepcode://sidecar-log",
                format!("could not write to the App Server: {error}"),
            );
            // The pipe is gone: the sidecar cannot answer any more, so hand it
            // to the crash supervisor instead of leaving the bridge Ready.
            if matches!(
                self.status().phase,
                SidecarPhase::Starting | SidecarPhase::Ready
            ) {
                self.mark_crashed("the App Server pipe closed".into());
            }
            return Err(pipe_closed_error());
        }

        match receiver.recv_timeout(timeout) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.lock_pending().remove(&request_id);
                if safe {
                    Err(BridgeError::new(
                        "RESPONSE_TIMEOUT",
                        format!("{method} did not respond before the timeout"),
                        true,
                    ))
                } else {
                    Err(result_unknown(method))
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if safe {
                    Err(BridgeError::new(
                        "CONNECTION_LOST",
                        "the App Server response channel closed",
                        true,
                    ))
                } else {
                    Err(result_unknown(method))
                }
            }
        }
    }

    fn spawn_stdout_reader<R>(self: &Arc<Self>, stdout: R, generation: u64)
    where
        R: std::io::Read + Send + 'static,
    {
        let bridge = Arc::clone(self);
        thread::Builder::new()
            .name("deepcode-sidecar-stdout".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    let mut line = Vec::new();
                    match reader.read_until(b'\n', &mut line) {
                        Ok(0) => break,
                        Ok(_) => {
                            // The trailing newline is framing, not payload.
                            let payload_len = if line.last() == Some(&b'\n') {
                                line.len() - 1
                            } else {
                                line.len()
                            };
                            if payload_len > bridge.frame_limit() {
                                if bridge.is_current_generation(generation) {
                                    bridge.handle_oversized_line(&line);
                                }
                            } else if bridge.is_current_generation(generation) {
                                bridge.handle_stdout_message(&line);
                            } else {
                                break;
                            }
                        }
                        Err(error) => {
                            bridge
                                .mark_crashed(format!("could not read App Server output: {error}"));
                            break;
                        }
                    }
                }
                bridge.handle_stdout_closed(generation);
            })
            .expect("failed to start App Server stdout reader");
    }

    fn spawn_stderr_reader<R>(self: &Arc<Self>, stderr: R)
    where
        R: std::io::Read + Send + 'static,
    {
        let app = self.app.clone();
        thread::Builder::new()
            .name("deepcode-sidecar-stderr".into())
            .spawn(move || {
                for line in BufReader::new(stderr).lines() {
                    match line {
                        Ok(message) => {
                            let _ = app.emit("deepcode://sidecar-log", message);
                        }
                        Err(_) => break,
                    }
                }
            })
            .expect("failed to start App Server stderr reader");
    }

    fn handle_stdout_message(&self, raw: &[u8]) {
        let message: Value = match serde_json::from_slice(raw) {
            Ok(message) => message,
            Err(error) => {
                let _ = self.app.emit(
                    "deepcode://sidecar-log",
                    format!("ignored malformed App Server message: {error}"),
                );
                return;
            }
        };
        if let Some(request_id) = message.get("id").and_then(Value::as_u64) {
            let request = self.lock_pending().remove(&request_id);
            if let Some(request) = request {
                let result = response_result(&message);
                let _ = request.sender.send(result);
            }
            return;
        }
        if message.get("method").and_then(Value::as_str).is_some() {
            let _ = self.app.emit("deepcode://rpc-notification", message);
        }
    }

    /// A single oversized frame must never take the bridge down: fail the
    /// request it answers with a typed error (when we can read its id) and
    /// keep reading the stream.
    fn handle_oversized_line(&self, raw: &[u8]) {
        let limit = self.frame_limit();
        let _ = self.app.emit(
            "deepcode://sidecar-log",
            format!("skipped an App Server message above the {limit}-byte frame limit"),
        );
        if let Ok(message) = serde_json::from_slice::<Value>(raw) {
            if let Some(request_id) = message.get("id").and_then(Value::as_u64) {
                if let Some(request) = self.lock_pending().remove(&request_id) {
                    let _ = request.sender.send(Err(BridgeError::new(
                        "FRAME_TOO_LARGE",
                        format!(
                            "the App Server response exceeded the {limit}-byte frame limit"
                        ),
                        false,
                    )));
                }
            }
        }
    }

    fn frame_limit(&self) -> usize {
        max_frame_bytes(self.lock_status().server_info.as_ref())
    }

    fn reset_restart_attempts(&self) {
        *self
            .restart_attempts
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = 0;
    }

    /// Clear the crash-restart counter only after the sidecar has stayed ready
    /// for a sustained stretch; a crash loop never reaches this point.
    fn arm_restart_attempt_reset(self: &Arc<Self>, generation: u64) {
        let bridge = Arc::clone(self);
        let _ = thread::Builder::new()
            .name("deepcode-sidecar-healthy".into())
            .spawn(move || {
                thread::sleep(AUTO_RESTART_HEALTHY_UPTIME);
                if bridge.is_current_generation(generation)
                    && matches!(bridge.status().phase, SidecarPhase::Ready)
                {
                    bridge.reset_restart_attempts();
                }
            });
    }

    /// After an unexpected crash, restart the App Server with bounded
    /// exponential backoff so a long session recovers without a manual click.
    fn schedule_auto_restart(self: &Arc<Self>) {
        let attempt = {
            let mut attempts = self
                .restart_attempts
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *attempts += 1;
            *attempts
        };
        if attempt > AUTO_RESTART_MAX_ATTEMPTS {
            let _ = self.app.emit(
                "deepcode://sidecar-log",
                format!(
                    "giving up automatic App Server restart after {AUTO_RESTART_MAX_ATTEMPTS} attempts"
                ),
            );
            return;
        }
        let delay = auto_restart_delay(attempt);
        let generation = self.generation.load(Ordering::Acquire);
        let bridge = Arc::clone(self);
        let _ = thread::Builder::new()
            .name("deepcode-sidecar-restart".into())
            .spawn(move || {
                thread::sleep(delay);
                if !bridge.is_current_generation(generation)
                    || !matches!(bridge.status().phase, SidecarPhase::Crashed)
                {
                    return;
                }
                bridge.force_kill();
                if let Err(error) = bridge.start() {
                    let _ = bridge.app.emit(
                        "deepcode://sidecar-log",
                        format!("automatic App Server restart failed: {error}"),
                    );
                }
            });
    }

    fn handle_stdout_closed(self: &Arc<Self>, generation: u64) {
        if !self.is_current_generation(generation) {
            return;
        }
        let phase = self.status().phase;
        self.fail_all(|request| {
            if request.safe {
                BridgeError::new(
                    "CONNECTION_LOST",
                    "the App Server output stream closed",
                    true,
                )
            } else {
                result_unknown(&request.method)
            }
        });
        match phase {
            SidecarPhase::Stopping | SidecarPhase::Stopped => {
                self.update_phase(SidecarPhase::Stopped, None);
            }
            SidecarPhase::Crashed => {}
            SidecarPhase::Starting | SidecarPhase::Ready => {
                self.mark_crashed("the App Server exited unexpectedly".into());
            }
        }
    }

    fn fail_all(&self, make_error: impl Fn(&PendingRequest) -> BridgeError) {
        let pending = std::mem::take(&mut *self.lock_pending());
        for (_, request) in pending {
            let _ = request.sender.send(Err(make_error(&request)));
        }
    }

    fn force_kill(&self) {
        if let Some(mut process) = self.lock_process().take() {
            let _ = process.child.kill();
            let _ = process.child.wait();
        }
    }

    fn mark_crashed(self: &Arc<Self>, message: String) {
        self.update_status(SidecarStatus {
            phase: SidecarPhase::Crashed,
            message: Some(message),
            launch_source: self.status().launch_source,
            server_info: self.status().server_info,
        });
        self.schedule_auto_restart();
    }

    fn update_phase(&self, phase: SidecarPhase, message: Option<String>) {
        let previous = self.status();
        self.update_status(SidecarStatus {
            phase,
            message,
            launch_source: previous.launch_source,
            server_info: previous.server_info,
        });
    }

    fn update_status(&self, status: SidecarStatus) {
        *self.lock_status() = status;
        self.emit_status();
    }

    fn emit_status(&self) {
        let _ = self.app.emit("deepcode://sidecar-state", self.status());
    }

    fn lock_process(&self) -> MutexGuard<'_, Option<SidecarProcess>> {
        self.process
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_pending(&self) -> MutexGuard<'_, HashMap<u64, PendingRequest>> {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_status(&self) -> MutexGuard<'_, SidecarStatus> {
        self.status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn is_current_generation(&self, generation: u64) -> bool {
        self.generation.load(Ordering::Acquire) == generation
    }
}

/// A side-effecting request whose result is unknown: it may have been
/// applied. Never reported as retryable; the caller must inspect state,
/// exactly like the web adapter does (resultUnknownError in errors.ts).
/// The error the shell shows when the App Server never answers the handshake.
fn startup_timeout_error() -> BridgeError {
    BridgeError::new(
        "STARTUP_TIMEOUT",
        format!(
            "The local app server did not start within {} seconds.",
            STARTUP_TIMEOUT.as_secs()
        ),
        true,
    )
}

/// The one sentence for a request that found the App Server's stdin closed.
/// The OS error text (for example Windows "pipe is being closed (os error
/// 232)") goes to the sidecar log; the supervisor restarts the service.
fn pipe_closed_error() -> BridgeError {
    BridgeError::new(
        "SIDECAR_WRITE_FAILED",
        "The local App Server stopped answering; Dirgha is restarting it.",
        true,
    )
}

fn result_unknown(method: &str) -> BridgeError {
    BridgeError::new(
        "RESULT_UNKNOWN",
        format!(
            "{method} may have been applied. Reconnect and inspect its state before trying again."
        ),
        false,
    )
    .with_data(json!({"method": method}))
}

/// Whether the service's retry policy allows resending `method` after a
/// lost response: a read method, or a keyed submission carrying a
/// non-empty idempotency key. Mirrors the web adapter's rule
/// (isSafeRetryRequest in desktop/src/rpc/errors.ts) so neither host
/// auto-retries a side-effecting request.
fn is_safe_retry(server_info: Option<&Value>, method: &str, params: &Value) -> bool {
    let policy = server_info.and_then(|info| info.pointer("/capabilities/requestRetry"));
    if let Some(read_methods) = policy
        .and_then(|p| p.get("readMethods"))
        .and_then(|r| r.as_array())
    {
        if read_methods.iter().any(|m| m.as_str() == Some(method)) {
            return true;
        }
    }
    if let Some(key) = policy
        .and_then(|p| p.get("keyedMethods"))
        .and_then(|k| k.get(method))
        .and_then(|v| v.as_str())
    {
        return params
            .get(key)
            .and_then(|v| v.as_str())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
    }
    false
}

fn response_result(message: &Value) -> PendingResult {
    if let Some(result) = message.get("result") {
        return Ok(result.clone());
    }
    let error = message.get("error").ok_or_else(|| {
        BridgeError::new(
            "INVALID_RPC_RESPONSE",
            "App Server response contained neither result nor error",
            false,
        )
    })?;
    let data = error.get("data").cloned().unwrap_or(Value::Null);
    let stable_code = data
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("RPC_ERROR");
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("App Server request failed");
    let retryable = data
        .get("retryable")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    Err(BridgeError::new(stable_code, message, retryable).with_data(data))
}

fn resolve_launch_spec(app: &AppHandle) -> Result<LaunchSpec, BridgeError> {
    if let Some(configured) = env::var_os("DIRGHA_APP_SERVER_PATH") {
        let path = PathBuf::from(configured);
        if path.is_file() {
            return Ok(binary_launch(path, "DIRGHA_APP_SERVER_PATH"));
        }
        return Err(BridgeError::new(
            "SIDECAR_NOT_FOUND",
            format!(
                "DIRGHA_APP_SERVER_PATH does not point to a file: {}",
                path.display()
            ),
            false,
        ));
    }

    let binary_name = if cfg!(windows) {
        "deepcode-app-server.exe".to_owned()
    } else {
        "deepcode-app-server".to_owned()
    };

    #[cfg(debug_assertions)]
    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    #[cfg(debug_assertions)]
    if let Some(launch) = source_virtualenv_launch(&repository) {
        return Ok(launch);
    }

    if let Ok(resource_dir) = app.path().resource_dir() {
        let resource_binary = resource_dir.join("app-server").join(&binary_name);
        if resource_binary.is_file() {
            return Ok(binary_launch(
                resource_binary,
                "bundled App Server resource",
            ));
        }
    }

    #[cfg(debug_assertions)]
    {
        let source_bundle = repository
            .join("desktop/build/sidecar/dist/deepcode-app-server")
            .join(&binary_name);
        if source_bundle.is_file() {
            return Ok(binary_launch(source_bundle, "source App Server bundle"));
        }
    }

    #[cfg(debug_assertions)]
    const MISSING_SIDECAR_MESSAGE: &str =
        "could not find a bundled App Server or a source development runtime";
    #[cfg(not(debug_assertions))]
    const MISSING_SIDECAR_MESSAGE: &str = "the bundled App Server resource is missing";
    Err(BridgeError::new(
        "SIDECAR_NOT_FOUND",
        MISSING_SIDECAR_MESSAGE,
        false,
    ))
}

#[cfg(debug_assertions)]
fn source_virtualenv_launch(repository: &Path) -> Option<LaunchSpec> {
    if !repository.join("app_server/__main__.py").is_file() {
        return None;
    }
    let virtualenv_python = if cfg!(windows) {
        repository.join(".venv/Scripts/python.exe")
    } else {
        repository.join(".venv/bin/python")
    };
    virtualenv_python.is_file().then(|| LaunchSpec {
        program: virtualenv_python,
        args: [vec!["-m".into(), "app_server".into()], database_args()].concat(),
        current_dir: Some(repository.to_path_buf()),
        source: "source virtualenv".into(),
    })
}

fn binary_launch(program: PathBuf, source: &str) -> LaunchSpec {
    LaunchSpec {
        program,
        args: database_args(),
        current_dir: None,
        source: source.into(),
    }
}

fn database_args() -> Vec<String> {
    env::var_os("DIRGHA_DATABASE_PATH")
        .filter(|value| !value.is_empty())
        .map(|value| {
            vec![
                "--database".into(),
                PathBuf::from(value).to_string_lossy().into_owned(),
            ]
        })
        .unwrap_or_default()
}

/// Creation flags the App Server is launched with: CREATE_NO_WINDOW on
/// Windows, none on any other host.
fn sidecar_creation_flags() -> u32 {
    if cfg!(windows) {
        CREATE_NO_WINDOW
    } else {
        0
    }
}

/// Configure a child process to launch without a visible console window on
/// Windows (D-09).
///
/// Architecture note: the release desktop host uses `windows_subsystem =
/// "windows"` and has no console of its own, so any console-mode child
/// (`deepcode-app-server.exe`, `nvidia-smi`, `dirgha.cmd`/`dirgha.exe`, or LSP
/// servers) spawned with default flags creates a visible black console window.
/// Setting `CREATE_NO_WINDOW` (`0x0800_0000`) suppresses that window across the
/// child tree. Off Windows this is a strict no-op, guarded by `debug_assert_eq!`.
pub(crate) fn hide_console_window(command: &mut Command) {
    let flags = sidecar_creation_flags();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(flags);
    }
    #[cfg(not(windows))]
    {
        debug_assert_eq!(flags, 0, "no sidecar creation flags exist off Windows");
        let _ = command;
    }
}

#[cfg(windows)]
const PATH_LIST_SEPARATOR: &str = ";";
#[cfg(not(windows))]
const PATH_LIST_SEPARATOR: &str = ":";

/// Strip the AppImage launcher environment from the sidecar command before
/// it is spawned.
///
/// The rules are owned by `dirgha_core::exec_env` — the same module
/// `dirgha-hostd scrub-env` exposes and the Python sidecar checks itself
/// against — so the host and the service cannot drift. This function only
/// applies the delta the shared module returns.
pub(crate) fn scrub_launcher_env(command: &mut Command) {
    let appdir = env::var("APPDIR").unwrap_or_default();
    scrub_launcher_env_with(command, &appdir, |name| env::var(name).ok());
}

/// Test seam: the same rules, but reading from `lookup` instead of the
/// process environment, so tests never mutate the process.
fn scrub_launcher_env_with(
    command: &mut Command,
    appdir: &str,
    lookup: impl Fn(&str) -> Option<String>,
) {
    let delta = scrub_delta(appdir, &lookup);
    for name in delta.remove {
        command.env_remove(name);
    }
    for (name, value) in delta.set {
        command.env(name, value);
    }
}

/// Compute the shared scrub delta for the environment names the rules cover.
fn scrub_delta(appdir: &str, lookup: &impl Fn(&str) -> Option<String>) -> ScrubDelta {
    let env: BTreeMap<String, String> = INTERPRETER_VARS
        .iter()
        .chain(PATH_LIST_VARS.iter())
        .chain(APPIMAGE_SCOPED_VARS.iter())
        .filter_map(|name| lookup(name).map(|value| ((*name).to_owned(), value)))
        .collect();
    core_scrub_launcher_env(
        &env,
        if appdir.is_empty() { None } else { Some(appdir) },
        PATH_LIST_SEPARATOR
            .chars()
            .next()
            .expect("the path-list separator is a single character"),
    )
}

/// Bounded exponential backoff for the automatic sidecar restart: 500 ms,
/// 1 s, 2 s, 4 s, 8 s, then capped at 15 s.
fn auto_restart_delay(attempt: u32) -> Duration {
    AUTO_RESTART_BASE_DELAY
        .saturating_mul(1u32 << attempt.saturating_sub(1).min(5))
        .min(AUTO_RESTART_MAX_DELAY)
}

/// Frame limit negotiated from the service's `initialize` reply. Falls back
/// to the App Server's own 4 MiB frame cap when the service sends none or an
/// implausible value.
fn max_frame_bytes(server_info: Option<&Value>) -> usize {
    server_info
        .and_then(|info| info.pointer("/capabilities/maxMessageBytes"))
        .and_then(Value::as_u64)
        .map(|bytes| bytes as usize)
        .filter(|bytes| (MIN_MAX_MESSAGE_BYTES..=MAX_MAX_MESSAGE_BYTES).contains(bytes))
        .unwrap_or(DEFAULT_MAX_MESSAGE_BYTES)
}

/// How long to wait for `method`, from the budgets the service sent in its
/// `initialize` reply. A service too old to send them gets the old waits.
fn request_timeout(server_info: Option<&Value>, method: &str) -> Duration {
    let budgets = server_info.and_then(|info| info.pointer("/capabilities/requestTimeouts"));
    let seconds = budgets.and_then(|budgets| {
        budgets
            .get("methodSeconds")
            .and_then(|methods| methods.get(method))
            .or_else(|| budgets.get("defaultSeconds"))
            .and_then(Value::as_f64)
    });
    match seconds {
        Some(seconds) if seconds > 0.0 && seconds <= 3600.0 => {
            Duration::from_secs_f64(seconds) + RESPONSE_MARGIN
        }
        _ if method == "provider/test" => Duration::from_secs(125),
        _ => REQUEST_TIMEOUT,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_timeout_is_fifteen_seconds_with_an_actionable_code() {
        assert_eq!(STARTUP_TIMEOUT, Duration::from_secs(15));
        let error = startup_timeout_error();
        assert_eq!(error.code, "STARTUP_TIMEOUT");
        assert!(error.retryable);
        assert!(error.message.contains("15 seconds"));
    }

    #[test]
    fn waits_as_long_as_the_service_allows_each_method() {
        let info = json!({"capabilities": {"requestTimeouts": {
            "defaultSeconds": 25.0,
            "methodSeconds": {"thread/context/compact": 600.0}
        }}});
        assert_eq!(
            request_timeout(Some(&info), "thread/context/compact"),
            Duration::from_secs(605)
        );
        assert_eq!(request_timeout(Some(&info), "thread/list"), REQUEST_TIMEOUT);

        let older = json!({"capabilities": {}});
        assert_eq!(
            request_timeout(Some(&older), "provider/test"),
            Duration::from_secs(125)
        );
        assert_eq!(
            request_timeout(Some(&older), "thread/context/compact"),
            REQUEST_TIMEOUT
        );
        assert_eq!(request_timeout(None, "thread/list"), REQUEST_TIMEOUT);
    }

    #[test]
    fn extracts_stable_application_error() {
        let result = response_result(&json!({
            "jsonrpc": "2.0",
            "id": 7,
            "error": {
                "code": -32000,
                "message": "project is missing",
                "data": {"code": "NOT_FOUND", "retryable": false}
            }
        }));
        let error = result.unwrap_err();
        assert_eq!(error.code, "NOT_FOUND");
        assert_eq!(error.message, "project is missing");
        assert!(!error.retryable);
    }

    #[test]
    fn rejects_malformed_response() {
        let error = response_result(&json!({"jsonrpc": "2.0", "id": 1})).unwrap_err();
        assert_eq!(error.code, "INVALID_RPC_RESPONSE");
    }

    #[test]
    fn falls_back_to_the_shared_rpc_error_code() {
        let error = response_result(&json!({
            "jsonrpc": "2.0",
            "id": 9,
            "error": {"code": -32603, "message": "internal error"}
        }))
        .unwrap_err();
        assert_eq!(error.code, "RPC_ERROR");
        assert_eq!(error.message, "internal error");
        assert!(!error.retryable);
    }

    #[test]
    fn safe_retry_follows_the_service_policy() {
        let info = json!({"capabilities": {"requestRetry": {
            "default": "never",
            "readMethods": ["project/list"],
            "keyedMethods": {"turn/start": "messageId"}
        }}});
        assert!(is_safe_retry(Some(&info), "project/list", &json!({})));
        assert!(is_safe_retry(
            Some(&info),
            "turn/start",
            &json!({"messageId": "x"})
        ));
        assert!(!is_safe_retry(
            Some(&info),
            "turn/start",
            &json!({"messageId": "   "})
        ));
        assert!(!is_safe_retry(Some(&info), "settings/update", &json!({})));
        assert!(!is_safe_retry(None, "project/list", &json!({})));
        let no_policy = json!({"capabilities": {}});
        assert!(!is_safe_retry(Some(&no_policy), "project/list", &json!({})));
    }

    #[test]
    fn sidecar_console_flag_matches_win32_create_no_window() {
        // The same value subprocess.CREATE_NO_WINDOW gives the vendored CLI
        // service (app_server/_upstream/cli/service_cli.py) and the Win32
        // header define: pin it so a typo cannot silently change the launch.
        assert_eq!(CREATE_NO_WINDOW, 0x0800_0000);
    }

    #[test]
    fn sidecar_console_flags_are_set_only_on_windows() {
        let flags = sidecar_creation_flags();
        if cfg!(windows) {
            assert_eq!(flags, CREATE_NO_WINDOW);
        } else {
            assert_eq!(flags, 0);
        }
    }

    #[test]
    fn sidecar_console_hiding_preserves_program_and_args() {
        // Runs the real helper on every platform: hiding the console may
        // only ever add creation flags, never disturb the launch itself.
        let mut command = Command::new("/bin/true");
        command.arg("--probe");
        hide_console_window(&mut command);
        assert_eq!(command.get_program(), std::ffi::OsStr::new("/bin/true"));
        assert_eq!(command.get_args().count(), 1);
    }

    fn command_env(command: &Command, key: &str) -> Option<Option<String>> {
        command
            .get_envs()
            .find(|(name, _)| *name == std::ffi::OsStr::new(key))
            .map(|(_, value)| value.map(|value| value.to_string_lossy().into_owned()))
    }

    fn lookup_from<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        }
    }

    fn joined(parts: &[&str]) -> String {
        parts.join(PATH_LIST_SEPARATOR)
    }

    #[test]
    fn scrub_strips_bundled_entries_and_keeps_host_entries() {
        let appdir = "/tmp/app.AppDir";
        let path = joined(&[
            "/tmp/.mount_Dirgha123/usr/bin",
            "/usr/local/bin",
            "/tmp/app.AppDir/bin",
            "/tmp/app-other/bin",
            "/usr/bin",
        ]);
        let ld_library_path = joined(&[
            "/home/user/squashfs-root/lib",
            "/usr/lib/x86_64-linux-gnu",
        ]);
        let xdg_data_dirs = joined(&["/usr/local/share", "/usr/share"]);
        let env = [
            ("PATH", path.as_str()),
            ("LD_LIBRARY_PATH", ld_library_path.as_str()),
            ("XDG_DATA_DIRS", xdg_data_dirs.as_str()),
            ("PYTHONHOME", "/tmp/app.AppDir/usr"),
            ("PYTHONPATH", "/tmp/app.AppDir/usr/lib/python3.12"),
            ("PYTHONSTARTUP", "/tmp/app.AppDir/startup.py"),
            ("GTK_DATA_PREFIX", appdir),
            ("GTK_EXE_PREFIX", "/usr"),
            ("GTK_PATH", "/tmp/.mount_Dirgha123/usr/lib/gtk-3.0"),
            ("GTK_IM_MODULE_FILE", "/home/user/squashfs-root/lib/gtk.immodules"),
            (
                "GDK_PIXBUF_MODULE_FILE",
                "/home/user/squashfs-root/lib/loaders.cache",
            ),
            ("GSETTINGS_SCHEMA_DIR", "/usr/share/glib-2.0/schemas"),
            ("GI_TYPELIB_PATH", "/tmp/app.AppDir/usr/lib/girepository-1.0"),
            ("GIO_MODULE_DIR", "/tmp/app.AppDir/usr/lib/gio/modules"),
        ];
        let mut command = Command::new("/bin/true");
        scrub_launcher_env_with(&mut command, appdir, lookup_from(&env));

        assert_eq!(
            command_env(&command, "PATH"),
            Some(Some(joined(&[
                "/usr/local/bin",
                "/tmp/app-other/bin",
                "/usr/bin"
            ])))
        );
        assert_eq!(
            command_env(&command, "LD_LIBRARY_PATH"),
            Some(Some("/usr/lib/x86_64-linux-gnu".into()))
        );
        // Unchanged host values are left inherited rather than re-exported.
        assert_eq!(command_env(&command, "XDG_DATA_DIRS"), None);
        for name in INTERPRETER_VARS {
            assert_eq!(
                command_env(&command, name),
                Some(None),
                "{name} should be removed"
            );
        }
        for name in [
            "GTK_DATA_PREFIX",
            "GTK_PATH",
            "GTK_IM_MODULE_FILE",
            "GDK_PIXBUF_MODULE_FILE",
            "GI_TYPELIB_PATH",
            "GIO_MODULE_DIR",
        ] {
            assert_eq!(
                command_env(&command, name),
                Some(None),
                "{name} should be removed"
            );
        }
        for name in ["GTK_EXE_PREFIX", "GSETTINGS_SCHEMA_DIR"] {
            assert_eq!(command_env(&command, name), None, "{name} should be kept");
        }
    }

    #[test]
    fn scrub_removes_path_vars_with_only_bundled_entries() {
        let appdir = "/tmp/app.AppDir";
        let path = joined(&["/tmp/.mount_Dirgha123/usr/bin", "/tmp/app.AppDir/bin"]);
        let env = [
            ("PATH", path.as_str()),
            ("LD_LIBRARY_PATH", "/home/user/squashfs-root/lib"),
            ("XDG_DATA_DIRS", "/tmp/app.AppDir/share"),
            ("GTK_PATH", "/tmp/app.AppDir/usr/lib/gtk-3.0"),
        ];
        let mut command = Command::new("/bin/true");
        scrub_launcher_env_with(&mut command, appdir, lookup_from(&env));

        assert_eq!(command_env(&command, "PATH"), Some(None));
        assert_eq!(command_env(&command, "LD_LIBRARY_PATH"), Some(None));
        assert_eq!(command_env(&command, "XDG_DATA_DIRS"), Some(None));
        assert_eq!(command_env(&command, "GTK_PATH"), Some(None));
    }

    #[test]
    fn scrub_is_a_no_op_for_host_env_without_appdir() {
        let path = joined(&["/usr/local/bin", "/usr/bin"]);
        let xdg_data_dirs = joined(&["/usr/local/share", "/usr/share"]);
        let env = [
            ("PATH", path.as_str()),
            ("LD_LIBRARY_PATH", "/usr/lib/x86_64-linux-gnu"),
            ("XDG_DATA_DIRS", xdg_data_dirs.as_str()),
            ("GTK_DATA_PREFIX", "/usr"),
            ("GTK_PATH", "/usr/lib/gtk-3.0"),
            ("GSETTINGS_SCHEMA_DIR", "/usr/share/glib-2.0/schemas"),
        ];
        let mut command = Command::new("/bin/true");
        scrub_launcher_env_with(&mut command, "", lookup_from(&env));

        for name in PATH_LIST_VARS {
            assert_eq!(command_env(&command, name), None, "{name} should be untouched");
        }
        for name in APPIMAGE_SCOPED_VARS {
            assert_eq!(command_env(&command, name), None, "{name} should be untouched");
        }
    }

    #[test]
    fn scrub_still_removes_interpreter_vars_without_appdir() {
        let path = joined(&["/usr/bin", "/tmp/.mount_Dirgha123/usr/bin"]);
        let env = [
            ("PATH", path.as_str()),
            ("PYTHONHOME", "/opt/python"),
            ("PYTHONPATH", "/opt/python/lib"),
            ("PYTHONSTARTUP", "/opt/python/startup.py"),
        ];
        let mut command = Command::new("/bin/true");
        scrub_launcher_env_with(&mut command, "", lookup_from(&env));

        for name in INTERPRETER_VARS {
            assert_eq!(command_env(&command, name), Some(None));
        }
        assert_eq!(command_env(&command, "PATH"), Some(Some("/usr/bin".into())));
    }

    // Shared with app_server/test_env_scrub.py and, from phase 1 on, the
    // dirgha-core exec-env module: one fixture, three implementations.
    const PARITY_FIXTURE: &str =
        include_str!("../../../fixtures/exec-env/launcher-scrub-v1.json");

    #[test]
    fn scrub_matches_shared_parity_fixture() {
        let fixture: Value =
            serde_json::from_str(PARITY_FIXTURE).expect("parity fixture must be valid JSON");
        assert_eq!(
            fixture["schema"].as_str(),
            Some("dirgha.exec-env/v1"),
            "unexpected parity fixture schema"
        );
        let cases = fixture["cases"]
            .as_array()
            .expect("parity fixture must contain a cases array");
        assert!(cases.len() >= 5, "parity fixture needs at least 5 cases");
        assert!(
            cases
                .iter()
                .any(|case| case["name"].as_str() == Some("appdir_boundary_sibling")),
            "parity fixture must keep pinning the appdir boundary case"
        );

        let mut executed = 0;
        for case in cases {
            let name = case["name"].as_str().unwrap_or("<unnamed>");
            if case["pathSeparator"].as_str().unwrap_or(":") != PATH_LIST_SEPARATOR {
                // The fixture carries both the POSIX ':' and the Windows ';'
                // case; each platform asserts only the one it runs with.
                continue;
            }
            let appdir = case["appdir"].as_str().unwrap_or_default();
            let env = case["env"].as_object().expect("case env must be an object");
            let pairs: Vec<(&str, &str)> = env
                .iter()
                .map(|(key, value)| {
                    (
                        key.as_str(),
                        value.as_str().expect("env values must be strings"),
                    )
                })
                .collect();
            let expected = &case["expected"];
            let remove: Vec<&str> = expected["remove"]
                .as_array()
                .expect("expected.remove must be an array")
                .iter()
                .map(|key| key.as_str().expect("removed keys must be strings"))
                .collect();
            let set = expected["set"]
                .as_object()
                .expect("expected.set must be an object");

            let mut command = Command::new("/bin/true");
            scrub_launcher_env_with(&mut command, appdir, lookup_from(&pairs));

            for key in remove.iter().copied() {
                assert_eq!(
                    command_env(&command, key),
                    Some(None),
                    "{name}: {key} should be removed"
                );
            }
            for (key, value) in set {
                let value = value.as_str().expect("set values must be strings");
                assert_eq!(
                    command_env(&command, key),
                    Some(Some(value.to_owned())),
                    "{name}: {key} should be rewritten to {value}"
                );
            }
            for key in env.keys() {
                if remove.contains(&key.as_str())
                    || set.contains_key(key)
                    || INTERPRETER_VARS.contains(&key.as_str())
                {
                    continue;
                }
                // Not in the delta: the host value stays inherited, which is
                // why the scrub is allowed to leave it out of the command.
                assert_eq!(
                    command_env(&command, key),
                    None,
                    "{name}: {key} should stay inherited"
                );
            }
            executed += 1;
        }
        assert!(
            executed > 0,
            "no parity case matched this platform's path separator"
        );
    }

    #[test]
    fn auto_restart_backoff_is_bounded() {
        assert_eq!(auto_restart_delay(1), Duration::from_millis(500));
        assert_eq!(auto_restart_delay(2), Duration::from_millis(1_000));
        assert_eq!(auto_restart_delay(3), Duration::from_millis(2_000));
        assert_eq!(auto_restart_delay(4), Duration::from_millis(4_000));
        assert_eq!(auto_restart_delay(5), Duration::from_millis(8_000));
        assert_eq!(auto_restart_delay(6), AUTO_RESTART_MAX_DELAY);
        assert_eq!(auto_restart_delay(50), AUTO_RESTART_MAX_DELAY);
    }

    #[test]
    fn closed_pipe_reports_a_restart_not_the_os_error() {
        let error = pipe_closed_error();
        assert_eq!(error.code, "SIDECAR_WRITE_FAILED");
        assert!(error.retryable);
        assert!(error.message.contains("restarting"));
        assert!(!error.message.to_lowercase().contains("os error"));
    }

    #[test]
    fn frame_limit_defaults_to_the_app_server_four_mebibytes() {
        assert_eq!(max_frame_bytes(None), 4 * 1024 * 1024);
        assert_eq!(
            max_frame_bytes(Some(&json!({"capabilities": {}}))),
            4 * 1024 * 1024
        );
    }

    #[test]
    fn frame_limit_uses_the_limit_the_service_negotiates() {
        let info = json!({"capabilities": {"maxMessageBytes": 8 * 1024 * 1024}});
        assert_eq!(max_frame_bytes(Some(&info)), 8 * 1024 * 1024);
    }

    #[test]
    fn frame_limit_ignores_implausible_negotiated_values() {
        let tiny = json!({"capabilities": {"maxMessageBytes": 16}});
        assert_eq!(max_frame_bytes(Some(&tiny)), 4 * 1024 * 1024);
        let huge = json!({"capabilities": {"maxMessageBytes": 1024u64 * 1024 * 1024}});
        assert_eq!(max_frame_bytes(Some(&huge)), 4 * 1024 * 1024);
        let negative = json!({"capabilities": {"maxMessageBytes": -1}});
        assert_eq!(max_frame_bytes(Some(&negative)), 4 * 1024 * 1024);
    }
}
