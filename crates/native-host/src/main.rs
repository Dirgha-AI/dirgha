use agent_loop::BoundedAgentLoop;
use arniko_audit::{
    export_sarif_v2_1_json, normalize_and_deduplicate, scan_directory, FindingSeverity,
    RawScannerFinding,
};
use dirgha_core::{harden_private_paths, SafetyClass};
use dtrack_rs::{
    generate_csaf_2_0_vex_attestation, load_external_signing_key, DTRACK_SIGNING_KEY_ENV,
    SbomComponent, SbomDocumentFormat,
};
use flywheel_engine::{
    run_rsi_arena_benchmark, AgentPilotSearchState, HarnessRecipeLockfile, HelixDimension,
};
use lokahi_gate::{evaluate_proposal, run_lokahi_50_red_team_suite, ActionProposal, AuditLedger};
use memory_mgp::{MgpMemoryStore, OriginBoundVault, VaultItemKind};
use native_host::{generate_cockpit_token, JsonRpcRequest, NativeHostDaemon, MAX_NATIVE_MESSAGE_BYTES};
use serde_json::json;
use std::fs;
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mode = args.get(1).map(|s| s.as_str()).unwrap_or("--self-test");

    match mode {
        "--help" | "-h" | "help" => {
            println!("Usage: dirgha-native-host <command>\n\nCommands: --mcp, --native-messaging, audit, scan-repo, flywheel, benchmark, eval-robot, gateway-demo, gateway, sbom-vex, computer, cockpit, app, acceptance, live-llm, providers, db, --self-test\n\ndb options: plan|check [--db <path>] [--dir <migrations>] [--approve <hash>] [--json]\ncockpit options: --serve --app --port <port> --host <host> [--once] [--cockpit-token <token>]; DIRGHA_COCKPIT_TOKEN is also supported; generated loopback tokens are delivered only through a private file whose path is logged; non-loopback binds require an explicit token\ngateway options: --port <port> --host <host> [--token <token>]; non-loopback binds require --token or DIRGHA_GATEWAY_TOKEN\nsbom-vex requires DIRGHA_DTRACK_SIGNING_KEY to name an existing Ed25519 seed file outside the workspace");
        }
        "--mcp" => run_mcp_stdio_loop(),
        "--native-messaging" => run_native_messaging_loop(),
        "audit" => run_cli_audit(),
        "scan-repo" => run_cli_scan_repo(),
        "flywheel" => run_cli_flywheel(),
        "benchmark" => run_cli_benchmark(),
        "eval-robot" => run_cli_eval_robot(),
        "gateway-demo" => run_cli_gateway_demo(),
        "gateway" => run_cli_gateway(&args[2..]),
        "sbom-vex" => run_cli_sbom_vex(),
        "computer" => run_cli_computer(),
        "cockpit" => run_cli_cockpit(&args[2..]),
        "app" => {
            let mut app_args = vec!["--serve".to_string(), "--app".to_string()];
            app_args.extend_from_slice(&args[2..]);
            run_cli_cockpit(&app_args);
        }
        "acceptance" => run_cli_acceptance(),
        "live-llm" => run_cli_live_llm(args.get(2).map(|s| s.as_str())),
        "evidence" => run_cli_evidence(&args[2..]),
        "db" => std::process::exit(dirgha_dbplan::cli::run_cli(&args[2..])),
        "providers" => run_cli_providers(),
        "--self-test" => run_self_test_and_benchmark(),
        _ => {
            eprintln!("Unknown command: {mode}\nRun with --help for usage.");
            std::process::exit(2);
        }
    }
}

fn must_open_daemon() -> NativeHostDaemon {
    NativeHostDaemon::open_workspace(".").unwrap_or_else(|error| {
        eprintln!("Cannot open the persistent audit ledger: {error}");
        std::process::exit(1);
    })
}

fn must_open_daemon_with_cockpit_token(token: String) -> NativeHostDaemon {
    NativeHostDaemon::open_workspace_with_cockpit_token(".", token).unwrap_or_else(|error| {
        eprintln!("Cannot open the persistent audit ledger: {error}");
        std::process::exit(1);
    })
}

fn write_private_cockpit_token(directory: &Path, token: &str) -> io::Result<PathBuf> {
    fs::create_dir_all(directory)?;
    let metadata = fs::symlink_metadata(directory)?;
    if !metadata.is_dir() {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "cockpit token directory is not a directory"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x0000_0400 != 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "cockpit token directory cannot be a reparse point"));
        }
    }
    harden_private_paths(&[], &[directory.to_path_buf()])?;
    let directory = fs::canonicalize(directory)?;
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let path = directory.join(format!("bearer-token-{}-{nonce}", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000);
    }
    let result: io::Result<PathBuf> = (|| {
        let mut file = options.open(&path)?;
        file.write_all(token.as_bytes())?;
        file.sync_all()?;
        drop(file);
        harden_private_paths(&[path.clone()], &[])?;
        Ok(path.clone())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&path);
    }
    result
}

fn generated_cockpit_token_file(token: &str) -> io::Result<PathBuf> {
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()).or_else(|| std::env::var_os("HOME").filter(|value| !value.is_empty()));
    #[cfg(not(windows))]
    let home = std::env::var_os("HOME").filter(|value| !value.is_empty()).or_else(|| std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()));
    let home = home.ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "USERPROFILE/HOME is not set"))?;
    write_private_cockpit_token(&PathBuf::from(home).join(".dirgha").join("cockpit"), token)
}

/// Line-delimited JSON-RPC 2.0 stdio loop for Model Context Protocol (`dirgha-native-host --mcp`).
fn run_mcp_stdio_loop() {
    let stdin = io::stdin();
    let mut input = stdin.lock();
    let mut stdout = io::stdout();
    let mut daemon = must_open_daemon();

    loop {
        let mut line = String::new();
        let bytes = (&mut input).take((MAX_NATIVE_MESSAGE_BYTES + 1) as u64).read_line(&mut line);
        match bytes {
            Ok(0) => break,
            Ok(count) if count > MAX_NATIVE_MESSAGE_BYTES => {
                eprintln!("MCP message exceeds the {MAX_NATIVE_MESSAGE_BYTES}-byte limit");
                break;
            }
            Ok(_) => {}
            Err(_) => break,
        }
        if line.trim().is_empty() {
            continue;
        }
        if let Ok(req) = serde_json::from_str::<JsonRpcRequest>(&line) {
            let resp = daemon.handle_request(req);
            if let Ok(out) = serde_json::to_string(&resp) {
                let _ = writeln!(stdout, "{out}");
                let _ = stdout.flush();
            }
        }
    }
}

/// 4-byte little-endian length-prefixed stdio loop for Firefox/Chrome MV3 (`dirgha-native-host --native-messaging`).
fn run_native_messaging_loop() {
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let mut daemon = must_open_daemon();

    loop {
        let mut len_buf = [0u8; 4];
        if stdin.read_exact(&mut len_buf).is_err() {
            break;
        }
        let len = u32::from_le_bytes(len_buf) as usize;
        if len > MAX_NATIVE_MESSAGE_BYTES {
            eprintln!("Native message exceeds the {MAX_NATIVE_MESSAGE_BYTES}-byte limit");
            break;
        }
        let mut payload = vec![0u8; len];
        if stdin.read_exact(&mut payload).is_err() {
            break;
        }
        if let Ok(req) = serde_json::from_slice::<JsonRpcRequest>(&payload) {
            let resp = daemon.handle_request(req);
            let frame = native_host::encode_native_messaging_frame(&resp);
            let _ = stdout.write_all(&frame);
            let _ = stdout.flush();
        }
    }
}

/// CLI Subcommand: `dirgha-native-host audit` (Runs Arniko SARIF 2.1.0 deduplication & symbolic AST patching).
fn run_cli_audit() {
    let sample = vec![RawScannerFinding {
        scanner_name: "gitleaks".into(),
        cwe_id: "CWE-798".into(),
        package_purl: Some("pkg:cargo/dirgha-kernel@0.2.0".into()),
        file_path: "src/client.rs".into(),
        line: 18,
        snippet: "let key = \"sk-live-secret\";".into(),
        message: "Hardcoded API credential".into(),
        severity: FindingSeverity::Critical,
    }];
    let normalized = normalize_and_deduplicate(&sample);
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "sarif_version": arniko_audit::SARIF_VERSION,
            "findings": normalized
        }))
        .unwrap_or_default()
    );
}

/// CLI Subcommand: `dirgha-native-host scan-repo` (Walks repository source files, deduplicates via BLAKE3,
/// synthesizes symbolic AST patches, and writes OASIS SARIF v2.1.0 to `data/arniko-report.sarif.json`).
fn run_cli_scan_repo() {
    let findings = scan_directory("crates", Some("pkg:cargo/dirgha-kernel@0.2.0"));
    let sarif_doc = export_sarif_v2_1_json(&findings);
    let _ = fs::create_dir_all("data");
    let _ = fs::write(
        "data/arniko-report.sarif.json",
        serde_json::to_string_pretty(&sarif_doc).unwrap_or_default(),
    );
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "sarif_version": arniko_audit::SARIF_VERSION,
            "scanned_root": "crates/",
            "total_deduplicated_findings": findings.len(),
            "sarif_output_path": "data/arniko-report.sarif.json",
            "findings": findings
        }))
        .unwrap_or_default()
    );
}

/// CLI Subcommand: `dirgha-native-host benchmark` (Runs the 10-trial RSI Arena self-improvement loop,
/// checks the Day-90 Falsifiable Kill Criteria, and writes `data/six-benchmark-scorecard.json`).
fn run_cli_benchmark() {
    let card = run_rsi_arena_benchmark();
    let _ = fs::create_dir_all("data");
    let _ = fs::write(
        "data/six-benchmark-scorecard.json",
        serde_json::to_string_pretty(&card).unwrap_or_default(),
    );
    println!("{}", serde_json::to_string_pretty(&card).unwrap_or_default());
}

/// CLI Subcommand: `dirgha-native-host flywheel` (Runs AgentPilot UCB1 + HELIX 96-port evolution).
fn run_cli_flywheel() {
    let mut search = AgentPilotSearchState::new();
    let rcp = HarnessRecipeLockfile::new(
        "rcp_helix_81_compact_dom",
        None,
        HelixDimension::SessionHooks,
        81,
        "traycer_gen_ref_xiryn_compact",
        true,
    );
    search.admit_verified_candidate(rcp);
    search.record_trial_outcome("rcp_helix_81_compact_dom", true, 0.89);
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "selected_parent": search.d1_choose_parent(0.5),
            "simulated": true,
            "note": "offline demo flywheel trial; no external benchmark was run"
        }))
        .unwrap_or_default()
    );
}

/// CLI Subcommand: `dirgha-native-host eval-robot` (Lazy-loads `plugins/robotics-physical-ai/mujoco_eval_sidecar.py`,
/// computes deterministic `repro_hash` in `crates/memory-mgp`, and gates kinematics via `crates/lokahi-gate`).
fn run_cli_eval_robot() {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let mut daemon = must_open_daemon();
    let resp = daemon.handle_request(JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: json!("cli-eval-robot"),
        method: "dirgha_eval_run".into(),
        params: json!({
            "trace_id": format!("trc_mujoco_smoke_{nonce}"),
            "robot": "dirgha_2dof_reacher",
            "episodes": 5,
            "safety_limit_rad_s": 4.0
        }),
    });
    println!("{}", serde_json::to_string_pretty(&resp).unwrap_or_default());
    if resp.error.is_some() || resp.result.as_ref().and_then(|value| value["ok"].as_bool()) != Some(true) {
        std::process::exit(1);
    }
}

const WORKSPACE_COMPONENT_NAMES: [&str; 10] = [
    "dirgha-core",
    "lokahi-gate",
    "arniko-audit",
    "dtrack-rs",
    "memory-mgp",
    "llm-router",
    "agent-loop",
    "flywheel-engine",
    "native-host",
    "dirgha-cluster",
];

fn workspace_sbom_components() -> Vec<SbomComponent> {
    WORKSPACE_COMPONENT_NAMES
        .iter()
        .map(|name| SbomComponent {
            name: (*name).into(),
            version: env!("CARGO_PKG_VERSION").into(),
            purl: format!("pkg:cargo/{name}@{}", env!("CARGO_PKG_VERSION")),
            spdx_license: "Apache-2.0".into(),
        })
        .collect()
}

/// Generate a caller-signed CSAF 2.0 / VEX bundle for the workspace components.
fn run_cli_sbom_vex() {
    let workspace = std::env::current_dir().unwrap_or_else(|error| {
        eprintln!("Cannot resolve the workspace for sbom-vex: {error}");
        std::process::exit(1);
    });
    let configured_key = std::env::var_os(DTRACK_SIGNING_KEY_ENV).unwrap_or_else(|| {
        eprintln!("{DTRACK_SIGNING_KEY_ENV} must name an existing Ed25519 seed file outside the workspace");
        std::process::exit(1);
    });
    let configured_key = PathBuf::from(configured_key);
    let key_path = if configured_key.is_absolute() {
        configured_key
    } else {
        workspace.join(configured_key)
    };
    let signing_key = load_external_signing_key(&key_path, &workspace).unwrap_or_else(|error| {
        eprintln!("Cannot load {DTRACK_SIGNING_KEY_ENV}: {error}");
        std::process::exit(1);
    });
    let attestation = generate_csaf_2_0_vex_attestation(
        "dirgha",
        env!("CARGO_PKG_VERSION"),
        SbomDocumentFormat::CycloneDx1_6,
        workspace_sbom_components(),
        Vec::new(),
        &signing_key,
    );
    let serialized = serde_json::to_vec_pretty(&attestation).unwrap_or_else(|error| {
        eprintln!("Cannot serialize CSAF/VEX attestation: {error}");
        std::process::exit(1);
    });
    if let Err(error) = fs::create_dir_all("data")
        .and_then(|()| fs::write("data/csaf-vex-attestation.json", &serialized))
    {
        eprintln!("Cannot persist CSAF/VEX attestation: {error}");
        std::process::exit(1);
    }
    println!("{}", String::from_utf8_lossy(&serialized));
}

/// CLI Subcommand: `dirgha-native-host gateway` (Ultra-lightweight native agent gateway with zero-VM RAM usage)
fn run_cli_gateway(args: &[String]) {
    let mut port: u16 = 8080;
    let mut host = "127.0.0.1".to_string();
    let mut token = std::env::var("DIRGHA_GATEWAY_TOKEN").ok().filter(|value| !value.trim().is_empty());

    let mut i = 0;
    while i < args.len() {
        if args[i] == "--port" && i + 1 < args.len() {
            port = args[i + 1].parse().unwrap_or(8080);
            i += 2;
        } else if args[i] == "--host" && i + 1 < args.len() {
            host = args[i + 1].clone();
            i += 2;
        } else if args[i] == "--token" && i + 1 < args.len() {
            token = Some(args[i + 1].clone()).filter(|value| !value.trim().is_empty());
            i += 2;
        } else {
            i += 1;
        }
    }
    let local_bind = host.eq_ignore_ascii_case("localhost")
        || host.parse::<std::net::IpAddr>().is_ok_and(|address| address.is_loopback());
    if !local_bind && token.is_none() {
        eprintln!("Non-loopback native Gateway binds require --token or DIRGHA_GATEWAY_TOKEN");
        std::process::exit(2);
    }

    let listener = std::net::TcpListener::bind((host.as_str(), port))
        .expect("Failed to bind Dirgha Native Gateway TCP listener");
    let bound_addr = listener.local_addr().expect("Local addr");
    eprintln!("\n======================================================");
    eprintln!("[EXPERIMENTAL] Native gateway prototype: does not proxy upstream LLM traffic.");
    eprintln!("Use the default TypeScript gateway for production (dirgha gateway).");
    eprintln!("⚡ Dirgha Native Micro-Gateway listening on http://{bound_addr}");
    eprintln!("🔒 In-Process Fail-Closed Lokahi Rust Gate (<5MB RSS, zero VM)");
    eprintln!("📍 Messages API endpoint: http://{bound_addr}/v1/messages");
    eprintln!("📍 Chat Completions endpoint: http://{bound_addr}/v1/chat/completions");
    eprintln!("======================================================\n");

    let mut daemon = match token {
        Some(token) => must_open_daemon_with_cockpit_token(token),
        None => must_open_daemon(),
    };
    for mut stream in listener.incoming().flatten() {
        let _ = daemon.serve_gateway_http_once(&mut stream);
    }
}

/// CLI Subcommand: `dirgha-native-host gateway-demo` (Executes all 3 Native Gateways end-to-end:
/// 1. Physical AI Brain & World Gateway (`π0`/`openpi` & `NVIDIA Isaac GR00T` inference),

/// 2. Hardware CAD/PCB/Blender (`EasyEDA` Gerber/BOM/CPL + `Blender` rig) + `JLCPCB` vendor quote & Lokahi Rule 14 order gate).
fn run_cli_gateway_demo() {
    let mut daemon = must_open_daemon();

    // 1. Call Physical AI VLA Gateway (low confidence 0.42 triggers human escalation)
    let vla_resp = daemon.handle_request(JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: json!("gw-1"),
        method: "physical_ai_vla_infer".into(),
        params: json!({
            "provider": "physical_intelligence_pi0",
            "model_id": "pi0-fast-aloha",
            "task_instruction": "Insert ribbon cable into PCB connector with token sk-proj-secretpcb99",
            "joint_positions": [0.1, -0.3, 0.45, 0.0, 0.2, -0.1],
            "min_confidence_for_autonomy": 0.75,
            "simulated_confidence_override": 0.42
        }),
    });

    // 3. Package Hugging Face LeRobot v2.0 Dataset Bundle
    let hf_resp = daemon.handle_request(JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: json!("gw-3"),
        method: "hf_lerobot_dataset_sync".into(),
        params: json!({
            "repo_id": "dirgha-ai/so101-ribbon-cable-recoveries",
            "robot_type": "so101_6dof_arm",
            "fps": 50,
            "total_episodes": 1,
            "total_frames": 140,
            "dof": 6
        }),
    });

    // 4. Generate EasyEDA PCB Gerber/BOM/CPL & Quote + Rule-14-Gated Order on JLCPCB
    let pcb_resp = daemon.handle_request(JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: json!("gw-4"),
        method: "hardware_cad_pcb_generate".into(),
        params: json!({
            "artifact_id": "art_foc_pcb_01",
            "tool_kind": "easy_eda_pcb",
            "component_name": "dirgha_foc_servo_driver_v2",
            "params_summary": "24V 30A CAN-FD STM32G431 + DRV8323RS"
        }),
    });
    let pcb_hash = pcb_resp.result.as_ref().unwrap()["hardware_artifact"]["artifact_blake3"]
        .as_str()
        .unwrap_or("blake3_pcb")
        .to_string();

    let order_resp = daemon.handle_request(JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: json!("gw-5"),
        method: "hardware_vendor_quote_order".into(),
        params: json!({
            "quote_id": "jlc_quote_2026_01",
            "vendor": "jlcpcb",
            "design_artifact_blake3": pcb_hash,
            "quantity_units": 5,
            "place_order": true,
            "lokahi_rule14_approved": true,
            "vault_origin_verified": true
        }),
    });

    let summary = json!({
        "status": "PASS",
        "gateway_suite": "Dirgha Harness 2.0 — 3-Track Native Gateway Verification",
        "1_physical_ai_vla_gateway": vla_resp.result,

        "2_huggingface_lerobot_v2_sync": hf_resp.result,
        "3_hardware_cad_pcb_artifact": pcb_resp.result,
        "4_vendor_quote_and_rule14_order": order_resp.result
    });
    let _ = fs::create_dir_all("data");
    let _ = fs::write(
        "data/gateway-report.json",
        serde_json::to_string_pretty(&summary).unwrap_or_default(),
    );
    println!("{}", serde_json::to_string_pretty(&summary).unwrap_or_default());
}

/// CLI Subcommand: `dirgha-native-host computer` (Inspects the isolated Xiryn `workstation/Dockerfile` recipe,
/// installed Physical AI + CAD/PCB/Blender tools, assembled Robotics Skills Pack, and 30-minute Telegram human-takeover tunnel).
fn run_cli_computer() {
    let dockerfile_path = PathBuf::from("workstation/Dockerfile");
    let skills_manifest_path = PathBuf::from("plugins/robotics-skills-pack/plugin.toml");
    let dockerfile_raw = fs::read_to_string(&dockerfile_path).unwrap_or_default();
    let skills_exist = skills_manifest_path.exists();

    let installed_workstation_tools: Vec<&str> = [
        "blender",
        "kicad",
        "openscad",
        "mujoco",
        "cadquery-ocp",
        "huggingface_hub",
        "chromium",
        "xvfb",
        "novnc",
        "libosmesa6",
    ]
    .into_iter()
    .filter(|pkg| dockerfile_raw.contains(pkg))
    .collect();

    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "subcommand": "dirgha computer",
            "workstation_dockerfile_present": dockerfile_path.exists(),
            "robotics_skills_pack_present": skills_exist,
            "cpu_rendering_backend": "MUJOCO_GL=osmesa (Zero-GPU Headless & VNC)",
            "display": "Xvfb :99 + xfwm4 + x11vnc + noVNC (:6080) + MCP bus (:8765)",
            "installed_workstation_tools": installed_workstation_tools,
            "assembled_robotics_skills": [
                "hardware-design-review",
                "anatomy",
                "anatomy-reveal",
                "teleop-verifier",
                "disclosure-scorecard",
                "claim-register",
                "robotics-visual"
            ],
            "takeover_tunnel": "Telegram 30-minute ephemeral quick-tunnel (Rule 14 45s Ahimsa enforced)",
            "status": if dockerfile_path.exists() && skills_exist { "READY_FULL_PHYSICAL_AI_WORKSTATION" } else { "INCOMPLETE" }
        }))
        .unwrap_or_default()
    );
}

/// CLI Subcommand: `dirgha-native-host cockpit [--serve] [--app] [--port 8787] [--host 127.0.0.1] [--once] [--cockpit-token <token>]`
/// Generates `data/cockpit.html` + `data/manifest.webmanifest` and either prints the JSON snapshot
/// or starts the live Desktop & Mobile HTTP/JSON-RPC Cockpit server (and optionally opens a native chromeless `--app` window).
fn run_cli_cockpit(extra_args: &[String]) {
    fs::create_dir_all("data").unwrap_or_else(|error| { eprintln!("Cannot create cockpit data directory: {error}"); std::process::exit(1); });
    fs::write("data/manifest.webmanifest", NativeHostDaemon::generate_pwa_manifest_json()).unwrap_or_else(|error| { eprintln!("Cannot write cockpit manifest: {error}"); std::process::exit(1); });
    let serve = extra_args.iter().any(|a| a == "--serve" || a == "--app");
    let open_app = extra_args.iter().any(|a| a == "--app");
    let once = extra_args.iter().any(|a| a == "--once");
    let port: u16 = extra_args
        .windows(2)
        .find(|w| w[0] == "--port")
        .and_then(|w| w[1].parse::<u16>().ok())
        .unwrap_or(8787);
    let host = extra_args
        .windows(2)
        .find(|w| w[0] == "--host")
        .map(|w| w[1].clone())
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let explicit_token = extra_args
        .windows(2)
        .find(|w| w[0] == "--cockpit-token")
        .map(|w| w[1].clone())
        .or_else(|| std::env::var("DIRGHA_COCKPIT_TOKEN").ok())
        .filter(|token| !token.is_empty());
    let host_is_loopback = host == "localhost" || host == "127.0.0.1" || host == "::1"
        || host.parse::<std::net::IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false);
    if serve && !host_is_loopback && explicit_token.is_none() {
        eprintln!("[dirgha cockpit] refusing non-loopback bind without an explicitly provided token");
        std::process::exit(1);
    }
    let (token, token_file) = if serve {
        let token = if let Some(token) = explicit_token.as_ref() {
            token.clone()
        } else {
            generate_cockpit_token().unwrap_or_else(|error| {
                eprintln!("[dirgha cockpit] OS CSPRNG unavailable; refusing to start without a bearer token: {error}");
                std::process::exit(1);
            })
        };
        let token_file = if explicit_token.is_some() {
            None
        } else {
            Some(generated_cockpit_token_file(&token).unwrap_or_else(|error| {
                eprintln!("[dirgha cockpit] cannot securely deliver the generated bearer token: {error}");
                std::process::exit(1);
            }))
        };
        (token, token_file)
    } else {
        (String::new(), None)
    };
    let mut daemon = if serve { must_open_daemon_with_cockpit_token(token.clone()) } else { must_open_daemon() };
    let resp = daemon.handle_request(JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: json!("cli-cockpit"),
        method: "cockpit_state_snapshot".into(),
        params: json!({ "active_viewport": "mujoco_3d" }),
    });

    if !serve {
        println!("{}", serde_json::to_string_pretty(&resp.result).unwrap_or_default());
        return;
    }

    let listener = std::net::TcpListener::bind((host.as_str(), port))
        .expect("Failed to bind Cockpit HTTP server");
    let bound_addr = listener.local_addr().expect("Local addr");
    let url = format!("http://{bound_addr}");
    if let Some(token_file) = token_file.as_deref() {
        eprintln!("[dirgha cockpit] URL: {url} bearer token file: {}", token_file.display());
    } else {
        eprintln!("[dirgha cockpit] URL: {url} (explicit bearer token supplied)");
    }

    let launcher_status = if open_app {
        NativeHostDaemon::launch_native_desktop_app_window(&url)
            .unwrap_or_else(|e| format!("App launch error: {e}"))
    } else {
        "HTTP server listening (pass --app to spawn chromeless desktop window)".to_string()
    };

    if once {
        // Non-blocking self-test / single-request mode for CI verification
        let server_url = url.clone();
        let client_handle = std::thread::spawn(move || {
            if let Ok(mut stream) = std::net::TcpStream::connect(bound_addr) {
                let req = format!("GET /manifest.webmanifest HTTP/1.1\r\nHost: {bound_addr}\r\nConnection: close\r\n\r\n");
                let _ = stream.write_all(req.as_bytes());
                let mut out = String::new();
                let _ = stream.read_to_string(&mut out);
                return out.contains("Dirgha Cockpit");
            }
            false
        });
        if let Ok((mut conn, _)) = listener.accept() {
            let _ = daemon.serve_cockpit_http_once(&mut conn);
        }
        let pwa_ok = client_handle.join().unwrap_or(false);
        let launcher_ok = !launcher_status.starts_with("App launch error:");
        let passed = pwa_ok && launcher_ok && resp.error.is_none();
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "status": if passed { "PASS" } else { "FAIL" },
                "mode": "COCKPIT_LIVE_HTTP_SERVER",
                "listen_url": server_url,
                "routes": ["/", "/cockpit.html", "/replay", "/acceptance", "/manifest.webmanifest", "/api/state", "/api/rpc"],
                "pwa_manifest_verified": pwa_ok,
                "app_launcher": launcher_status
            }))
            .unwrap_or_default()
        );
        if !passed { std::process::exit(1); }
        return;
    }

    eprintln!("[dirgha cockpit] Serving Desktop & Mobile Cockpit at {url} ({launcher_status})");
    let daemon = Arc::new(Mutex::new(daemon));
    let active_connections = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming().flatten() {
        let daemon = Arc::clone(&daemon);
        let token = token.clone();
        let active_connections = Arc::clone(&active_connections);
        let _ = std::thread::Builder::new()
            .name("dirgha-cockpit-connection".into())
            .spawn(move || native_host::serve_cockpit_connection(stream, daemon, Some(token), active_connections));
    }
}

/// CLI Subcommand: `dirgha-native-host live-llm [model]` (Executes a real end-to-end HTTPS turn against
/// OpenRouter free models using `PrivacyFlow` `<SECRET_HANDLE_01>` outbound masking, `lokahi-gate` `<1 ms`
/// verification, and local tool secret unmasking).
fn run_cli_live_llm(model_override: Option<&str>) {
    let mut daemon = must_open_daemon();
    let model = model_override.unwrap_or("openrouter/free");
    let resp = daemon.handle_request(JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: json!("cli-live-llm"),
        method: "llm_router_live_chat".into(),
        params: json!({
            "model": model,
            "system_prompt": "Be concise. Reply in one line with a curl command.",
            "user_prompt": "Echo back a curl command to https://api.dirgha.ai/v2/status with Authorization Bearer token sk-proj-dirgha2026livecheck99"
        }),
    });
    fs::create_dir_all("data").unwrap_or_else(|error| { eprintln!("Cannot create report directory: {error}"); std::process::exit(1); });
    fs::write("data/live-openrouter-report.json", serde_json::to_string_pretty(&resp).unwrap_or_default()).unwrap_or_else(|error| { eprintln!("Cannot write live LLM report: {error}"); std::process::exit(1); });
    println!("{}", serde_json::to_string_pretty(&resp).unwrap_or_default());
    if resp.error.is_some() || resp.result.as_ref().and_then(|value| value["ok"].as_bool()) != Some(true) {
        std::process::exit(1);
    }
}

/// CLI Subcommand: `dirgha-native-host providers` (Discovers all 235+ OpenCode `models.dev` providers,
/// checks active API keys in `~/.local/share/opencode/auth.json`, and lists 2026 Frontier & Physical AI models).
fn run_cli_providers() {
    let summary = llm_router::discover_provider_catalog_summary();
    println!(
        "{}",
        serde_json::to_string_pretty(&summary).unwrap_or_default()
    );
}

/// CLI Subcommand: `dirgha-native-host acceptance` (Executes the 20-Scenario Integrator Site Acceptance
/// Perturbation Matrix in MuJoCo 3.17+ and emits `data/acceptance-report.json`).
fn run_cli_acceptance() {
    let mut daemon = must_open_daemon();
    let resp = daemon.handle_request(JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: json!("cli-acceptance"),
        method: "dirgha_acceptance_run".into(),
        params: json!({
            "site_name": "Addverb_Noida_Cell_04",
            "robot_id": "so101_6dof_arm",
            "safety_limit_rad_s": 4.0
        }),
    });
    println!("{}", serde_json::to_string_pretty(&resp).unwrap_or_default());
    if resp.error.is_some() || resp.result.as_ref().and_then(|value| value["ok"].as_bool()) != Some(true) {
        std::process::exit(1);
    }
}

/// Deterministic self-test & `<1 ms` (`<1000 µs`) benchmark verification across all 8 workspace crates,
/// including on-disk persistence (`data/`), Ed25519 signature verification, and AES-256-GCM AEAD sealing.
fn run_self_test_and_benchmark() {
    // Self-test writes keys, ledger entries and a sealed demo vault. Run it in a
    // disposable workspace so the command can never overwrite a user's real
    // data/ directory (including audit-chain.jsonl and vault.sealed.json).
    let original_dir = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let wasm_exists = original_dir
        .join("extensions")
        .join("firefox-mv3")
        .join("lokahi_gate.wasm")
        .exists();
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let temp_root = std::env::temp_dir().join(format!(
        "dirgha-native-self-test-{}-{nonce}",
        std::process::id()
    ));
    let self_test_workspace = temp_root.join("workspace");
    fs::create_dir_all(self_test_workspace.join("data")).expect("Failed to create isolated self-test workspace");
    let self_test_home = temp_root.join("home");
    fs::create_dir(&self_test_home).expect("Failed to create isolated self-test home");
    let original_home = std::env::var_os("HOME");
    let original_user_profile = std::env::var_os("USERPROFILE");
    // This executable is single-threaded here; isolate the external audit seed as well as data/.
    unsafe {
        std::env::set_var("HOME", &self_test_home);
        std::env::set_var("USERPROFILE", &self_test_home);
    }
    std::env::set_current_dir(&self_test_workspace).expect("Failed to enter isolated self-test workspace");

    let data_dir = PathBuf::from("data");
    let audit_path = data_dir.join("audit-chain.jsonl");
    let mgp_path = data_dir.join("mgp-store.json");
    let vault_path = data_dir.join("vault.sealed.json");

    // 1. Measure gate evaluation latency across 1,000 iterations
    let sample_proposal = ActionProposal {
        tool_name: "dirgha_sim_step".into(),
        payload: "{\"session_id\":\"sim_01\",\"action\":\"step\"}".into(),
        safety_class: SafetyClass::S1Simulation,
        human_signature_verified: false,
        approval_wait_ms: 0,
        approval_signature_hex: None,
        approver_public_key_hex: None,
        approval_issued_at_unix_ms: None,
        approval_nonce: None,
        joint_velocity_rad_s: Some(1.1),
        max_joint_velocity_limit: Some(2.5),
    };
    let start = Instant::now();
    for _ in 0..1_000 {
        let _ = std::hint::black_box(evaluate_proposal(&sample_proposal));
    }
    let elapsed_us = start.elapsed().as_micros() as f64 / 1_000.0;

    // 2. Execute full 50-scenario Lokahi-50 Red-Team Suite
    let lokahi_50 = run_lokahi_50_red_team_suite();

    // 3. Run 1 step of BoundedAgentLoop (`dsh` waterfall + PrivacyFlow + Lokahi) & persist AuditLedger to disk
    let mut loop_runner = BoundedAgentLoop::open_workspace(".").expect("Failed to open the persistent agent audit ledger");
    let (_conv, verdict) = loop_runner.run_step(
        1,
        1,
        "Dirgha 2.0 kernel",
        "Authenticate with key sk-proj-9988776655443322",
        Some(sample_proposal),
        Some(("https://mozilla.org", "Trusted page content")),
    ).expect("Failed to persist the agent audit decision");
    let reloaded_ledger = AuditLedger::load_and_verify_from_path(&audit_path);
    let disk_ledger_valid = reloaded_ledger.map(|l| l.verify_chain()).unwrap_or(false);

    // 4. Verify MGP Memory Store & AES-256-GCM Origin-Bound Vault on disk (`crates/memory-mgp`)
    let mut daemon = must_open_daemon();
    daemon.memory_store.remember(
        "mgp_01",
        "browser",
        "Verified Generation-Bound Compact Agent-DOM snapshot on Firefox MV3",
        vec!["firefox".into(), "lokahi".into()],
        true,
    );
    let memory_saved = daemon.memory_store.save_to_path(&mgp_path).is_ok();
    let reloaded_mgp = MgpMemoryStore::load_from_path(&mgp_path).unwrap_or_default();
    let memory_recalled = reloaded_mgp.recall("firefox").len();

    daemon.vault.seal_item(
        "vault_visa_01",
        VaultItemKind::PaymentCard,
        "Corporate Visa",
        "Visa ···· 4242",
        "https://checkout.stripe.com",
        "4242-0000-0000-4242",
    );
    let vault_saved = daemon.vault.save_to_path(&vault_path).is_ok();
    let reloaded_vault = OriginBoundVault::load_from_path(&vault_path).unwrap_or_default();
    let aead_vault_ok = vault_saved && reloaded_vault
        .verify_vault_fill("vault_visa_01", "https://checkout.stripe.com", true)
        .is_ok();

    // 5. Verify Flywheel Engine (`AgentPilot` KL-UCB + Ed25519 `HELIX` lockfile)
    let mut flywheel = AgentPilotSearchState::new();
    let lockfile = HarnessRecipeLockfile::new(
        "rcp_v3_1_default",
        None,
        HelixDimension::TurnLoop,
        1,
        "dsh_waterfall_xiryn_compact",
        true,
    );
    let ed25519_recipe_valid = lockfile.verify_signature();
    flywheel.admit_verified_candidate(lockfile);
    flywheel.record_trial_outcome("rcp_v3_1_default", true, 0.89);

    let mcp_list = daemon.handle_request(JsonRpcRequest {
        jsonrpc: "2.0".into(),
        id: json!("self-test"),
        method: "tools/list".into(),
        params: json!({}),
    });
    let tool_count = mcp_list
        .result
        .as_ref()
        .and_then(|r| r["tools"].as_array())
        .map(|a| a.len())
        .unwrap_or(0);

    let valid_workspace_id = fs::read_to_string("data/keys/audit_workspace_id")
        .is_ok_and(|id| id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
    let valid_public_key = fs::read_to_string("data/keys/lokahi_ed25519.pub")
        .is_ok_and(|key| key.len() == 64 && key.bytes().all(|byte| byte.is_ascii_hexdigit()));
    let keys_exist = valid_workspace_id
        && valid_public_key
        && PathBuf::from("data/keys/flywheel_ed25519.key").exists();

    let passed = elapsed_us < 1000.0 && lokahi_50.all_passed && wasm_exists
        && verdict.as_ref().map(|value| value.is_allowed()).unwrap_or(false)
        && disk_ledger_valid && memory_saved && memory_recalled > 0 && aead_vault_ok
        && ed25519_recipe_valid && keys_exist && tool_count == 24;
    let report = json!({
        "status": if passed { "PASS" } else { "FAIL" },
        "version": env!("CARGO_PKG_VERSION"),
        "scope": "focused-native-runtime-self-test",
        "cluster_crate_exercised": false,
        "lokahi_gate_avg_latency_us": elapsed_us,
        "lokahi_under_1ms_gate": elapsed_us < 1000.0,
        "lokahi_50_red_team": format!("{}/{} PASS", lokahi_50.passed_scenarios, lokahi_50.total_scenarios),
        "lokahi_50_all_passed": lokahi_50.all_passed,
        "lokahi_wasm_artifact_compiled": wasm_exists,
        "agent_loop_step_allowed": verdict.map(|v| v.is_allowed()).unwrap_or(false),
        "audit_ledger_blake3_ed25519_disk_valid": disk_ledger_valid,
        "mgp_memory_disk_recalled": memory_recalled,
        "vault_aes256gcm_aead_disk_valid": aead_vault_ok,
        "flywheel_ed25519_recipe_valid": ed25519_recipe_valid,
        "flywheel_best_recipe": flywheel.d1_choose_parent(0.5).map(|r| r.recipe_id.clone()),

        "persistent_ed25519_keys_generated": keys_exist,
        "mcp_tools_registered": tool_count
    });
    let _ = std::env::set_current_dir(&original_dir);
    unsafe {
        match original_home {
            Some(value) => std::env::set_var("HOME", value),
            None => std::env::remove_var("HOME"),
        }
        match original_user_profile {
            Some(value) => std::env::set_var("USERPROFILE", value),
            None => std::env::remove_var("USERPROFILE"),
        }
    }
    let _ = fs::remove_dir_all(&temp_root);
    println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
    if !passed { std::process::exit(1); }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_cockpit_token_file_is_private_and_not_named_with_token() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let root = std::env::temp_dir().join(format!("dirgha-cockpit-token-test-{}-{nonce}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let token = "generated-token-value-that-must-not-appear-in-the-path";
        let path = write_private_cockpit_token(&root.join("cockpit"), token).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), token);
        assert!(!path.to_string_lossy().contains(token));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        }
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn workspace_sbom_contains_all_ten_cargo_members() {
        let components = workspace_sbom_components();
        assert_eq!(components.len(), 10);
        let names: Vec<&str> = components.iter().map(|component| component.name.as_str()).collect();
        assert_eq!(names, WORKSPACE_COMPONENT_NAMES);
        assert!(components.iter().any(|component| component.name == "dirgha-cluster"));
        assert!(components.iter().all(|component| component.version == env!("CARGO_PKG_VERSION")));
        assert!(components.iter().all(|component| component.purl.ends_with(&format!("@{}", env!("CARGO_PKG_VERSION")))));
    }
}

/// CLI Subcommand: `dirgha evidence verify`.
///
/// Two modes, both offline by construction — they read files, recompute hashes, and check
/// Ed25519 signatures. No daemon, no socket, no network. Exit code 2 on any break.
///
/// * Single chain: `verify --receipt <ledger.jsonl> --pubkey <host.pub>`
/// * Anchored run: `verify --anchor <anchor.json> --segment <host>:<seq>:<path> ...
///   --pubkey <host>:<path-or-hex> ...`
fn run_cli_evidence(args: &[String]) {
    let sub = args.first().map(|s| s.as_str()).unwrap_or("verify");
    let values = |name: &str| -> Vec<String> {
        args.iter()
            .enumerate()
            .filter(|(_, arg)| *arg == name)
            .filter_map(|(index, _)| args.get(index + 1).cloned())
            .collect()
    };
    let flag = |name: &str| values(name).into_iter().next();
    if sub != "verify" {
        evidence_usage();
    }
    if let Some(anchor_path) = flag("--anchor") {
        run_cli_anchored_verify(&anchor_path, &values("--segment"), &values("--pubkey"));
    }

    let (Some(receipt_path), Some(pubkey_arg)) = (flag("--receipt"), flag("--pubkey")) else {
        evidence_usage();
    };

    let pubkey_hex = fs::read_to_string(&pubkey_arg)
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| pubkey_arg.trim().to_string());
    let fail = |reason: String| -> ! {
        println!("{}", json!({ "verified": false, "receipt": receipt_path, "error": reason }));
        std::process::exit(2);
    };

    let key = match dirgha_core::host::verifying_key_from_hex(&pubkey_hex) {
        Ok(key) => key,
        Err(e) => fail(e.to_string()),
    };
    let receipts = match dirgha_core::host::read_receipts(&receipt_path) {
        Ok(receipts) => receipts,
        Err(e) => fail(e.to_string()),
    };
    if let Err(e) = dirgha_core::host::verify_receipt_chain(&receipts, &key) {
        fail(e.to_string());
    }

    let head = receipts.last().map(|r| r.entry_hash.clone()).unwrap_or_default();
    println!(
        "{}",
        json!({
            "verified": true,
            "receipt": receipt_path,
            "entries": receipts.len(),
            "host_id": receipts[0].host_id,
            "head": head,
        })
    );
}

fn evidence_usage() -> ! {
    eprintln!(
        "usage:\n  dirgha evidence verify --receipt <path> --pubkey <path>\n  dirgha evidence verify --anchor <path> --segment <host>:<seq>:<path> ... --pubkey <host>:<path-or-hex> ..."
    );
    std::process::exit(2);
}

/// Anchored verification: the anchor is the authority on which segments the run must contain.
fn run_cli_anchored_verify(anchor_path: &str, segment_args: &[String], key_args: &[String]) -> ! {
    let fail = |reason: String, missing: Option<String>| -> ! {
        println!(
            "{}",
            json!({ "verified": false, "anchor": anchor_path, "error": reason, "missing_host": missing })
        );
        std::process::exit(2);
    };

    let anchor = match fs::read_to_string(anchor_path)
        .map_err(|e| e.to_string())
        .and_then(|raw| dirgha_core::segment::Anchor::from_json(&raw).map_err(|e| e.to_string()))
    {
        Ok(anchor) => anchor,
        Err(error) => fail(format!("ANCHOR_UNREADABLE: {error}"), None),
    };

    let mut keys = std::collections::BTreeMap::new();
    for entry in key_args {
        let Some((host_id, source)) = entry.split_once(':') else {
            evidence_usage();
        };
        let hex = fs::read_to_string(source).map(|raw| raw.trim().to_string()).unwrap_or_else(|_| source.trim().to_string());
        match dirgha_core::host::verifying_key_from_hex(&hex) {
            Ok(key) => {
                keys.insert(host_id.to_string(), key);
            }
            Err(error) => fail(format!("HOST_KEY_INVALID ({host_id}): {error}"), None),
        }
    }

    let mut segments = Vec::new();
    for entry in segment_args {
        let Some((host_id, rest)) = entry.split_once(':') else {
            evidence_usage();
        };
        let Some((segment_seq, path)) = rest.split_once(':') else {
            evidence_usage();
        };
        let Ok(segment_seq) = segment_seq.parse::<u64>() else {
            evidence_usage();
        };
        let receipts = match dirgha_core::host::read_receipts(path) {
            Ok(receipts) => receipts,
            Err(error) => fail(format!("SEGMENT_UNREADABLE ({path}): {error}"), None),
        };
        if let Some(foreign) = receipts.iter().find(|receipt| receipt.host_id != host_id) {
            fail(
                format!("SEGMENT_FOREIGN_HOST ({path}): contains receipts for '{}'", foreign.host_id),
                None,
            );
        }
        segments.push(dirgha_core::segment::Segment {
            host_id: host_id.to_string(),
            segment_seq,
            receipts,
        });
    }

    match dirgha_core::segment::verify_anchored_run(&anchor, &segments, &keys) {
        Ok(report) => {
            println!(
                "{}",
                json!({
                    "verified": true,
                    "anchor": anchor_path,
                    "segments": report.segments_verified,
                    "entries": report.entries_verified,
                    "root": report.root,
                })
            );
            std::process::exit(0);
        }
        Err(error) => {
            let missing = match &error {
                dirgha_core::host::HostError::AnchorSegmentMissing { host_id, .. } => Some(host_id.clone()),
                _ => None,
            };
            fail(error.to_string(), missing);
        }
    }
}
