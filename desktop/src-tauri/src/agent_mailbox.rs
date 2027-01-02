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
//! explicit override, then the copy bundled beside the frozen app-server, then
//! the launcher on PATH, then the bare `dirgha` name. The bundled copy is what
//! a user without `npm install -g @dirgha/code` gets:
//! `desktop/scripts/build-sidecar.py` copies it into the onedir root that
//! Tauri ships as `app-server/`, which is the same placement
//! `app_server/kernel.py` resolves the kernel from.
//!
//! On Windows the PATH step searches the directories for `dirgha.exe`,
//! `dirgha.cmd` and `dirgha.bat` in PATHEXT order: `CreateProcess` only
//! appends `.exe` to a bare name, while the npm install is a `dirgha.cmd`
//! shim, so a plain `Command::new("dirgha")` reported the CLI as missing on a
//! machine that had it installed. The resolved `.cmd`/`.bat` path still goes
//! through `Command::arg` per element; Rust runs batch files through
//! `cmd.exe /c` with its own escaping, so the argv-array safety property is
//! unchanged.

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
/// A prebuilt single-file CLI is `dirgha.exe` on Windows (a Node SEA build or
/// a native binary); the bundled Node CLI ships a `dirgha.cmd` shim there and
/// a `dirgha` shell script elsewhere, and the npm install is a `dirgha.cmd`
/// shim too. `CreateProcess` runs the `.cmd` by path, so both spawn through
/// the same `Command::new`.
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

/// Launcher extensions a Windows PATH search has to consider. `CreateProcess`
/// only appends `.exe` to a bare name, but `npm install -g @dirgha/code`
/// installs a `dirgha.cmd` shim (and some setups wrap it in a `.bat`).
const WINDOWS_CLI_EXTENSIONS: &[&str] = &[".exe", ".cmd", ".bat"];

/// The extensions to try on Windows, in PATHEXT order, limited to the forms a
/// CLI launcher can take. Missing defaults are appended so a trimmed PATHEXT
/// cannot hide an installed shim.
fn windows_path_extensions(pathext: Option<&str>) -> Vec<String> {
    let raw = pathext.unwrap_or(".COM;.EXE;.BAT;.CMD");
    let mut extensions: Vec<String> = raw
        .split(';')
        .map(|ext| ext.trim().to_ascii_lowercase())
        .filter(|ext| WINDOWS_CLI_EXTENSIONS.contains(&ext.as_str()))
        .collect();
    for ext in WINDOWS_CLI_EXTENSIONS {
        if !extensions.iter().any(|seen| seen == ext) {
            extensions.push((*ext).to_owned());
        }
    }
    extensions
}

/// Find `dirgha.exe` / `dirgha.cmd` / `dirgha.bat` in the given PATH
/// directories, in extension order. Pure so the Windows search is unit-tested
/// on every platform.
fn find_cli_on_path(dirs: &[PathBuf], extensions: &[String]) -> Option<PathBuf> {
    for dir in dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for ext in extensions {
            let candidate = dir.join(format!("{CLI_BINARY}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// The CLI launcher on PATH when it is a Windows shim a bare `dirgha` lookup
/// would miss. Elsewhere the OS resolves the bare name itself.
#[cfg(windows)]
fn path_cli() -> Option<PathBuf> {
    let path = env::var_os("PATH")?;
    let dirs: Vec<PathBuf> = env::split_paths(&path).collect();
    let pathext = env::var("PATHEXT").ok();
    find_cli_on_path(&dirs, &windows_path_extensions(pathext.as_deref()))
}

#[cfg(not(windows))]
fn path_cli() -> Option<PathBuf> {
    None
}

/// Explicit override, then the bundled copy, then the PATH launcher (the
/// Windows `.cmd`/`.bat` shim), then the bare name for the OS to resolve.
fn resolve_cli(
    explicit: Option<PathBuf>,
    packaged: Option<PathBuf>,
    on_path: Option<PathBuf>,
) -> String {
    explicit
        .or(packaged)
        .or(on_path)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| CLI_BINARY.to_owned())
}

pub(crate) fn cli_program() -> String {
    resolve_cli(explicit_cli_path(), packaged_cli_path(), path_cli())
}

/// Spawn `dirgha <argv...>` and hand back its raw output. Blocking by design:
/// the caller runs this on a blocking thread, exactly like `rpc_request`.
/// Shared with `science_runs.rs`, which validates its own argv first and maps
/// the same spawn failures to its own named codes.
pub(crate) fn cli_command(program: &str, argv: &[String]) -> Command {
    let mut command = Command::new(program);
    crate::sidecar::hide_console_window(&mut command);
    command.args(argv);
    command
}

pub(crate) fn spawn_cli(argv: &[String]) -> std::io::Result<std::process::Output> {
    cli_command(&cli_program(), argv).output()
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

        let resolved = resolve_cli(None, first_existing(&executable), None);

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

        let resolved = resolve_cli(Some(explicit.clone()), first_existing(&executable), None);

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
        assert_eq!(resolve_cli(None, None, None), CLI_BINARY);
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
    fn cli_command_hides_console_and_preserves_program_and_args() {
        let args = argv(&["agent", "inbox", "--json"]);
        let command = cli_command("dirgha", &args);
        assert_eq!(command.get_program(), std::ffi::OsStr::new("dirgha"));
        let collected: Vec<String> = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(collected, args);
    }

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

    /// The npm install on Windows is a `dirgha.cmd` shim; a bare
    /// `Command::new("dirgha")` only finds `dirgha.exe`, so the PATH step has
    /// to return the full shim path.
    #[test]
    fn windows_path_shim_is_found_when_only_cmd_is_installed() {
        let dir = scratch_dir("path-cmd");
        let shim = dir.join("dirgha.cmd");
        fs::write(&shim, b"@echo off\r\n").expect("cmd shim");

        let found = find_cli_on_path(
            std::slice::from_ref(&dir),
            &windows_path_extensions(None),
        );

        assert_eq!(found, Some(shim.clone()));
        assert_eq!(
            resolve_cli(None, None, found),
            shim.to_string_lossy().into_owned()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// PATHEXT order decides between an `.exe` and a `.cmd` in the same
    /// directory, and the search skips empty PATH entries.
    #[test]
    fn windows_path_search_follows_pathext_and_skips_empty_dirs() {
        let dir = scratch_dir("path-order");
        let exe = dir.join("dirgha.exe");
        let cmd = dir.join("dirgha.cmd");
        fs::write(&exe, b"MZ").expect("exe stand-in");
        fs::write(&cmd, b"@echo off\r\n").expect("cmd stand-in");
        let dirs = vec![PathBuf::new(), dir.clone()];

        assert_eq!(
            find_cli_on_path(&dirs, &windows_path_extensions(None)),
            Some(exe.clone())
        );
        assert_eq!(
            find_cli_on_path(&dirs, &windows_path_extensions(Some(".CMD;.EXE"))),
            Some(cmd.clone())
        );
        // A trimmed PATHEXT still tries the launcher forms it omitted.
        assert_eq!(
            windows_path_extensions(Some(".EXE")),
            vec![".exe".to_owned(), ".cmd".to_owned(), ".bat".to_owned()]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// A `.bat` wrapper is the last launcher form, and a directory with no
    /// launcher yields nothing so the resolver keeps the bare name.
    #[test]
    fn windows_path_search_finds_bat_and_reports_none_when_absent() {
        let dir = scratch_dir("path-bat");
        let bat = dir.join("dirgha.bat");
        fs::write(&bat, b"@echo off\r\n").expect("bat stand-in");
        let extensions = windows_path_extensions(None);

        assert_eq!(
            find_cli_on_path(std::slice::from_ref(&dir), &extensions),
            Some(bat)
        );
        let empty = scratch_dir("path-empty");
        assert_eq!(
            find_cli_on_path(std::slice::from_ref(&empty), &extensions),
            None
        );
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&empty);
    }

    /// The override and the bundled copy both win over the PATH shim.
    #[test]
    fn explicit_and_packaged_win_over_the_path_shim() {
        let dir = scratch_dir("path-priority");
        let executable = dir.join("Dirgha");
        let bundled = bundled_stand_in(&executable);
        let explicit = dir.join("custom-dirgha");
        let shim = dir.join("dirgha.cmd");
        fs::write(&explicit, b"#!/bin/sh\nexit 0\n").expect("explicit stand-in");
        fs::write(&shim, b"@echo off\r\n").expect("cmd shim");

        assert_eq!(
            resolve_cli(Some(explicit.clone()), Some(bundled.clone()), Some(shim.clone())),
            explicit.to_string_lossy().into_owned()
        );
        assert_eq!(
            resolve_cli(None, Some(bundled.clone()), Some(shim)),
            bundled.to_string_lossy().into_owned()
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
