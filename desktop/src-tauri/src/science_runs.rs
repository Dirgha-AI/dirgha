//! Desktop Science run inspector (dirgha-M37).
//!
//! Integrate-first decision (factory POLICY.md): `tauri-plugin-fs` v2 is the
//! maintained commodity for webview filesystem access, but its security shape
//! is a directory scope handed to the webview. The science design contract is
//! narrower — `inspector.py:safe_run` in the standalone science-kit resolves
//! every path under the user-picked root and reads only fixed filenames. That
//! confinement is control-plane glue we own (POLICY.md "Build"), so this
//! module implements the read side directly on `std::fs`: no new dependency,
//! no `fs:*` permission slip, and the webview never supplies a filename.
//! The decision record is `docs/release/desktop-science-inspector-m37.md`.
//!
//! Read-only by construction:
//! - `list_runs` walks exactly `<root>/<task>/<run>/receipt.json` — two fixed
//!   directory levels, no recursion — and canonicalizes every candidate so a
//!   symlink that leaves the root is a named `SCIENCE_PATH_ESCAPE` entry, not
//!   an escaped read.
//! - `read_run` accepts `(root, task, run)` and resolves only
//!   [`RunFile::ALL`] (manifest.json, receipt.json, events.jsonl). There is no
//!   parameter that could carry a filename.
//! - `run_science_cli` spawns an argv array (never a shell string) whose argv[0]
//!   is exactly `science` and whose verb is limited to `verify <absolute run>`
//!   and `problems list`. `run`, `init`, `pack`, `paper`, `import-robin`,
//!   `problems board` and `problems sign` are refused before spawn.
//!
//! The evidence viewer (dirgha-M39, design view 3) adds [`read_evidence`]: the
//! same `(root, task, run)` confinement as detail, then a fixed allowlist of
//! five filenames **inside** `<run>/evidence/`. No command parameter carries a
//! filename. An absent file is a named `absent` row, a malformed file is a
//! named `malformed` row, and an evidence path that resolves outside the run
//! is a named `escaped` row — none of them hides the other files.

use crate::agent_mailbox::{cli_program, spawn_cli, AgentCliOutput};
use crate::sidecar::BridgeError;
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_ARGV_ELEMENTS: usize = 16;
const MAX_ARGV_BYTES: usize = 128 * 1024;
const MAX_COMPONENT_BYTES: usize = 128;
const MAX_EVENTS: usize = 50_000;
const MAX_EVENT_LINE_BYTES: usize = 1024 * 1024;
const MAX_EVIDENCE_BYTES: u64 = 8 * 1024 * 1024;

/// One row in the runs list. `error` is a named code (`SCIENCE_*`) when this
/// run's receipt could not be read or the run escaped the chosen root; the
/// rest of the list still renders. A `run` of `""` with an error reports a
/// task directory that resolved outside the root before its runs were named.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScienceRunEntry {
    pub task: String,
    pub run: String,
    pub scheme: Option<String>,
    pub head: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScienceEvent {
    pub seq: u64,
    #[serde(rename = "type")]
    pub event_type: String,
    pub payload: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScienceRunDetail {
    pub manifest: Value,
    pub receipt: Value,
    pub events: Vec<ScienceEvent>,
}

/// The only filenames this inspector will ever open. A `RunFile` is the whole
/// filename surface: no function below takes a caller-supplied name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RunFile {
    Manifest,
    Receipt,
    Events,
}

impl RunFile {
    const ALL: [RunFile; 3] = [RunFile::Manifest, RunFile::Receipt, RunFile::Events];

    fn name(self) -> &'static str {
        match self {
            RunFile::Manifest => "manifest.json",
            RunFile::Receipt => "receipt.json",
            RunFile::Events => "events.jsonl",
        }
    }
}

fn refusal(code: &str, message: impl Into<String>) -> BridgeError {
    BridgeError::new(code, message, false)
}

fn bad_argv(message: impl Into<String>) -> BridgeError {
    refusal("SCIENCE_CLI_BAD_ARGV", message)
}

/// Canonicalize the user-picked runs root once. Every read below starts here.
fn canonical_root(root: &str) -> Result<PathBuf, BridgeError> {
    if root.trim().is_empty() {
        return Err(refusal(
            "SCIENCE_INVALID_ROOT",
            "choose a science runs folder first",
        ));
    }
    let canonical = fs::canonicalize(root).map_err(|error| {
        refusal(
            "SCIENCE_ROOT_NOT_FOUND",
            format!("the chosen runs folder could not be opened: {error}"),
        )
    })?;
    if !canonical.is_dir() {
        return Err(refusal(
            "SCIENCE_ROOT_NOT_FOUND",
            "the chosen runs path is not a directory",
        ));
    }
    Ok(canonical)
}

/// A task id or run id is one path component: no separators, no `.`/`..`,
/// nothing hidden, and no bytes that a shell or Windows device name could
/// reinterpret. This is stricter than the science kit needs, which is the
/// point — the webview has no legitimate reason to send anything else.
fn valid_component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_COMPONENT_BYTES
        && value != "."
        && value != ".."
        && !value.starts_with('.')
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '+'))
}

fn checked_component(label: &str, value: &str) -> Result<(), BridgeError> {
    if valid_component(value) {
        Ok(())
    } else {
        Err(refusal(
            "SCIENCE_INVALID_COMPONENT",
            format!(
                "{label} must be a single name (1-{MAX_COMPONENT_BYTES} characters of A-Z a-z 0-9 . _ - +, not starting with a dot); got {value:?}"
            ),
        ))
    }
}

/// Canonical paths only. `Path::starts_with` compares whole components, so
/// `/runs/root-evil` cannot pass as a child of `/runs/root`.
fn ensure_under(root: &Path, canonical: &Path, label: &str) -> Result<PathBuf, BridgeError> {
    if canonical == root || !canonical.starts_with(root) {
        return Err(refusal(
            "SCIENCE_PATH_ESCAPE",
            format!("{label} resolves outside the chosen runs folder"),
        ));
    }
    Ok(canonical.to_path_buf())
}

fn sorted_children(path: &Path) -> Result<Vec<fs::DirEntry>, BridgeError> {
    let read = fs::read_dir(path).map_err(|error| {
        refusal(
            "SCIENCE_READ_FAILED",
            format!("could not list {}: {error}", path.display()),
        )
    })?;
    let mut entries = Vec::new();
    for entry in read {
        let entry = entry.map_err(|error| {
            refusal(
                "SCIENCE_READ_FAILED",
                format!("could not read a directory entry under {}: {error}", path.display()),
            )
        })?;
        entries.push(entry);
    }
    entries.sort_by_key(|entry| entry.file_name());
    Ok(entries)
}

fn entry_name(entry: &fs::DirEntry) -> Option<String> {
    entry.file_name().to_str().map(str::to_owned)
}

fn run_file_path(run_dir: &Path, file: RunFile) -> PathBuf {
    run_dir.join(file.name())
}

fn read_json(path: &Path, label: &str) -> Result<Value, BridgeError> {
    let text = fs::read_to_string(path).map_err(|error| {
        refusal(
            "SCIENCE_READ_FAILED",
            format!("could not read {label}: {error}"),
        )
    })?;
    serde_json::from_str(&text).map_err(|error| {
        refusal(
            "SCIENCE_MALFORMED_JSON",
            format!("{label} is not valid JSON: {error}"),
        )
    })
}

fn resolve_run_dir(root: &Path, task: &str, run: &str) -> Result<PathBuf, BridgeError> {
    checked_component("task", task)?;
    checked_component("run", run)?;
    let candidate = root.join(task).join(run);
    let canonical = fs::canonicalize(&candidate).map_err(|error| {
        refusal(
            "SCIENCE_RUN_NOT_FOUND",
            format!("run {task}/{run} could not be opened: {error}"),
        )
    })?;
    ensure_under(root, &canonical, "the run")
}

fn receipt_fields(receipt: &Value) -> (Option<String>, Option<String>) {
    (
        receipt
            .get("scheme")
            .and_then(Value::as_str)
            .map(str::to_owned),
        receipt
            .get("head_hash")
            .and_then(Value::as_str)
            .map(str::to_owned),
    )
}

/// Walk `<root>/<task>/<run>/receipt.json` and nothing deeper. A malformed
/// receipt is one named error row (the panel can show which run is broken)
/// rather than a failed list for the whole folder.
pub fn list_runs(root: &str) -> Result<Vec<ScienceRunEntry>, BridgeError> {
    let root = canonical_root(root)?;
    let mut rows = Vec::new();

    for task_entry in sorted_children(&root)? {
        let Some(task) = entry_name(&task_entry) else {
            continue;
        };
        if !valid_component(&task) {
            continue;
        }
        let Ok(task_canonical) = fs::canonicalize(task_entry.path()) else {
            continue;
        };
        if !task_canonical.is_dir() {
            continue;
        }
        if ensure_under(&root, &task_canonical, "the task folder").is_err() {
            rows.push(ScienceRunEntry {
                task,
                run: String::new(),
                scheme: None,
                head: None,
                error: Some("SCIENCE_PATH_ESCAPE".to_owned()),
            });
            continue;
        }

        for run_entry in sorted_children(&task_canonical)? {
            let Some(run) = entry_name(&run_entry) else {
                continue;
            };
            if !valid_component(&run) {
                continue;
            }
            let Ok(run_canonical) = fs::canonicalize(run_entry.path()) else {
                continue;
            };
            if !run_canonical.is_dir() {
                continue;
            }
            if ensure_under(&root, &run_canonical, "the run").is_err() {
                rows.push(ScienceRunEntry {
                    task: task.clone(),
                    run,
                    scheme: None,
                    head: None,
                    error: Some("SCIENCE_PATH_ESCAPE".to_owned()),
                });
                continue;
            }

            let receipt_path = run_file_path(&run_canonical, RunFile::Receipt);
            if !receipt_path.is_file() {
                // Not a science run: the kit writes receipt.json last.
                continue;
            }
            let Ok(receipt_canonical) = fs::canonicalize(&receipt_path) else {
                rows.push(ScienceRunEntry {
                    task: task.clone(),
                    run,
                    scheme: None,
                    head: None,
                    error: Some("SCIENCE_READ_FAILED".to_owned()),
                });
                continue;
            };
            if ensure_under(&root, &receipt_canonical, "the receipt").is_err() {
                rows.push(ScienceRunEntry {
                    task: task.clone(),
                    run,
                    scheme: None,
                    head: None,
                    error: Some("SCIENCE_PATH_ESCAPE".to_owned()),
                });
                continue;
            }
            match read_json(&receipt_canonical, RunFile::Receipt.name()) {
                Ok(receipt) => {
                    let (scheme, head) = receipt_fields(&receipt);
                    let error = if scheme.is_none() {
                        Some("SCIENCE_MALFORMED_JSON".to_owned())
                    } else {
                        None
                    };
                    rows.push(ScienceRunEntry {
                        task: task.clone(),
                        run,
                        scheme,
                        head,
                        error,
                    });
                }
                Err(error) => rows.push(ScienceRunEntry {
                    task: task.clone(),
                    run,
                    scheme: None,
                    head: None,
                    error: Some(error.code),
                }),
            }
        }
    }

    rows.sort_by(|left, right| {
        left.task
            .cmp(&right.task)
            .then_with(|| left.run.cmp(&right.run))
    });
    Ok(rows)
}

fn read_run_file(
    root: &Path,
    run_dir: &Path,
    file: RunFile,
) -> Result<Value, BridgeError> {
    let path = run_file_path(run_dir, file);
    let canonical = fs::canonicalize(&path).map_err(|_| {
        refusal(
            "SCIENCE_FILE_MISSING",
            format!("{} is missing from this run", file.name()),
        )
    })?;
    ensure_under(root, &canonical, file.name())?;
    read_json(&canonical, file.name())
}

fn read_events(root: &Path, run_dir: &Path) -> Result<Vec<ScienceEvent>, BridgeError> {
    let file = RunFile::Events;
    let path = run_file_path(run_dir, file);
    let canonical = fs::canonicalize(&path).map_err(|_| {
        refusal(
            "SCIENCE_FILE_MISSING",
            format!("{} is missing from this run", file.name()),
        )
    })?;
    ensure_under(root, &canonical, file.name())?;
    let text = fs::read_to_string(&canonical).map_err(|error| {
        refusal(
            "SCIENCE_READ_FAILED",
            format!("could not read {}: {error}", file.name()),
        )
    })?;

    let mut events = Vec::new();
    for (index, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        if line.len() > MAX_EVENT_LINE_BYTES {
            return Err(refusal(
                "SCIENCE_RUN_TOO_LARGE",
                format!(
                    "events.jsonl line {} exceeds the {MAX_EVENT_LINE_BYTES}-byte cap",
                    index + 1
                ),
            ));
        }
        if events.len() >= MAX_EVENTS {
            return Err(refusal(
                "SCIENCE_RUN_TOO_LARGE",
                format!("events.jsonl has more than {MAX_EVENTS} events"),
            ));
        }
        let record: Value = serde_json::from_str(line).map_err(|error| {
            refusal(
                "SCIENCE_MALFORMED_JSON",
                format!("events.jsonl line {} is not valid JSON: {error}", index + 1),
            )
        })?;
        let seq = record
            .get("seq")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                refusal(
                    "SCIENCE_MALFORMED_JSON",
                    format!("events.jsonl line {} has no integer seq", index + 1),
                )
            })?;
        let event_type = record
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                refusal(
                    "SCIENCE_MALFORMED_JSON",
                    format!("events.jsonl line {} has no string type", index + 1),
                )
            })?;
        let payload = record.get("payload").cloned().ok_or_else(|| {
            refusal(
                "SCIENCE_MALFORMED_JSON",
                format!("events.jsonl line {} has no payload", index + 1),
            )
        })?;
        events.push(ScienceEvent {
            seq,
            event_type: event_type.to_owned(),
            payload,
        });
    }
    // The envelope is append-only, so this is normally already ordered; sort
    // defensively so the timeline is by seq even if a file was hand-edited
    // (verify will report the chain break itself).
    events.sort_by_key(|event| event.seq);
    Ok(events)
}

/// Read the fixed pair/triple for one run. The webview supplies only ids.
pub fn read_run(root: &str, task: &str, run: &str) -> Result<ScienceRunDetail, BridgeError> {
    let root = canonical_root(root)?;
    let run_dir = resolve_run_dir(&root, task, run)?;
    let manifest = read_run_file(&root, &run_dir, RunFile::Manifest)?;
    let receipt = read_run_file(&root, &run_dir, RunFile::Receipt)?;
    let events = read_events(&root, &run_dir)?;
    Ok(ScienceRunDetail {
        manifest,
        receipt,
        events,
    })
}

/// The only argv shapes the desktop science runner will spawn. Everything is
/// refused at validation, before `Command::new`: `science verify ../../etc`
/// (relative), `science run ...`, `science init ...`, `science pack ...`,
/// `science paper ...`, `science import-robin ...`, `science problems sign`,
/// `science problems board`, any `--key-file`/`--pub-key-file`, and any extra
/// argument.
pub(crate) fn validate_science_argv(root: &Path, argv: &[String]) -> Result<(), BridgeError> {
    if argv.is_empty() || argv.len() > MAX_ARGV_ELEMENTS {
        return Err(bad_argv(format!(
            "expected 1-{MAX_ARGV_ELEMENTS} argv elements; got {}",
            argv.len()
        )));
    }
    for element in argv {
        if element.len() > MAX_ARGV_BYTES {
            return Err(bad_argv("an argv element exceeds the 128 KiB cap"));
        }
    }
    if argv[0] != "science" {
        return Err(bad_argv(format!(
            "the science inspector only runs `dirgha science ...`; got argv[0]={:?}",
            argv[0]
        )));
    }

    match argv.get(1).map(String::as_str) {
        Some("verify") => {
            if argv.len() != 3 {
                return Err(bad_argv(
                    "science verify takes exactly one run path and no options",
                ));
            }
            let target = PathBuf::from(&argv[2]);
            if !target.is_absolute() {
                return Err(bad_argv(format!(
                    "the verify target must be an absolute run path under the chosen runs folder; got {:?}",
                    argv[2]
                )));
            }
            let canonical = fs::canonicalize(&target).map_err(|error| {
                refusal(
                    "SCIENCE_RUN_NOT_FOUND",
                    format!("the verify target could not be opened: {error}"),
                )
            })?;
            ensure_under(root, &canonical, "the verify target")?;
            Ok(())
        }
        Some("problems") => {
            if argv.len() != 3 || argv[2] != "list" {
                return Err(bad_argv(
                    "the science inspector only exposes `science problems list`",
                ));
            }
            Ok(())
        }
        Some("run") => Err(bad_argv(
            "`science run` executes a sealed evaluator and is not available from the desktop inspector; use the CLI",
        )),
        Some(verb) => Err(bad_argv(format!(
            "`science {verb}` is not a read-only verb the inspector may run"
        ))),
        None => Err(bad_argv("a science subverb is required")),
    }
}

/// Run the allowlisted science CLI with the shared spawn mechanics. Root is
/// checked again here because the argv is the webview's, not ours.
pub fn run_science_cli(root: &str, argv: Vec<String>) -> Result<AgentCliOutput, BridgeError> {
    let root = canonical_root(root)?;
    validate_science_argv(&root, &argv)?;
    let program = cli_program();
    match spawn_cli(&argv) {
        Ok(output) => Ok(AgentCliOutput {
            exit_code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(refusal(
            "SCIENCE_CLI_NOT_FOUND",
            format!(
                "`{program}` was not found. Install the CLI (npm install -g @dirgha/code) and make sure it is on PATH, or set DIRGHA_CLI_PATH."
            ),
        )),
        Err(error) => Err(BridgeError::new(
            "SCIENCE_CLI_FAILED",
            format!("could not run `{program}`: {error}"),
            true,
        )),
    }
}

/* ------------------------------- evidence -------------------------------- */

/// The only evidence filenames this inspector will ever open, relative to
/// `<run>/evidence/`. Each name is a fixed constant from the science-kit
/// writers (`loop.py`, `cli.py:cmd_pack`, `interop.py`), never a webview value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EvidenceFile {
    SolverResult,
    Ablations,
    Posthoc,
    Pack,
    RobinSummary,
}

impl EvidenceFile {
    const ALL: [EvidenceFile; 5] = [
        EvidenceFile::SolverResult,
        EvidenceFile::Ablations,
        EvidenceFile::Posthoc,
        EvidenceFile::Pack,
        EvidenceFile::RobinSummary,
    ];

    fn name(self) -> &'static str {
        match self {
            EvidenceFile::SolverResult => "solver-result.json",
            EvidenceFile::Ablations => "ablations.json",
            EvidenceFile::Posthoc => "posthoc.json",
            EvidenceFile::Pack => "evidence.json",
            EvidenceFile::RobinSummary => "robin-summary.json",
        }
    }
}

/// One fixed evidence file. `status` is one of `present`, `absent`,
/// `malformed` or `escaped`; `error` is the named `SCIENCE_*` code for the
/// last two. `json` is the parsed file exactly as recorded — the renderer
/// decides whether a shape is recognised, never this layer.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScienceEvidenceFile {
    pub file: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub json: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Per-run evidence answer. `dir_status` distinguishes "no evidence folder"
/// from "folder present but a fixed file is missing" without guessing.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScienceEvidence {
    pub dir_status: String,
    pub files: Vec<ScienceEvidenceFile>,
}

enum EvidenceDir {
    Absent,
    Present(PathBuf),
    Escaped,
}

fn evidence_row(file: EvidenceFile, status: &str, error: Option<&str>) -> ScienceEvidenceFile {
    ScienceEvidenceFile {
        file: file.name().to_owned(),
        status: status.to_owned(),
        json: None,
        error: error.map(str::to_owned),
    }
}

/// Resolve `<run>/evidence` once. A symlink that leaves the run dir is a named
/// escape; a missing folder is `Absent`, not an error.
fn resolve_evidence_dir(run_dir: &Path) -> EvidenceDir {
    let candidate = run_dir.join("evidence");
    match fs::canonicalize(&candidate) {
        Ok(canonical) => {
            if canonical == run_dir || !canonical.starts_with(run_dir) {
                EvidenceDir::Escaped
            } else if canonical.is_dir() {
                EvidenceDir::Present(canonical)
            } else {
                EvidenceDir::Absent
            }
        }
        Err(_) => EvidenceDir::Absent,
    }
}

fn read_evidence_file(run_dir: &Path, dir: &Path, file: EvidenceFile) -> ScienceEvidenceFile {
    let path = dir.join(file.name());
    let canonical = match fs::canonicalize(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return evidence_row(file, "absent", None);
        }
        Err(_) => return evidence_row(file, "malformed", Some("SCIENCE_READ_FAILED")),
    };
    // Confinement is relative to the run dir, exactly like detail. The run dir
    // itself was already canonicalized under the chosen root.
    if ensure_under(run_dir, &canonical, file.name()).is_err() {
        return evidence_row(file, "escaped", Some("SCIENCE_PATH_ESCAPE"));
    }
    let metadata = match fs::metadata(&canonical) {
        Ok(value) => value,
        Err(_) => return evidence_row(file, "malformed", Some("SCIENCE_READ_FAILED")),
    };
    if metadata.len() > MAX_EVIDENCE_BYTES {
        return evidence_row(file, "malformed", Some("SCIENCE_FILE_TOO_LARGE"));
    }
    let text = match fs::read_to_string(&canonical) {
        Ok(value) => value,
        Err(_) => return evidence_row(file, "malformed", Some("SCIENCE_READ_FAILED")),
    };
    let json = match serde_json::from_str::<Value>(&text) {
        Ok(value) => value,
        Err(_) => return evidence_row(file, "malformed", Some("SCIENCE_MALFORMED_JSON")),
    };
    ScienceEvidenceFile {
        file: file.name().to_owned(),
        status: "present".to_owned(),
        json: Some(json),
        error: None,
    }
}

/// Read the fixed evidence files for one run. The webview supplies only ids;
/// the filename surface is [`EvidenceFile::ALL`].
pub fn read_evidence(root: &str, task: &str, run: &str) -> Result<ScienceEvidence, BridgeError> {
    let root = canonical_root(root)?;
    let run_dir = resolve_run_dir(&root, task, run)?;
    match resolve_evidence_dir(&run_dir) {
        EvidenceDir::Absent => Ok(ScienceEvidence {
            dir_status: "absent".to_owned(),
            files: EvidenceFile::ALL
                .iter()
                .map(|file| evidence_row(*file, "absent", None))
                .collect(),
        }),
        EvidenceDir::Escaped => Ok(ScienceEvidence {
            dir_status: "escaped".to_owned(),
            files: EvidenceFile::ALL
                .iter()
                .map(|file| evidence_row(*file, "escaped", Some("SCIENCE_PATH_ESCAPE")))
                .collect(),
        }),
        EvidenceDir::Present(dir) => Ok(ScienceEvidence {
            dir_status: "present".to_owned(),
            files: EvidenceFile::ALL
                .iter()
                .map(|file| read_evidence_file(&run_dir, &dir, *file))
                .collect(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

    /// Minimal scratch directory: one crate, no new dependency.
    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let unique = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "dirgha-science-{label}-{}-{unique}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn write(path: &Path, contents: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(path, contents).expect("write fixture");
    }

    fn fixture_run(root: &Path, task: &str, run: &str) -> PathBuf {
        let run_dir = root.join(task).join(run);
        write(
            &run_dir.join("manifest.json"),
            r#"{"task_id":"qft","task_sha256":"t","evaluator_sha256":"e","spec_sha256":"s","budgets":{"tokens":0}}"#,
        );
        write(
            &run_dir.join("receipt.json"),
            r#"{"scheme":"unsigned-dev","head_hash":"abc123","last_seq":1}"#,
        );
        write(
            &run_dir.join("events.jsonl"),
            "{\"seq\":0,\"type\":\"task_loaded\",\"payload\":{\"task_id\":\"qft\"}}\n\
             {\"seq\":1,\"type\":\"budget\",\"payload\":{\"tokens\":0}}\n",
        );
        run_dir
    }

    fn argv(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn fixed_filename_allowlist_is_exactly_three_names() {
        let names: Vec<&str> = RunFile::ALL.iter().map(|file| file.name()).collect();
        assert_eq!(names, vec!["manifest.json", "receipt.json", "events.jsonl"]);

        let run_dir = Path::new("/runs/task/run");
        for file in RunFile::ALL {
            assert_eq!(
                run_file_path(run_dir, file),
                run_dir.join(file.name()),
                "the resolver joins a fixed name, never a caller string"
            );
        }
    }

    #[test]
    fn component_validation_refuses_traversal_and_separators() {
        for bad in [
            "",
            ".",
            "..",
            "../etc",
            "..\\etc",
            "a/b",
            "a\\b",
            ".hidden",
            "a\tb",
            "a\u{0}b",
            "C:",
        ] {
            assert!(
                checked_component("task", bad).is_err(),
                "{bad:?} must be refused"
            );
        }
        let long = "a".repeat(MAX_COMPONENT_BYTES + 1);
        assert!(checked_component("run", &long).is_err());

        for good in [
            "qft",
            "h2o-evidence",
            "20261201T120000-abc123",
            "task_1",
            "a+b",
        ] {
            assert!(checked_component("run", good).is_ok(), "{good:?} is allowed");
        }
    }

    #[test]
    fn canonical_prefix_check_is_component_aware() {
        let root = Path::new("/runs/root");
        assert!(ensure_under(root, Path::new("/runs/root/task/run"), "run").is_ok());
        assert_eq!(
            ensure_under(root, Path::new("/runs/root-evil/task/run"), "run")
                .unwrap_err()
                .code,
            "SCIENCE_PATH_ESCAPE"
        );
        assert_eq!(
            ensure_under(root, root, "run").unwrap_err().code,
            "SCIENCE_PATH_ESCAPE"
        );
    }

    #[test]
    fn lists_and_reads_one_run() {
        let temp = TempDir::new("list");
        fixture_run(&temp.path, "qft", "20261201T120000-abc123");

        let rows = list_runs(&temp.path.to_string_lossy()).expect("list");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].task, "qft");
        assert_eq!(rows[0].run, "20261201T120000-abc123");
        assert_eq!(rows[0].scheme.as_deref(), Some("unsigned-dev"));
        assert_eq!(rows[0].head.as_deref(), Some("abc123"));
        assert!(rows[0].error.is_none());

        let detail = read_run(
            &temp.path.to_string_lossy(),
            "qft",
            "20261201T120000-abc123",
        )
        .expect("detail");
        assert_eq!(detail.manifest["evaluator_sha256"], "e");
        assert_eq!(detail.receipt["head_hash"], "abc123");
        assert_eq!(detail.events.len(), 2);
        assert_eq!(detail.events[0].event_type, "task_loaded");
        assert_eq!(detail.events[1].payload["tokens"], 0);
    }

    #[test]
    fn detail_refuses_traversal_ids_before_touching_the_disk() {
        let temp = TempDir::new("traversal");
        let root_path = temp.path.to_string_lossy().into_owned();
        for (task, run) in [("..", "run"), ("qft", ".."), ("qft", "../run"), ("a/b", "run")] {
            let error = read_run(&root_path, task, run).unwrap_err();
            assert_eq!(error.code, "SCIENCE_INVALID_COMPONENT", "{task}/{run}");
        }
        assert_eq!(
            list_runs(&temp.path.join("missing").to_string_lossy())
                .unwrap_err()
                .code,
            "SCIENCE_ROOT_NOT_FOUND"
        );
    }

    #[test]
    fn malformed_receipt_is_a_named_error_entry_not_a_failed_list() {
        let temp = TempDir::new("malformed");
        let run_dir = temp.path.join("qft").join("20261201T120000-abc123");
        write(&run_dir.join("receipt.json"), "{not json");
        fixture_run(&temp.path, "other", "20261201T130000-def456");

        let rows = list_runs(&temp.path.to_string_lossy()).expect("list");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].task, "other");
        assert_eq!(rows[0].error, None);
        assert_eq!(rows[1].task, "qft");
        assert_eq!(rows[1].error.as_deref(), Some("SCIENCE_MALFORMED_JSON"));
        assert!(rows[1].scheme.is_none());
    }

    #[test]
    fn malformed_event_line_is_a_named_error() {
        let temp = TempDir::new("events");
        let run_dir = fixture_run(&temp.path, "qft", "run-1");
        fs::write(
            run_dir.join("events.jsonl"),
            "{\"seq\":0,\"type\":\"task_loaded\",\"payload\":{}}\nnot json\n",
        )
        .expect("write events");

        let error = read_run(&temp.path.to_string_lossy(), "qft", "run-1").unwrap_err();
        assert_eq!(error.code, "SCIENCE_MALFORMED_JSON");
        assert!(error.message.contains("line 2"));
    }

    #[test]
    fn missing_fixed_file_is_named() {
        let temp = TempDir::new("missing-file");
        let run_dir = fixture_run(&temp.path, "qft", "run-1");
        fs::remove_file(run_dir.join("manifest.json")).expect("remove manifest");
        let error = read_run(&temp.path.to_string_lossy(), "qft", "run-1").unwrap_err();
        assert_eq!(error.code, "SCIENCE_FILE_MISSING");
        assert!(error.message.contains("manifest.json"));
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_refused_by_name() {
        use std::os::unix::fs::symlink;

        let outside = TempDir::new("outside");
        fixture_run(&outside.path, "qft", "run-1");
        let root = TempDir::new("root");
        fs::create_dir_all(root.path.join("qft")).expect("task dir");
        symlink(
            outside.path.join("qft").join("run-1"),
            root.path.join("qft").join("run-1"),
        )
        .expect("symlink run");

        let error = read_run(&root.path.to_string_lossy(), "qft", "run-1").unwrap_err();
        assert_eq!(error.code, "SCIENCE_PATH_ESCAPE");

        let rows = list_runs(&root.path.to_string_lossy()).expect("list");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].error.as_deref(), Some("SCIENCE_PATH_ESCAPE"));
    }

    #[test]
    fn science_argv_allowlist_is_explicit() {
        let temp = TempDir::new("argv");
        let run_dir = fixture_run(&temp.path, "qft", "run-1");
        let root = fs::canonicalize(&temp.path).expect("canonical root");
        let run = run_dir.to_string_lossy().into_owned();

        assert!(validate_science_argv(&root, &argv(&["science", "problems", "list"])).is_ok());
        assert!(validate_science_argv(&root, &argv(&["science", "verify", &run])).is_ok());

        // `science verify ../../etc` is relative and refused before spawn.
        for refused in [
            vec!["science", "verify", "../../etc"],
            vec!["science", "run", "/tmp/task"],
            vec!["science", "init", "/tmp/task"],
            vec!["science", "pack", "evidence.json"],
            vec!["science", "paper", run.as_str()],
            vec!["science", "import-robin", "/tmp/src"],
            vec!["science", "problems", "board"],
            vec!["science", "problems", "sign", "P1"],
            vec!["science", "verify", run.as_str(), "--key-file", "/tmp/key"],
            vec!["science", "verify"],
            vec!["science"],
            vec!["agent", "inbox", "cli"],
            vec![],
        ] {
            let error = validate_science_argv(&root, &argv(&refused)).unwrap_err();
            assert_eq!(
                error.code, "SCIENCE_CLI_BAD_ARGV",
                "{refused:?} must be refused at validation"
            );
        }

        // An absolute target that exists but is outside the root is an escape.
        let outside = TempDir::new("argv-outside");
        let outside_run = fixture_run(&outside.path, "qft", "run-1");
        let escaped = outside_run.to_string_lossy().into_owned();
        let error =
            validate_science_argv(&root, &argv(&["science", "verify", &escaped])).unwrap_err();
        assert_eq!(error.code, "SCIENCE_PATH_ESCAPE");

        // A missing absolute target is named, not a spawn.
        let missing = temp.path.join("qft").join("absent");
        let missing = missing.to_string_lossy().into_owned();
        let error = validate_science_argv(
            &root,
            &argv(&["science", "verify", &missing]),
        )
        .unwrap_err();
        assert_eq!(error.code, "SCIENCE_RUN_NOT_FOUND");
    }

    fn evidence_fixture(run_dir: &Path) -> PathBuf {
        let dir = run_dir.join("evidence");
        write(
            &dir.join("solver-result.json"),
            r#"{"task_id":"qft","worker":"deterministic-cpu","baseline_score":0.5,"best_score":0.75,"steps":3,"budget_exceeded":null}"#,
        );
        write(
            &dir.join("posthoc.json"),
            r#"{"attempts":3,"baseline_score":0.5,"best_score":0.75,"delta_vs_baseline":0.25,"best_step":2}"#,
        );
        dir
    }

    #[test]
    fn evidence_allowlist_is_exactly_five_names() {
        let names: Vec<&str> = EvidenceFile::ALL.iter().map(|file| file.name()).collect();
        assert_eq!(
            names,
            vec![
                "solver-result.json",
                "ablations.json",
                "posthoc.json",
                "evidence.json",
                "robin-summary.json",
            ]
        );

        // Every name is a plain JSON filename: no separator, no traversal.
        for file in EvidenceFile::ALL {
            let name = file.name();
            assert!(name.ends_with(".json"));
            assert!(!name.contains('/') && !name.contains('\\'));
            assert!(!name.contains(".."));
        }
    }

    #[test]
    fn evidence_refuses_traversal_ids_before_touching_the_disk() {
        let temp = TempDir::new("evidence-traversal");
        let root_path = temp.path.to_string_lossy().into_owned();
        for (task, run) in [("..", "run"), ("qft", ".."), ("qft", "../run"), ("a/b", "run")] {
            let error = read_evidence(&root_path, task, run).unwrap_err();
            assert_eq!(error.code, "SCIENCE_INVALID_COMPONENT", "{task}/{run}");
        }
    }

    #[test]
    fn evidence_reports_every_fixed_file_as_absent_when_the_folder_is_missing() {
        let temp = TempDir::new("evidence-absent");
        fixture_run(&temp.path, "qft", "run-1");

        let evidence =
            read_evidence(&temp.path.to_string_lossy(), "qft", "run-1").expect("evidence");
        assert_eq!(evidence.dir_status, "absent");
        assert_eq!(evidence.files.len(), EvidenceFile::ALL.len());
        for (row, file) in evidence.files.iter().zip(EvidenceFile::ALL) {
            assert_eq!(row.file, file.name());
            assert_eq!(row.status, "absent");
            assert!(row.error.is_none());
            assert!(row.json.is_none());
        }
    }

    #[test]
    fn evidence_reads_present_files_and_keeps_absent_ones_as_named_rows() {
        let temp = TempDir::new("evidence-mix");
        let run_dir = fixture_run(&temp.path, "qft", "run-1");
        evidence_fixture(&run_dir);

        let evidence =
            read_evidence(&temp.path.to_string_lossy(), "qft", "run-1").expect("evidence");
        assert_eq!(evidence.dir_status, "present");
        assert_eq!(evidence.files.len(), 5);

        assert_eq!(evidence.files[0].file, "solver-result.json");
        assert_eq!(evidence.files[0].status, "present");
        assert_eq!(
            evidence.files[0].json.as_ref().expect("json")["best_score"],
            0.75
        );

        // ablations.json is part of the allowlist but absent in this run.
        assert_eq!(evidence.files[1].file, "ablations.json");
        assert_eq!(evidence.files[1].status, "absent");
        assert!(evidence.files[1].error.is_none());

        assert_eq!(evidence.files[2].status, "present");
        assert_eq!(evidence.files[2].json.as_ref().expect("json")["attempts"], 3);

        // The external pack and the robin summary are absent here too.
        assert_eq!(evidence.files[3].status, "absent");
        assert_eq!(evidence.files[4].status, "absent");
    }

    #[test]
    fn malformed_evidence_file_is_named_and_the_others_still_render() {
        let temp = TempDir::new("evidence-malformed");
        let run_dir = fixture_run(&temp.path, "qft", "run-1");
        let dir = evidence_fixture(&run_dir);
        write(&dir.join("solver-result.json"), "{not json");

        let evidence =
            read_evidence(&temp.path.to_string_lossy(), "qft", "run-1").expect("evidence");
        assert_eq!(evidence.files[0].status, "malformed");
        assert_eq!(
            evidence.files[0].error.as_deref(),
            Some("SCIENCE_MALFORMED_JSON")
        );
        assert!(evidence.files[0].json.is_none());
        // The other present file is unaffected.
        assert_eq!(evidence.files[2].status, "present");
        assert_eq!(evidence.files[2].json.as_ref().expect("json")["attempts"], 3);
    }

    #[test]
    fn non_object_evidence_json_is_present_and_left_for_the_renderer() {
        // ablations.json is a JSON array in the science-kit shape; the bridge
        // must not call that malformed just because it is not an object.
        let temp = TempDir::new("evidence-array");
        let run_dir = fixture_run(&temp.path, "qft", "run-1");
        let dir = run_dir.join("evidence");
        write(
            &dir.join("ablations.json"),
            r#"[{"label":"no-llm","score":0.4,"exit_code":0}]"#,
        );

        let evidence =
            read_evidence(&temp.path.to_string_lossy(), "qft", "run-1").expect("evidence");
        assert_eq!(evidence.files[1].file, "ablations.json");
        assert_eq!(evidence.files[1].status, "present");
        assert!(evidence.files[1].json.as_ref().expect("json").is_array());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_evidence_file_outside_the_run_is_refused_by_name() {
        use std::os::unix::fs::symlink;

        let outside = TempDir::new("evidence-file-outside");
        write(
            &outside.path.join("solver-result.json"),
            r#"{"task_id":"outside"}"#,
        );
        let root = TempDir::new("evidence-file-root");
        let run_dir = fixture_run(&root.path, "qft", "run-1");
        fs::create_dir_all(run_dir.join("evidence")).expect("evidence dir");
        symlink(
            outside.path.join("solver-result.json"),
            run_dir.join("evidence").join("solver-result.json"),
        )
        .expect("symlink evidence file");

        let evidence =
            read_evidence(&root.path.to_string_lossy(), "qft", "run-1").expect("evidence");
        assert_eq!(evidence.files[0].status, "escaped");
        assert_eq!(
            evidence.files[0].error.as_deref(),
            Some("SCIENCE_PATH_ESCAPE")
        );
        assert!(evidence.files[0].json.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_evidence_folder_outside_the_run_is_refused_by_name() {
        use std::os::unix::fs::symlink;

        let outside = TempDir::new("evidence-dir-outside");
        write(
            &outside.path.join("evidence").join("solver-result.json"),
            r#"{"task_id":"outside"}"#,
        );
        let root = TempDir::new("evidence-dir-root");
        let run_dir = fixture_run(&root.path, "qft", "run-1");
        symlink(outside.path.join("evidence"), run_dir.join("evidence"))
            .expect("symlink evidence dir");

        let evidence =
            read_evidence(&root.path.to_string_lossy(), "qft", "run-1").expect("evidence");
        assert_eq!(evidence.dir_status, "escaped");
        assert!(evidence.files.iter().all(|row| row.status == "escaped"));
        assert!(evidence
            .files
            .iter()
            .all(|row| row.error.as_deref() == Some("SCIENCE_PATH_ESCAPE")));
    }
}
