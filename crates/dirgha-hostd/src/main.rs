//! `dirgha-hostd` CLI: `init`, `serve`, `host`, `head`, `anchor`, `fingerprint`, `pair`, `connect`.
//!
//! `serve` is loopback only. `connect` is dial-out only: it opens one outbound connection and no
//! listening socket. No privileges, no configuration beyond a state directory.

use dirgha_hostd::dialout::{dial_out, DialOutConfig};
use dirgha_hostd::{bind, load_or_create_channel_key, serve, HostState, LOOPBACK};
use std::io::Write;
use std::path::PathBuf;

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
            let config = DialOutConfig {
                relay,
                slot,
                pair_on_first_use: args.iter().any(|arg| arg == "--pair"),
                expect_fingerprint: flag("--expect"),
            };
            if let Err(e) = dial_out(&state, &key, &config) {
                fail(&format!("dial-out ended: {e}"));
            }
            let _ = std::io::stdout().flush();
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

fn usage() {
    eprintln!(
        "usage:\n  dirgha-hostd init  [--state <dir>] [--port <n>]\n  dirgha-hostd serve [--state <dir>] [--port <n>]\n  dirgha-hostd host  [--state <dir>]\n  dirgha-hostd fingerprint [--state <dir>]\n  dirgha-hostd pair  [--state <dir>] --fingerprint <orch-fingerprint> [--label <name>]\n  dirgha-hostd connect [--state <dir>] --relay <host:port> --slot <hex> [--pair] [--expect <fingerprint>]"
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
