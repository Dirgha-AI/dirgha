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
//! `DIRGHA_CLI_PATH` may point at a specific binary (useful where the npm
//! shim is a `.cmd` file a plain `Command::new("dirgha")` cannot resolve).

use crate::sidecar::BridgeError;
use serde::Serialize;
use std::env;
use std::process::Command;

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

pub(crate) fn cli_program() -> String {
    match env::var_os("DIRGHA_CLI_PATH") {
        Some(value) if !value.is_empty() => value.to_string_lossy().into_owned(),
        _ => "dirgha".to_owned(),
    }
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
                "`{program}` was not found. Install the CLI (npm install -g @dirgha/code) and make sure it is on PATH, or set DIRGHA_CLI_PATH."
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

    fn argv(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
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
