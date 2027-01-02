//! LSP process bridge (desktop native).
//!
//! The webview cannot spawn processes, so the editor's language server is
//! launched here. Two rules keep this boundary safe:
//!
//! - **argv-only, allowlisted.** The renderer names a `command` + `args`
//!   pair; it is refused unless it matches, exactly, one entry in
//!   [`LSP_SERVERS`], the language → server table below. Nothing is ever
//!   passed through a shell, and no arbitrary binary is reachable.
//! - **Group-killed.** On Unix the child is placed in its own process group
//!   so killing it (or closing the window) reaps the server *and* anything it
//!   spawned (rust-analyzer's proc-macro server, for example). Windows kills
//!   the direct child.
//!
//! Stdout and stderr stream to the renderer line-by-line as Tauri events
//! (`deepcode://lsp-stdout`, `deepcode://lsp-stderr`, `deepcode://lsp-exit`);
//! stderr is bounded so a chatty server cannot flood the webview.

use crate::sidecar::BridgeError;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

/// Total stderr bytes a single server may emit before lines are dropped.
const MAX_STDERR_BYTES: u64 = 1 << 20;
/// Longest line we forward from either stream.
const MAX_LINE_BYTES: usize = 1024 * 1024;
/// How long `kill` waits for a graceful SIGTERM before SIGKILL.
const KILL_GRACE_MS: u64 = 300;

fn refusal(code: &str, message: impl Into<String>) -> BridgeError {
    BridgeError::new(code, message, false)
}

/// One allowlisted server, keyed by language for documentation and review.
struct ServerSpec {
    /// Documents which language this `(command, args)` pair belongs to; the
    /// match itself is on `(command, args)`, so the field is documentation.
    #[allow(dead_code)]
    language: &'static str,
    command: &'static str,
    args: &'static [&'static str],
}

/// The complete spawn surface. A `(command, args)` pair that is not here is
/// refused before `Command::new` is ever called. Mirrors the desktop LSP
/// registry (`DEFAULT_LSP_SERVERS`): no auto-install, no PATH probing.
const LSP_SERVERS: &[ServerSpec] = &[
    ServerSpec { language: "typescript", command: "typescript-language-server", args: &["--stdio"] },
    ServerSpec { language: "typescriptreact", command: "typescript-language-server", args: &["--stdio"] },
    ServerSpec { language: "javascript", command: "typescript-language-server", args: &["--stdio"] },
    ServerSpec { language: "javascriptreact", command: "typescript-language-server", args: &["--stdio"] },
    ServerSpec { language: "python", command: "pyright-langserver", args: &["--stdio"] },
    ServerSpec { language: "rust", command: "rust-analyzer", args: &[] },
    ServerSpec { language: "go", command: "gopls", args: &["serve"] },
];

pub(crate) fn lsp_command(command: &str, args: &[String], cwd: &std::path::Path) -> Command {
    let mut child_cmd = Command::new(command);
    crate::sidecar::hide_console_window(&mut child_cmd);
    child_cmd
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        child_cmd.process_group(0);
    }
    child_cmd
}

fn allowlisted(command: &str, args: &[String]) -> bool {
    LSP_SERVERS.iter().any(|spec| {
        spec.command == command
            && spec.args.len() == args.len()
            && spec.args.iter().zip(args).all(|(want, got)| *want == got)
    })
}

fn canonical_cwd(cwd: &str) -> Result<PathBuf, BridgeError> {
    if cwd.trim().is_empty() {
        return Err(refusal(
            "LSP_INVALID_CWD",
            "a working directory is required to start a language server",
        ));
    }
    let canonical = std::fs::canonicalize(cwd)
        .map_err(|error| refusal("LSP_CWD_NOT_FOUND", format!("could not open `{cwd}`: {error}")))?;
    if !canonical.is_dir() {
        return Err(refusal(
            "LSP_CWD_NOT_DIR",
            "the language server working directory is not a directory",
        ));
    }
    Ok(canonical)
}

/// The spawn answer handed back to the editor.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspSpawned {
    pub handle: u64,
    pub command: String,
    pub args: Vec<String>,
}

type Children = Arc<Mutex<HashMap<u64, LspEntry>>>;

/// What remains in the map once the child's streams are handed to readers.
struct LspEntry {
    stdin: Arc<Mutex<ChildStdin>>,
    /// Held so an explicit kill can reach the child and the reaper can
    /// `try_wait` without blocking any other handle.
    child: Arc<Mutex<Option<Child>>>,
    #[cfg(unix)]
    pgid: i32,
}

pub struct LspHost {
    app: AppHandle,
    children: Children,
    next_handle: AtomicU64,
}

impl LspHost {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            children: Arc::new(Mutex::new(HashMap::new())),
            next_handle: AtomicU64::new(1),
        }
    }

    pub(crate) fn spawn(&self, command: String, args: Vec<String>, cwd: String) -> Result<LspSpawned, BridgeError> {
        if !allowlisted(&command, &args) {
            return Err(refusal(
                "LSP_COMMAND_NOT_ALLOWED",
                format!("`{command}` with those arguments is not an allowlisted language server"),
            ));
        }
        let cwd = canonical_cwd(&cwd)?;
        let mut child_cmd = lsp_command(&command, &args, &cwd);
        let mut child = child_cmd.spawn().map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                refusal(
                    "LSP_NOT_FOUND",
                    format!("`{command}` was not found on PATH; install it and retry"),
                )
            } else {
                BridgeError::new(
                    "LSP_LAUNCH_FAILED",
                    format!("could not launch `{command}`: {error}"),
                    true,
                )
            }
        })?;

        let handle = self.next_handle.fetch_add(1, Ordering::Relaxed);
        #[cfg(unix)]
        let pgid = child.id() as i32;

        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(refusal("LSP_PIPE_FAILED", "the language server stdio pipes were unavailable"));
        };

        let entry = LspEntry {
            stdin: Arc::new(Mutex::new(stdin)),
            child: Arc::new(Mutex::new(Some(child))),
            #[cfg(unix)]
            pgid,
        };
        self.children
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(handle, entry);

        self.spawn_stdout_reader(handle, stdout);
        self.spawn_stderr_reader(handle, stderr);
        self.spawn_reaper(handle);

        Ok(LspSpawned { handle, command, args })
    }

    pub(crate) fn write(&self, handle: u64, data: &str) -> Result<(), BridgeError> {
        let stdin = self
            .children
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&handle)
            .map(|entry| Arc::clone(&entry.stdin))
            .ok_or_else(|| refusal("LSP_NOT_RUNNING", "that language server is not running"))?;
        let mut writer = stdin.lock().unwrap_or_else(|p| p.into_inner());
        writer
            .write_all(data.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|error| {
                BridgeError::new("LSP_WRITE_FAILED", format!("could not write to the server: {error}"), true)
            })
    }

    pub(crate) fn kill(&self, handle: u64) -> Result<(), BridgeError> {
        let entry = self
            .children
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&handle)
            .ok_or_else(|| refusal("LSP_NOT_RUNNING", "that language server is not running"))?;
        kill_entry(&entry);
        Ok(())
    }

    /// Reap every managed server (window close / app exit). Idempotent.
    pub fn kill_all(&self) {
        let drained: Vec<_> = {
            let mut map = self.children.lock().unwrap_or_else(|p| p.into_inner());
            std::mem::take(&mut *map).into_values().collect()
        };
        for entry in drained {
            kill_entry(&entry);
        }
    }

    fn spawn_stdout_reader(&self, handle: u64, stdout: impl std::io::Read + Send + 'static) {
        let app = self.app.clone();
        std::thread::Builder::new()
            .name("deepcode-lsp-stdout".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    let mut line = Vec::new();
                    match reader.read_until(b'\n', &mut line) {
                        Ok(0) => break,
                        Ok(_) => {
                            if line.len() > MAX_LINE_BYTES {
                                line.truncate(MAX_LINE_BYTES);
                            }
                            let text = String::from_utf8_lossy(&line)
                                .trim_end_matches(['\n', '\r'])
                                .to_owned();
                            let _ = app.emit(
                                "deepcode://lsp-stdout",
                                serde_json::json!({ "handle": handle, "line": text }),
                            );
                        }
                        Err(_) => break,
                    }
                }
            })
            .ok();
    }

    fn spawn_stderr_reader(&self, handle: u64, stderr: impl std::io::Read + Send + 'static) {
        let app = self.app.clone();
        std::thread::Builder::new()
            .name("deepcode-lsp-stderr".into())
            .spawn(move || {
                let mut reader = BufReader::new(stderr);
                let mut budget = MAX_STDERR_BYTES;
                loop {
                    let mut line = Vec::new();
                    match reader.read_until(b'\n', &mut line) {
                        Ok(0) => break,
                        Ok(_) => {
                            // Keep draining so the pipe never fills, but stop
                            // forwarding once the stderr budget is spent.
                            let text = String::from_utf8_lossy(&line)
                                .trim_end_matches(['\n', '\r'])
                                .to_owned();
                            if text.len() as u64 <= budget {
                                budget -= text.len() as u64;
                                let _ = app.emit(
                                    "deepcode://lsp-stderr",
                                    serde_json::json!({ "handle": handle, "line": text }),
                                );
                            }
                        }
                        Err(_) => break,
                    }
                }
            })
            .ok();
    }

    fn spawn_reaper(&self, handle: u64) {
        let app = self.app.clone();
        let children = Arc::clone(&self.children);
        let child = {
            let map = self.children.lock().unwrap_or_else(|p| p.into_inner());
            match map.get(&handle) {
                Some(entry) => Arc::clone(&entry.child),
                None => return,
            }
        };
        std::thread::Builder::new()
            .name("deepcode-lsp-reaper".into())
            .spawn(move || {
                let status = loop {
                    let mut guard = child.lock().unwrap_or_else(|p| p.into_inner());
                    match guard.as_mut().map(|c| c.try_wait()) {
                        Some(Ok(Some(status))) => break Some(status),
                        Some(Ok(None)) => {}
                        _ => break None,
                    }
                    drop(guard);
                    std::thread::sleep(std::time::Duration::from_millis(50));
                };
                let (code, signal) = match status {
                    Some(status) => {
                        #[cfg(unix)]
                        let signal = {
                            use std::os::unix::process::ExitStatusExt;
                            status.signal()
                        };
                        #[cfg(not(unix))]
                        let signal: Option<i32> = None;
                        (status.code(), signal)
                    }
                    None => (None, None),
                };
                children.lock().unwrap_or_else(|p| p.into_inner()).remove(&handle);
                let _ = app.emit(
                    "deepcode://lsp-exit",
                    serde_json::json!({ "handle": handle, "code": code, "signal": signal }),
                );
            })
            .ok();
    }
}

fn kill_entry(entry: &LspEntry) {
    #[cfg(unix)]
    {
        unsafe {
            libc::kill(-entry.pgid, libc::SIGTERM);
        }
        std::thread::sleep(std::time::Duration::from_millis(KILL_GRACE_MS));
        unsafe {
            libc::kill(-entry.pgid, libc::SIGKILL);
        }
    }
    #[cfg(not(unix))]
    {
        if let Ok(mut guard) = entry.child.lock() {
            if let Some(child) = guard.as_mut() {
                let _ = child.kill();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lsp_command_hides_console_and_preserves_args_and_cwd() {
        let dir = std::env::temp_dir();
        let args = vec!["--stdio".to_owned()];
        let cmd = lsp_command("typescript-language-server", &args, &dir);
        assert_eq!(
            cmd.get_program(),
            std::ffi::OsStr::new("typescript-language-server")
        );
        assert_eq!(cmd.get_current_dir(), Some(dir.as_path()));
        let collected: Vec<String> = cmd
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(collected, args);
    }

    #[test]
    fn allows_exactly_the_allowlisted_servers() {
        assert!(allowlisted("typescript-language-server", &["--stdio".into()]));
        assert!(allowlisted("rust-analyzer", &[]));
        assert!(allowlisted("gopls", &["serve".into()]));

        // A real binary, but with args no known server takes.
        assert!(!allowlisted("rust-analyzer", &["--stdio".into()]));
        // A binary simply outside the allowlist.
        assert!(!allowlisted("/bin/sh", &[]));
        // Same binary, extra args.
        assert!(!allowlisted("gopls", &["serve".into(), "--verbose".into()]));
        // A shell-injection-shaped command is refused outright.
        assert!(!allowlisted("bash", &["-c".into(), "rm -rf /".into()]));
    }

    #[test]
    fn refuses_a_missing_or_non_directory_cwd() {
        assert!(canonical_cwd("").is_err());
        assert!(canonical_cwd("/definitely/not/a/real/path").is_err());
    }
}