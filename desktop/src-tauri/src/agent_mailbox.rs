//! Agent-panel CLI runner (dirgha-M20).
//!
//! The webview cannot spawn processes, so the desktop panel reaches the
//! existing `dirgha agent` CLI through this one command — the house pattern
//! for native work reached from the frontend (see `rpc_request` in
//! `lib.rs`), with the CLI's JSON as the contract instead of shared-DB
//! access.
//!
//! Safety shape, deliberately boring:
//! - the frontend sends an argv *array*; every element goes through
//!   `Command::arg`, so no element is ever re-parsed by a shell and user
//!   text (message bodies, questions) cannot become shell syntax;
//! - argv[0] must be `agent` — this command exists for the mailbox CLI and
//!   nothing else, and the element/length caps keep a stray frontend bug
//!   from handing the host a giant argument list;
//! - a missing binary is a named error (`AGENT_CLI_NOT_FOUND`), which the
//!   panel renders as its missing-CLI state instead of an empty inbox.
//!
//! The CLI is resolved in one order (`cli_program`): `DIRGHA_CLI_PATH` as an
//! explicit override (useful where the npm shim is a `.cmd` file a plain
//! `Command::new("dirgha")` cannot resolve), then the copy bundled beside the
//! frozen app-server, then `dirgha` on PATH. The bundled copy is what a user
//! without `npm install -g @dirgha/code` gets: `desktop/scripts/build-sidecar.py`
//! copies it into the onedir root that Tauri ships as `app-server/`, which is
//! the same placement `app_server/kernel.py` resolves the kernel from.

use crate::sidecar::BridgeError;
use serde::Serialize;
use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

const CLI_BINARY: &str = "dirgha";

const MAX_ARGV_ELEMENTS: usize = 16;
const MAX_ARGV_BYTES: usize = 128 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCliOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Validate the frontend's argv before anything is spawned. Returns the
/// refusal as a `BridgeError` so the panel can quote the CLI's sibling
/// naming instead of a Rust-side mystery.
fn validate_argv(argv: &[String]) -> Result<(), BridgeError> {
    if argv.is_empty() || argv.len() > MAX_ARGV_ELEMENTS {
        return Err(BridgeError::new(
            "AGENT_CLI_BAD_ARGV",
            format!(
                "expected 1-{MAX_ARGV_ELEMENTS} argv elements; got {}",
                argv.len()
            ),
            false,
        ));
    }
    if argv[0] != "agent" {
        return Err(BridgeError::new(
            "AGENT_CLI_BAD_ARGV",
            format!(
                "the agent panel only runs `dirgha agent ...`; got argv[0]={:?}",
                argv[0]
            ),
            false,
        ));
    }
    for element in argv {
        if element.len() > MAX_ARGV_BYTES {
            return Err(BridgeError::new(
                "AGENT_CLI_BAD_ARGV",
                "an argv element exceeds the 128 KiB cap",
                false,
            ));
        }
    }
    Ok(())
}

/// The CLI's filename on this platform (`dirgha.exe` on Windows only).
fn cli_executable_name() -> &'static str {
    if cfg!(windows) {
        "dirgha.exe"
    } else {
        "dirgha"
    }
}

/// Every bundled CLI filename on this platform, in resolution order.
///
/// A prebuilt single-file CLI is `dirgha.exe` on Windows; the bundled Node CLI
/// ships a `dirgha.cmd` shim there (Node 24 has no single-file SEA builder) and
/// a `dirgha` shell script elsewhere. `CreateProcess` runs the `.cmd` by path,
/// so both spawn through the same `Command::new`.
fn cli_executable_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["dirgha.exe", "dirgha.cmd"]
    } else {
        &["dirgha"]
    }
}

/// `DIRGHA_CLI_PATH`, when it names something. An empty value means "unset",
/// not "run the current directory", so it falls through to the other sources.
fn explicit_cli_path() -> Option<PathBuf> {
    env::var_os("DIRGHA_CLI_PATH")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Where the bundled CLI can sit relative to the app executable.
///
/// Tauri ships the frozen sidecar directory as the `app-server/` resource, and
/// where that lands depends on the bundle: beside the executable on Windows,
/// under `Contents/Resources` on macOS (where the executable is in
/// `Contents/MacOS`), and under `../lib/<product name>` on Linux, where the
/// product name is the executable's own name lowercased.
fn packaged_cli_candidates(executable: &Path) -> Vec<PathBuf> {
    let Some(dir) = executable.parent() else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    for name in cli_executable_names() {
        candidates.push(dir.join("app-server").join(name));
        if let Some(prefix) = dir.parent() {
            candidates.push(prefix.join("Resources").join("app-server").join(name));
            let product = executable
                .file_stem()
                .map(|stem| stem.to_string_lossy().to_lowercase())
                .filter(|stem| !stem.is_empty());
            if let Some(product) = product {
                candidates.push(
                    prefix
                        .join("lib")
                        .join(product)
                        .join("app-server")
                        .join(name),
                );
            }
        }
        candidates.push(dir.join("Resources").join("app-server").join(name));
    }
    candidates
}

/// The bundled CLI beside this executable, if the build put one there.
fn packaged_cli_path() -> Option<PathBuf> {
    let executable = env::current_exe().ok()?;
    packaged_cli_candidates(&executable)
        .into_iter()
        .find(|candidate| candidate.is_file())
}

/// Explicit override, then the bundled copy, then the bare name for PATH.
fn resolve_cli(explicit: Option<PathBuf>, packaged: Option<PathBuf>) -> String {
    explicit
        .or(packaged)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| CLI_BINARY.to_owned())
}

pub(crate) fn cli_program() -> String {
    resolve_cli(explicit_cli_path(), packaged_cli_path())
}

/// Spawn `dirgha <argv...>` and hand back its raw output. Blocking by design:
/// the caller runs this on a blocking thread, exactly like `rpc_request`.
/// Shared with `science_runs.rs`, which validates its own argv first and maps
/// the same spawn failures to its own named codes.
pub(crate) fn spawn_cli(argv: &[String]) -> std::io::Result<std::process::Output> {
    Command::new(cli_program()).args(argv).output()
}

/// Run `dirgha <argv...>` and hand back its streams. Blocking by design:
/// the caller runs this on a blocking thread, exactly like `rpc_request`.
pub fn run_agent_cli(argv: Vec<String>) -> Result<AgentCliOutput, BridgeError> {
    validate_argv(&argv)?;
    let program = cli_program();
    let output = spawn_cli(&argv);
    match output {
        Ok(output) => Ok(AgentCliOutput {
            exit_code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(BridgeError::new(
            "AGENT_CLI_NOT_FOUND",
            format!(
                "`{program}` was not found. The bundled CLI is missing from this build and no `dirgha` is on PATH. Install the CLI (npm install -g @dirgha/code) or set DIRGHA_CLI_PATH."
            ),
            false,
        )),
        Err(error) => Err(BridgeError::new(
            "AGENT_CLI_FAILED",
            format!("could not run `{program}`: {error}"),
            true,
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT_TEST_DIR: AtomicUsize = AtomicUsize::new(0);

    /// A scratch directory for one test, in the OS temp directory so no test
    /// writes into the repository.
    fn scratch_dir(label: &str) -> PathBuf {
        let unique = NEXT_TEST_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = env::temp_dir().join(format!(
            "dirgha-cli-{label}-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("scratch directory");
        dir
    }

    /// Write an executable stand-in for the bundled CLI and return its path.
    fn bundled_stand_in(executable: &Path) -> PathBuf {
        let bundled = executable
            .parent()
            .expect("executable dir")
            .join("app-server")
            .join(cli_executable_name());
        fs::create_dir_all(bundled.parent().expect("app-server dir"))
            .expect("app-server directory");
        fs::write(&bundled, b"#!/bin/sh\nexit 0\n").expect("bundled stand-in");
        bundled
    }

    fn first_existing(executable: &Path) -> Option<PathBuf> {
        packaged_cli_candidates(executable)
            .into_iter()
            .find(|candidate| candidate.is_file())
    }

    fn argv(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    /// D-05: the copy bundled beside the app-server resource is what makes the
    /// panel work without a global npm install, so it must be preferred over
    /// the bare `dirgha` name that `Command::new` would look up on PATH.
    #[test]
    fn packaged_cli_is_preferred_over_path() {
        let dir = scratch_dir("packaged");
        let executable = dir.join("Dirgha");
        let bundled = bundled_stand_in(&executable);

        let resolved = resolve_cli(None, first_existing(&executable));

        assert_eq!(resolved, bundled.to_string_lossy().into_owned());
        assert_ne!(resolved, CLI_BINARY);
        let _ = fs::remove_dir_all(&dir);
    }

    /// D-14: the bundled Node CLI is a `dirgha.cmd` shim on Windows and the
    /// `dirgha` script elsewhere; the resolver must find that launcher when no
    /// prebuilt single-file executable sits beside it.
    #[test]
    fn bundled_node_launcher_is_resolved_beside_the_app_server() {
        let dir = scratch_dir("node-launcher");
        let executable = dir.join("Dirgha");
        let expected = executable
            .parent()
            .expect("executable dir")
            .join("app-server")
            .join(cli_executable_names().last().expect("a launcher name"));
        fs::create_dir_all(expected.parent().expect("app-server dir"))
            .expect("app-server directory");
        fs::write(&expected, b"@echo off\r\n").expect("launcher stand-in");

        assert_eq!(first_existing(&executable), Some(expected));
        let _ = fs::remove_dir_all(&dir);
    }

    /// D-05: the explicit override stays the escape hatch for a shim the app
    /// cannot resolve itself, so it wins over the bundled copy.
    #[test]
    fn explicit_cli_path_wins_over_the_bundled_copy() {
        let dir = scratch_dir("explicit");
        let executable = dir.join("Dirgha");
        let bundled = bundled_stand_in(&executable);
        let explicit = dir.join("custom-dirgha");
        fs::write(&explicit, b"#!/bin/sh\nexit 0\n").expect("explicit stand-in");

        let resolved = resolve_cli(Some(explicit.clone()), first_existing(&executable));

        assert_eq!(resolved, explicit.to_string_lossy().into_owned());
        assert_ne!(resolved, bundled.to_string_lossy().into_owned());
        let _ = fs::remove_dir_all(&dir);
    }

    /// Without a bundled copy and without an override the shell keeps its old
    /// behaviour: the bare name, so the OS searches PATH and the not-found
    /// branch can name exactly what it looked for.
    #[test]
    fn missing_bundled_cli_falls_back_to_path() {
        let dir = scratch_dir("absent");
        let executable = dir.join("Dirgha");

        assert_eq!(first_existing(&executable), None);
        assert_eq!(resolve_cli(None, None), CLI_BINARY);
        let _ = fs::remove_dir_all(&dir);
    }

    /// The candidates cover the side-by-side layout (Windows, Linux AppImage)
    /// and the macOS bundle layout where the resource sits under
    /// `Contents/Resources` beside `Contents/MacOS`.
    #[test]
    fn candidates_cover_the_macos_resource_layout() {
        let executable = Path::new("/Applications/Dirgha.app/Contents/MacOS/Dirgha");
        let candidates = packaged_cli_candidates(executable);

        assert!(
            candidates.contains(
                &Path::new("/Applications/Dirgha.app/Contents/Resources/app-server")
                    .join(cli_executable_name())
            )
        );
        assert_eq!(
            candidates.first(),
            Some(
                &executable
                    .parent()
                    .expect("MacOS dir")
                    .join("app-server")
                    .join(cli_executable_name())
            )
        );
    }

    /// Linux bundles install resources under `../lib/<product name>`, so the
    /// packaged CLI there must be a candidate too.
    #[test]
    fn candidates_cover_the_linux_lib_layout() {
        // A .deb installs the executable in `/usr/bin` and the resource
        // directory as `/usr/lib/<product name>`.
        let executable = Path::new("/usr/bin/dirgha");
        let candidates = packaged_cli_candidates(executable);

        assert!(
            candidates
                .contains(&Path::new("/usr/lib/dirgha/app-server").join(cli_executable_name())),
            "candidates were {candidates:?}"
        );
    }

    /// dirgha-M37: the science runner reuses `spawn_cli`, so pin that the
    /// agent command's validation still accepts only `agent ...`.
    #[test]
    fn agent_argv_validation_is_unchanged() {
        assert!(validate_argv(&argv(&["agent", "inbox", "cli", "--all", "--json"])).is_ok());

        let refusal = validate_argv(&argv(&["science", "verify", "/tmp/run"])).unwrap_err();
        assert_eq!(refusal.code, "AGENT_CLI_BAD_ARGV");
        assert!(refusal.message.contains("got argv[0]=\"science\""));

        assert_eq!(
            validate_argv(&argv(&[])).unwrap_err().code,
            "AGENT_CLI_BAD_ARGV"
        );
        assert!(validate_argv(&argv(&["agent"])).is_ok());
        assert!(validate_argv(&argv(&["agent", "send", "ses_b"])).is_ok());
    }
}
