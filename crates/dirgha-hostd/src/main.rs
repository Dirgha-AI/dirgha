//! `dirgha-hostd` CLI: `init`, `serve`, `host`.
//!
//! Loopback only, no privileges, no configuration beyond a state directory.

use dirgha_hostd::{bind, serve, HostState, LOOPBACK};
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

fn usage() {
    eprintln!(
        "usage:\n  dirgha-hostd init  [--state <dir>] [--port <n>]\n  dirgha-hostd serve [--state <dir>] [--port <n>]\n  dirgha-hostd host  [--state <dir>]"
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
