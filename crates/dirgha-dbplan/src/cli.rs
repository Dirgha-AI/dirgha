//! CLI surface for the migration planner: `dirgha db plan` and `dirgha db check`.
//!
//! Every invocation prints one JSON object (`schema_version`, `ok`, `code`,
//! `message`, `data`) and exits 0 on success, 1 on refusal or failure, 2 on
//! usage errors.
use std::path::PathBuf;
use serde_json::{json, Value};
use crate::{apply, ensure_current, plan};
pub const SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_DB: &str = "data/dirgha.db";
pub const DEFAULT_DIR: &str = "migrations";
const USAGE: &str = "dirgha db plan [--db <path>] [--dir <migrations>] [--approve <hash>] [--json]\n\
dirgha db check [--db <path>] [--dir <migrations>] [--json]\n\
`plan` runs every migration on a scratch SQLite database, classifies pending statements \
(safe, caution, unknown, destructive), diffs the scratch schema against the live database, and \
prints the approval hash that `--approve` requires. `check` exits 1 while anything is pending.";

fn envelope(ok: bool, code: &str, message: &str, data: Value) -> Value {
    json!({ "schema_version": SCHEMA_VERSION, "ok": ok, "code": code, "message": message, "data": data })
}
fn usage(message: &str) -> (i32, Value) { (2, envelope(false, "usage", message, json!({}))) }

/// Parse the arguments after `dirgha db` and return the exit code plus the JSON envelope.
pub fn execute(args: &[String]) -> (i32, Value) {
    let sub = args.first().map(String::as_str).unwrap_or("plan");
    if matches!(sub, "--help" | "-h" | "help") {
        return (0, envelope(true, "ok", "dirgha db usage", json!({ "usage": USAGE })));
    }
    if !matches!(sub, "plan" | "check") {
        return usage(&format!("unknown db command '{sub}'"));
    }

    let mut db = PathBuf::from(DEFAULT_DB);
    let mut dir = PathBuf::from(DEFAULT_DIR);
    let mut approve: Option<String> = None;
    let mut index = 1;
    while index < args.len() {
        let arg = args[index].as_str();
        let (flag, inline) = match arg.split_once('=') {
            Some((flag, value)) if flag.starts_with("--") => (flag, Some(value)),
            _ => (arg, None),
        };
        if flag == "--help" || flag == "-h" {
            return (0, envelope(true, "ok", "dirgha db usage", json!({ "usage": USAGE })));
        }
        if flag == "--json" {
            index += 1;
            continue;
        }
        if !matches!(flag, "--db" | "--dir" | "--approve") {
            return usage(&format!("unknown argument '{arg}'"));
        }
        let value = match inline {
            Some(value) => value,
            None => {
                index += 1;
                match args.get(index) {
                    Some(value) => value.as_str(),
                    None => return usage(&format!("{flag} needs a value")),
                }
            }
        };
        match flag {
            "--db" => db = PathBuf::from(value),
            "--dir" => dir = PathBuf::from(value),
            _ => approve = Some(value.to_string()),
        }
        index += 1;
    }
    if approve.is_some() && sub != "plan" {
        return usage("--approve is only valid with `dirgha db plan`");
    }

    let failure = |error: crate::DbPlanError| (1, envelope(false, error.code(), &error.to_string(), json!({})));
    if sub == "check" {
        let result = ensure_current(&db, &dir).map(|p| (0, envelope(true, "ok", "schema is current", json!({ "approval_hash": p.approval_hash }))));
        return result.unwrap_or_else(failure);
    }
    let Some(hash) = approve else {
        return match plan(&db, &dir) {
            Ok(plan) => {
                let message = match (plan.pending.is_empty(), plan.drift) {
                    (true, true) => "no pending migrations; live schema has drifted".to_string(),
                    (true, false) => "no pending migrations".to_string(),
                    (false, _) => format!("{} migration(s) pending; approval hash {}", plan.pending.len(), plan.approval_hash),
                };
                let mut data = serde_json::to_value(&plan).unwrap_or(Value::Null);
                if let Some(object) = data.as_object_mut() {
                    object.insert("pending_count".to_string(), json!(plan.pending.len()));
                }
                (0, envelope(true, "ok", &message, data))
            }
            Err(error) => failure(error),
        };
    };
    match apply(&db, &dir, &hash) {
        Ok(report) => {
            let message = if report.applied.is_empty() {
                "no pending migrations".to_string()
            } else {
                format!("applied {} migration(s)", report.applied.len())
            };
            (0, envelope(true, "ok", &message, serde_json::to_value(report).unwrap_or(Value::Null)))
        }
        Err(error) => failure(error),
    }
}

/// Run the `dirgha db` verb: print the JSON envelope and return the process exit code.
pub fn run_cli(args: &[String]) -> i32 {
    let (code, envelope) = execute(args);
    println!("{}", serde_json::to_string_pretty(&envelope).unwrap_or_else(|_| "{}".to_string()));
    code
}
