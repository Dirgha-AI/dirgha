//! `dirgha-hostd` CLI: `init`, `serve`, `host`, `head`, `anchor`, `fingerprint`, `pair`, `connect`,
//! `rotate-key`, `revoke`, `verify-ledger`, `scrub-env`, `policy-decision`.
//!
//! `serve` is loopback only. `connect` is dial-out only: it opens one outbound connection and no
//! listening socket. `scrub-env` and `policy-decision` are pure JSON transforms on stdin/stdout
//! (no state directory). No privileges, no configuration beyond a state directory.

use dirgha_hostd::dialout::{dial_out, DialOutConfig};
use dirgha_hostd::session::ReconnectPolicy;
use dirgha_hostd::{
    bind, load_or_create_channel_key, revoke_channel_peer, rotate_channel_key, serve,
    verify_ledger_file, HostState, LOOPBACK,
};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("--help");
    let flag = |name: &str| -> Option<String> {
        args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned()
    };
    let state_dir = PathBuf::from(flag("--state").unwrap_or_else(default_state_dir));

    match cmd {
        "init" => {
            let port = flag("--port").and_then(|p| p.parse::<u16>().ok()).unwrap_or(7420);
            match HostState::init(&state_dir, port) {
                Ok(state) => {
                    println!("{}", state.manifest.to_json().unwrap_or_default());
                    if let Err(e) = print_fingerprint(&state_dir) {
                        fail(&format!("cannot prepare the channel key: {e}"));
                    }
                }
                Err(e) => fail(&format!("init failed: {e}")),
            }
        }
        "serve" => {
            let mut state = match HostState::load(&state_dir) {
                Ok(state) => state,
                Err(e) => fail(&format!("cannot load host state from {}: {e}", state_dir.display())),
            };
            if let Some(port) = flag("--port") {
                state.manifest.listen = format!("{LOOPBACK}:{port}");
            }
            let port = state
                .manifest
                .listen
                .rsplit(':')
                .next()
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(7420);
            let listener = match bind(port) {
                Ok(listener) => listener,
                Err(e) => fail(&format!("cannot bind {LOOPBACK}:{port}: {e}")),
            };
            let addr = match listener.local_addr() {
                Ok(addr) => addr,
                Err(e) => fail(&format!("listener has no address: {e}")),
            };
            println!(
                "dirgha-hostd listening on http://{addr} host={} ledger={}",
                state.manifest.host.id, state.manifest.ledger_path
            );
            let _ = std::io::stdout().flush();
            if let Err(e) = serve(listener, &state) {
                fail(&format!("serve loop ended: {e}"));
            }
        }
        "connect" => {
            let state = match HostState::load(&state_dir) {
                Ok(state) => state,
                Err(e) => fail(&format!("cannot load host state from {}: {e}", state_dir.display())),
            };
            let relay = match flag("--relay") {
                Some(relay) => relay,
                None => fail("connect needs --relay <host:port>"),
            };
            let slot = match flag("--slot") {
                Some(slot) => slot,
                None => fail("connect needs --slot <routing token agreed with the orchestrator>"),
            };
            let key = match load_or_create_channel_key(&state.state_dir()) {
                Ok(key) => key,
                Err(e) => fail(&format!("cannot load the channel key: {e}")),
            };
            let mut reconnect = ReconnectPolicy::default();
            if let Some(attempts) = flag("--reconnect-attempts").and_then(|value| value.parse::<u32>().ok()) {
                reconnect.max_attempts = attempts;
            }
            if let Some(queue) = flag("--queue").and_then(|value| value.parse::<usize>().ok()) {
                reconnect.queue_capacity = queue;
            }
            if let Some(backoff) = flag("--backoff-ms").and_then(|value| value.parse::<u64>().ok()) {
                reconnect.initial_backoff_ms = backoff;
                reconnect.max_backoff_ms = backoff.saturating_mul(10);
            }
            let config = DialOutConfig {
                relay,
                slot,
                pair_on_first_use: args.iter().any(|arg| arg == "--pair"),
                expect_fingerprint: flag("--expect"),
                allow_remote: args.iter().any(|arg| arg == "--allow-remote"),
                reconnect,
            };
            if let Err(e) = dial_out(&state, &key, &config) {
                fail(&format!("dial-out ended: {e}"));
            }
            let _ = std::io::stdout().flush();
        }
        "rotate-key" => match rotate_channel_key(&state_dir) {
            Ok((key, previous)) => {
                println!("dirgha-hostd: channel key rotated -> {}", key.fingerprint());
                if !previous.is_empty() {
                    println!(
                        "dirgha-hostd: the orchestrator must pin the new fingerprint; {} is retired and will not authenticate again",
                        dirgha_channel::display_fingerprint(&previous)
                    );
                }
            }
            Err(e) => fail(&format!("cannot rotate the channel key: {e}")),
        },
        "revoke" => {
            let fingerprint = match flag("--fingerprint") {
                Some(fingerprint) => fingerprint,
                None => fail("revoke needs --fingerprint <the peer's channel fingerprint>"),
            };
            let reason = flag("--reason").unwrap_or_else(|| "revoked by the operator".to_string());
            if let Err(e) = revoke_channel_peer(&state_dir, &fingerprint, &reason) {
                fail(&format!("cannot revoke {fingerprint}: {e}"));
            }
            println!(
                "dirgha-hostd: revoked {} ({reason}); the peer is refused before any frame is read",
                dirgha_channel::display_fingerprint(&dirgha_channel::normalize_fingerprint(&fingerprint))
            );
        }
        "fingerprint" => {
            if let Err(e) = print_fingerprint(&state_dir) {
                fail(&format!("cannot load the channel key: {e}"));
            }
        }
        "pair" => {
            let fingerprint = match flag("--fingerprint") {
                Some(fingerprint) => fingerprint,
                None => fail("pair needs --fingerprint <the value read out of band>"),
            };
            let label = flag("--label").unwrap_or_else(|| "orchestrator".to_string());
            let path = dirgha_channel::PairingFile::path_in(&state_dir);
            let mut file = match dirgha_channel::PairingFile::load(&path) {
                Ok(file) => file,
                Err(e) => fail(&format!("cannot read {}: {e}", path.display())),
            };
            let normalized = dirgha_channel::normalize_fingerprint(&fingerprint);
            if normalized.len() != 32 {
                fail("a fingerprint is 32 hex characters (eight groups of four, dashed or not)");
            }
            if let Err(e) = file.record(&normalized, &label, dirgha_hostd::unix_now()) {
                fail(&format!("cannot record the pairing: {e}"));
            }
            if let Err(e) = file.save(&path) {
                fail(&format!("cannot write {}: {e}", path.display()));
            }
            println!(
                "dirgha-hostd: paired with {} ({label}) -> {}",
                dirgha_channel::display_fingerprint(&normalized),
                path.display()
            );
        }
        "host" => {
            let state = match HostState::load(&state_dir) {
                Ok(state) => state,
                Err(e) => fail(&format!("cannot load host state from {}: {e}", state_dir.display())),
            };
            println!("{}", state.manifest.host.to_json().unwrap_or_default());
        }
        "verify-ledger" => {
            let ledger = flag("--ledger").unwrap_or_else(|| fail("verify-ledger requires --ledger <path>"));
            let pubkey_path =
                flag("--pubkey").unwrap_or_else(|| fail("verify-ledger requires --pubkey <host.pub>"));
            let pubkey_hex = match fs::read_to_string(&pubkey_path) {
                Ok(text) => text.trim().to_string(),
                Err(e) => fail(&format!("cannot read {pubkey_path}: {e}")),
            };
            match verify_ledger_file(Path::new(&ledger), &pubkey_hex) {
                Ok(count) => println!("verified {count} receipt(s) in {ledger}"),
                Err(e) => fail(&format!("ledger verification failed: {e}")),
            }
        }
        "head" => {
            let state = match HostState::load(&state_dir) {
                Ok(state) => state,
                Err(e) => fail(&format!("cannot load host state from {}: {e}", state_dir.display())),
            };
            let segment_seq = flag("--segment").and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
            let head = match state.seal_segment_head(segment_seq) {
                Ok(head) => head,
                Err(e) => fail(&format!("cannot seal a segment head: {e}")),
            };
            match serde_json::to_string_pretty(&head) {
                Ok(json) => println!("{json}"),
                Err(e) => fail(&format!("cannot serialise the segment head: {e}")),
            }
        }
        "scrub-env" => run_scrub_env(),
        "policy-decision" => run_policy_decision(),
        "anchor" => {
            let heads: Vec<dirgha_core::segment::SegmentHead> = args
                .iter()
                .enumerate()
                .filter(|(_, arg)| *arg == "--head")
                .filter_map(|(index, _)| args.get(index + 1))
                .filter_map(|path| match std::fs::read_to_string(path) {
                    Ok(raw) => match serde_json::from_str::<dirgha_core::segment::SegmentHead>(&raw) {
                        Ok(head) => Some(head),
                        Err(e) => fail(&format!("cannot read segment head {path}: {e}")),
                    },
                    Err(e) => fail(&format!("cannot read segment head {path}: {e}")),
                })
                .collect();
            if heads.is_empty() {
                fail("anchor needs at least one --head <path>");
            }
            let anchor = dirgha_core::segment::Anchor::seal(heads);
            match anchor.to_json() {
                Ok(json) => println!("{json}"),
                Err(e) => fail(&format!("cannot serialise the anchor: {e}")),
            }
        }
        other => {
            eprintln!("unknown command '{other}'");
            usage();
            std::process::exit(2);
        }
    }
}

fn print_fingerprint(state_dir: &std::path::Path) -> Result<(), String> {
    let key = load_or_create_channel_key(state_dir).map_err(|e| e.to_string())?;
    println!("dirgha-hostd channel fingerprint: {}", key.fingerprint());
    Ok(())
}

#[derive(Debug, Deserialize)]
struct ScrubEnvRequest {
    #[serde(default)]
    schema: Option<String>,
    env: BTreeMap<String, String>,
    #[serde(default)]
    appdir: Option<String>,
    #[serde(rename = "pathSeparator", default)]
    path_separator: Option<String>,
}

fn default_path_separator() -> char {
    if cfg!(windows) {
        ';'
    } else {
        ':'
    }
}

fn scrub_env_delta(raw: &str) -> Result<dirgha_core::ScrubDelta, String> {
    let request: ScrubEnvRequest =
        serde_json::from_str(raw).map_err(|error| format!("invalid request JSON: {error}"))?;
    if let Some(schema) = request.schema.as_deref() {
        if schema != dirgha_core::EXEC_ENV_SCHEMA {
            return Err(format!(
                "unsupported schema {schema:?}; expected {:?}",
                dirgha_core::EXEC_ENV_SCHEMA
            ));
        }
    }
    let separator = match request.path_separator.as_deref() {
        None => default_path_separator(),
        Some(":") => ':',
        Some(";") => ';',
        Some(other) => {
            return Err(format!(
                "pathSeparator must be \":\" or \";\", got {other:?}"
            ))
        }
    };
    Ok(dirgha_core::scrub_launcher_env(
        &request.env,
        request.appdir.as_deref(),
        separator,
    ))
}

/// CLI Subcommand: `dirgha-hostd scrub-env` (pure JSON transform: stdin request -> stdout delta).
fn run_scrub_env() {
    let mut raw = String::new();
    let mut stdin = std::io::stdin();
    if let Err(error) = stdin.read_to_string(&mut raw) {
        scrub_env_fail(&format!("cannot read stdin: {error}"));
    }
    let delta = match scrub_env_delta(&raw) {
        Ok(delta) => delta,
        Err(message) => scrub_env_fail(&message),
    };
    match serde_json::to_string(&delta) {
        Ok(json) => println!("{json}"),
        Err(error) => scrub_env_fail(&format!("cannot serialise delta: {error}")),
    }
}

fn scrub_env_fail(message: &str) -> ! {
    eprintln!(
        "{}",
        serde_json::json!({
            "error": {
                "code": "INVALID_EXEC_ENV_REQUEST",
                "message": message,
            }
        })
    );
    std::process::exit(2);
}

/// CLI Subcommand: `dirgha-hostd policy-decision` (pure JSON transform: stdin request -> stdout decision).
fn run_policy_decision() {
    let mut raw = String::new();
    let mut stdin = std::io::stdin();
    if let Err(error) = stdin.read_to_string(&mut raw) {
        policy_decision_fail(&format!("cannot read stdin: {error}"));
    }
    let decision = match lokahi_gate::policy_decision::evaluate_policy_decision_json(&raw) {
        Ok(decision) => decision,
        Err(error) => policy_decision_fail(&error.to_string()),
    };
    match serde_json::to_string(&decision) {
        Ok(json) => println!("{json}"),
        Err(error) => policy_decision_fail(&format!("cannot serialise decision: {error}")),
    }
}

fn policy_decision_fail(message: &str) -> ! {
    eprintln!(
        "{}",
        serde_json::json!({
            "error": {
                "code": "INVALID_POLICY_DECISION_REQUEST",
                "message": message,
            }
        })
    );
    std::process::exit(2);
}

fn usage() {
    eprintln!(
        "usage:\n  dirgha-hostd init  [--state <dir>] [--port <n>]\n  dirgha-hostd serve [--state <dir>] [--port <n>]\n  dirgha-hostd host  [--state <dir>]\n  dirgha-hostd fingerprint [--state <dir>]\n  dirgha-hostd pair  [--state <dir>] --fingerprint <orch-fingerprint> [--label <name>]\n  dirgha-hostd connect [--state <dir>] --relay <host:port> --slot <hex> [--pair] [--expect <fingerprint>] [--allow-remote] [--reconnect-attempts <n>] [--queue <n>] [--backoff-ms <n>]\n  dirgha-hostd rotate-key [--state <dir>]\n  dirgha-hostd revoke [--state <dir>] --fingerprint <peer-fingerprint> [--reason <text>]\n  dirgha-hostd verify-ledger --ledger <ledger.jsonl> --pubkey <host.pub>\n  dirgha-hostd scrub-env  # read {{env, appdir?, pathSeparator?}} JSON on stdin, write {{remove, set}} delta on stdout\n  dirgha-hostd policy-decision  # read a dirgha.policy-decision.request/v1 JSON on stdin, write a dirgha.policy-decision/v1 JSON on stdout"
    );
}

fn fail(message: &str) -> ! {
    eprintln!("dirgha-hostd: {message}");
    std::process::exit(1);
}

fn default_state_dir() -> String {
    if let Ok(dir) = std::env::var("DIRGHA_HOSTD_STATE") {
        return dir;
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".dirgha").join("hostd").to_string_lossy().to_string()
}
