//! `dirgha-run` CLI: keygen, info, run, replay, verify, gate, serve.

use dirgha_run::daemon::{bind_listener, serve_listener, DaemonConfig};
use dirgha_run::engine::{
    ChatMessage, Device, GenerateRequest, InferenceEngine, LoadOptions, ModelSpec, SamplingParams,
};
use dirgha_run::gate::{evaluate_raw, GateDecision};
use dirgha_run::pipeline::{build_engine, run_once, EngineKind, RunConfig};
use dirgha_run::receipt::{
    generate_key_file, key_record, key_record_from_hex, load_key_file, save_key_file,
    verify_inference_receipt,
};
use dirgha_run::replay::{replay_records, ReplayLog};
use dirgha_run::toolcall::{
    safety_class_for, safety_class_from_label, StubExecutor, ToolExecutor, WorkspaceToolExecutor,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;

const HELP: &str = "dirgha-run — Dirgha Run spike (sovereign local inference runtime)

Usage: dirgha-run <command> [options]

Commands:
  keygen  --out <dir> [--key-id <id>] [--json]
      Generate an Ed25519 receipt key pair at <dir>/key.json (mode 0600).
  info    --model <gguf> [--engine auto|llama|scripted] [--device auto|cpu|cuda]
          [--n-gpu-layers N] [--n-ctx N] [--threads N] [--json]
      Load a model and print its digest, quantization, context and backend.
  run     --model <gguf> --key <key.json> --prompt <text> [--system <text>]
          [--grammar <file>] [--grammar-root root] [--max-tokens N] [--temperature F]
          [--top-p F] [--top-k N] [--seed N] [--deterministic] [--device auto|cpu|cuda]
          [--n-gpu-layers N] [--n-ctx N] [--threads N] [--offline] [--workspace <dir>]
          [--state-dir <dir>] [--engine auto|llama|scripted] [--script <text>]...
          [--request-id <id>] [--json] [--fail-on-deny]
      Generate, gate any tool call through Lokahi, sign an inference receipt and
      append a replay record.
  replay  --log <replay.jsonl> --key <key.json> [--model <gguf>] [--verify-only]
          [--engine auto|llama|scripted] [--device auto|cpu|cuda] [--n-gpu-layers N]
          [--n-ctx N] [--threads N] [--workspace <dir>] [--json]
      Verify the replay chain, receipts and gate decisions; unless --verify-only,
      re-run the engine and require identical token ids and determinism hash.
      Without --workspace, allowed tool calls are not re-executed and only the
      gate decision is compared; with --workspace, allowed read/list/write calls
      are re-executed inside that workspace and their results are compared.
  verify  --receipt <receipt.json> (--key <key.json> | --pubkey <hex> [--key-id <id>]) [--json]
      Offline-verify a signed inference receipt.
  gate    --tool <name> --payload <text> [--safety-class S0|S1|S2] [--json] [--fail-on-deny]
      Evaluate one tool call through the Lokahi gate.
  serve   --model <gguf> --key <key.json> [--bind 127.0.0.1:8737] [--offline]
          [--max-requests N] [--state-dir <dir>] [--workspace <dir>]
          [--engine auto|llama|scripted] [--device auto|cpu|cuda] [--n-gpu-layers N]
          [--n-ctx N] [--threads N] [--script <text>]...
      Run the loopback-only daemon (GET /health, POST /v1/generate, POST /v1/verify,
      GET /v1/receipts).

Exit codes: 0 ok, 1 verification failed, 2 usage, 3 engine/runtime failure,
4 policy denied (with --fail-on-deny), 8 determinism mismatch on replay.
";

struct Args {
    flags: HashMap<String, Vec<String>>,
}

const BOOLEAN_FLAGS: &[&str] = &[
    "--json",
    "--offline",
    "--deterministic",
    "--verify-only",
    "--fail-on-deny",
    "--help",
    "-h",
];

impl Args {
    fn parse(items: &[String]) -> Self {
        let mut flags: HashMap<String, Vec<String>> = HashMap::new();
        let mut index = 0;
        while index < items.len() {
            let item = &items[index];
            if BOOLEAN_FLAGS.contains(&item.as_str()) {
                flags.entry(item.clone()).or_default().push("true".to_string());
                index += 1;
            } else if item.starts_with("--") {
                let value = items.get(index + 1).cloned().unwrap_or_default();
                flags.entry(item.clone()).or_default().push(value);
                index += 2;
            } else {
                index += 1;
            }
        }
        Self { flags }
    }

    fn flag(&self, name: &str) -> Option<String> {
        self.flags.get(name).and_then(|values| values.last()).cloned()
    }

    fn flag_all(&self, name: &str) -> Vec<String> {
        self.flags.get(name).cloned().unwrap_or_default()
    }

    fn has(&self, name: &str) -> bool {
        self.flags.contains_key(name)
    }

    fn require(&self, name: &str) -> Result<String, String> {
        self.flag(name).ok_or_else(|| format!("missing required flag {name}"))
    }

    fn parse_u32(&self, name: &str, default: u32) -> Result<u32, String> {
        match self.flag(name) {
            Some(value) => value.parse::<u32>().map_err(|_| format!("{name} must be an integer")),
            None => Ok(default),
        }
    }

    fn parse_i32(&self, name: &str, default: i32) -> Result<i32, String> {
        match self.flag(name) {
            Some(value) => value.parse::<i32>().map_err(|_| format!("{name} must be an integer")),
            None => Ok(default),
        }
    }

    fn parse_u64(&self, name: &str, default: u64) -> Result<u64, String> {
        match self.flag(name) {
            Some(value) => value.parse::<u64>().map_err(|_| format!("{name} must be an integer")),
            None => Ok(default),
        }
    }

    fn parse_f32(&self, name: &str, default: f32) -> Result<f32, String> {
        match self.flag(name) {
            Some(value) => value.parse::<f32>().map_err(|_| format!("{name} must be a number")),
            None => Ok(default),
        }
    }
}

enum CliError {
    Usage(String),
    Runtime(String),
}

impl From<String> for CliError {
    fn from(message: String) -> Self {
        CliError::Usage(message)
    }
}

impl CliError {
    fn message(&self) -> &str {
        match self {
            CliError::Usage(message) | CliError::Runtime(message) => message,
        }
    }

    fn exit_code(&self) -> i32 {
        match self {
            CliError::Usage(_) => 2,
            CliError::Runtime(_) => 3,
        }
    }
}

fn default_state_dir() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".dirgha").join("run").join("state")
}

fn load_options(args: &Args) -> Result<LoadOptions, String> {
    let device = match args.flag("--device") {
        Some(value) => Device::parse(&value).map_err(|error| error.to_string())?,
        None => Device::Auto,
    };
    Ok(LoadOptions {
        device,
        n_gpu_layers: args.parse_i32("--n-gpu-layers", 99)?,
        n_ctx: args.parse_u32("--n-ctx", 2048)?,
        n_threads: args.parse_i32("--threads", 4)?,
        script: args.flag_all("--script"),
    })
}

fn engine_kind(args: &Args) -> Result<EngineKind, String> {
    match args.flag("--engine") {
        Some(value) => EngineKind::parse(&value),
        None => Ok(EngineKind::Auto),
    }
}

fn random_request_id(prefix: &str) -> String {
    let mut bytes = [0u8; 8];
    let _ = dirgha_core::fill_os_random_bytes(&mut bytes);
    format!("{prefix}-{}", hex::encode(bytes))
}

fn cmd_keygen(args: &Args) -> Result<i32, CliError> {
    let out = PathBuf::from(args.flag("--out").unwrap_or_else(|| {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
        format!("{home}/.dirgha/run")
    }));
    let key = generate_key_file(args.flag("--key-id").as_deref()).map_err(|error| CliError::Runtime(error.to_string()))?;
    let path = out.join("key.json");
    save_key_file(&path, &key).map_err(|error| CliError::Runtime(error.to_string()))?;
    let summary = json!({
        "ok": true,
        "key_id": key.key_id,
        "public_key_hex": key.public_key_hex,
        "path": path.display().to_string(),
    });
    if args.has("--json") {
        println!("{}", serde_json::to_string_pretty(&summary).unwrap_or_default());
    } else {
        println!("key_id: {}", key.key_id);
        println!("public_key_hex: {}", key.public_key_hex);
        println!("path: {}", path.display());
    }
    Ok(0)
}

fn cmd_info(args: &Args) -> Result<i32, CliError> {
    let model_path = args.require("--model")?;
    let model = ModelSpec::new(model_path.clone(), model_path);
    let opts = load_options(args)?;
    let kind = engine_kind(args)?;
    let (engine, handle) = build_engine(kind, &model, &opts).map_err(|error| CliError::Runtime(error.to_string()))?;
    let summary = json!({
        "ok": true,
        "model": handle,
        "capabilities": engine.capabilities(),
        "health": engine.health(),
        "chat_template_bytes": handle.chat_template.len(),
    });
    if args.has("--json") {
        println!("{}", serde_json::to_string_pretty(&summary).unwrap_or_default());
    } else {
        println!("model: {} ({})", handle.model_id, handle.desc);
        println!("digest: {}", handle.digest);
        println!("quantization: {}", handle.quantization);
        println!("backend: {} on {}", handle.backend, handle.device);
        println!("n_ctx: {}  n_params: {}", handle.n_ctx, handle.n_params);
        println!("tokenizer_digest: {}", handle.tokenizer_digest);
    }
    Ok(0)
}

fn cmd_run(args: &Args) -> Result<i32, CliError> {
    let model_path = args.require("--model")?;
    let key_path = PathBuf::from(args.require("--key")?);
    let prompt = args.require("--prompt")?;
    let key = load_key_file(&key_path).map_err(|error| error.to_string())?;
    let model = ModelSpec::new(model_path.clone(), model_path);
    let opts = load_options(args)?;
    let kind = engine_kind(args)?;
    let (engine, handle) = build_engine(kind, &model, &opts).map_err(|error| CliError::Runtime(error.to_string()))?;

    let mut sampling = SamplingParams::default();
    sampling.max_tokens = args.parse_u32("--max-tokens", sampling.max_tokens)?;
    sampling.temperature = args.parse_f32("--temperature", sampling.temperature)?;
    sampling.top_p = args.parse_f32("--top-p", sampling.top_p)?;
    sampling.top_k = args.parse_i32("--top-k", sampling.top_k)?;
    sampling.seed = args.parse_u64("--seed", sampling.seed)?;
    if args.has("--deterministic") {
        sampling.deterministic = true;
    }

    let grammar = match args.flag("--grammar") {
        Some(path) => Some(std::fs::read_to_string(&path).map_err(|error| format!("grammar {path}: {error}"))?),
        None => None,
    };
    let grammar_root = args.flag("--grammar-root").or_else(|| grammar.as_ref().map(|_| "root".to_string()));

    let (messages, raw_prompt) = match args.flag("--system") {
        Some(system) => (
            vec![ChatMessage::new("system", system), ChatMessage::new("user", prompt)],
            None,
        ),
        None => (Vec::new(), Some(prompt)),
    };
    let request = GenerateRequest {
        request_id: args.flag("--request-id").unwrap_or_else(|| random_request_id("run")),
        messages,
        prompt: raw_prompt,
        sampling,
        grammar,
        grammar_root,
        stop: Vec::new(),
    };

    let state_dir = args.flag("--state-dir").map(PathBuf::from).unwrap_or_else(default_state_dir);
    let mut cfg = RunConfig::new(key, state_dir);
    cfg.workspace = args.flag("--workspace").map(PathBuf::from);
    cfg.offline = true;
    let outcome = run_once(engine.as_ref(), &handle, &cfg, &request).map_err(|error| CliError::Runtime(error.to_string()))?;

    let summary = json!({
        "ok": true,
        "request_id": request.request_id,
        "text": outcome.result.text,
        "token_ids": outcome.result.token_ids,
        "finish_reason": outcome.result.finish_reason,
        "policy_verdict": outcome.policy_verdict,
        "tool_calls": outcome.tool_calls,
        "receipt_sha256": outcome.receipt_sha256,
        "receipt_path": outcome.receipt_path.display().to_string(),
        "replay_seq": outcome.record.seq,
        "determinism_hash": outcome.result.determinism_hash,
        "model": {"id": handle.model_id, "digest": handle.digest, "quantization": handle.quantization},
        "engine": {"backend": handle.backend, "device": handle.device},
        "timings": {"ttft_ms": outcome.result.ttft_ms, "total_ms": outcome.result.total_ms},
        "usage": {"prompt_tokens": outcome.result.prompt_tokens, "completion_tokens": outcome.result.completion_tokens},
    });
    if args.has("--json") {
        println!("{}", serde_json::to_string_pretty(&summary).unwrap_or_default());
    } else {
        println!("{}", outcome.result.text);
        println!("---");
        println!("policy: {}", outcome.policy_verdict);
        for entry in &outcome.tool_calls {
            println!(
                "tool: {} verdict={} rule={} executed={}",
                entry.call.tool,
                entry.decision.verdict,
                entry.decision.rule_id.clone().or(entry.decision.rule_checked.clone()).unwrap_or_default(),
                entry.decision.executed
            );
        }
        println!("receipt: {} ({})", outcome.receipt_path.display(), outcome.receipt_sha256);
        println!("determinism_hash: {}", outcome.result.determinism_hash);
    }
    if args.has("--fail-on-deny") && outcome.policy_verdict == "deny" {
        return Ok(4);
    }
    Ok(0)
}

fn cmd_replay(args: &Args) -> Result<i32, CliError> {
    let log_path = args.require("--log")?;
    let key_path = PathBuf::from(args.require("--key")?);
    let key = load_key_file(&key_path).map_err(|error| error.to_string())?;
    let record = key_record(&key).map_err(|error| error.to_string())?;
    let records = ReplayLog::new(&log_path).read().map_err(|error| CliError::Runtime(error))?;
    let verify_only = args.has("--verify-only");

    let executor: Box<dyn ToolExecutor> = match args.flag("--workspace") {
        Some(root) => Box::new(WorkspaceToolExecutor::new(root)),
        None => Box::new(StubExecutor),
    };

    let mut engine: Option<Box<dyn InferenceEngine>> = None;
    if !verify_only {
        let model_path = args.require("--model")?;
        let model = ModelSpec::new(model_path.clone(), model_path);
        let mut opts = load_options(args)?;
        let kind = engine_kind(args)?;
        if matches!(kind, EngineKind::Scripted | EngineKind::Auto) && !cfg!(feature = "llama") {
            opts.script = records.iter().map(|record| record.output_text.clone()).collect();
        } else if matches!(kind, EngineKind::Scripted) {
            opts.script = records.iter().map(|record| record.output_text.clone()).collect();
        }
        let (built, _handle) = build_engine(kind, &model, &opts).map_err(|error| CliError::Runtime(error.to_string()))?;
        engine = Some(built);
    }

    let report = replay_records(&records, &[record], engine.as_deref(), executor.as_ref(), verify_only, args.flag("--workspace").is_some());
    if args.has("--json") {
        println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
    } else {
        println!(
            "replay: ok={} records={} receipts_verified={} gate_replayed={} engine_replayed={}",
            report.ok, report.records, report.receipts_verified, report.gate_replayed, report.engine_replayed
        );
        for mismatch in &report.mismatches {
            println!("mismatch: {mismatch}");
        }
    }
    if report.ok {
        return Ok(0);
    }
    let determinism = report.mismatches.iter().any(|mismatch| {
        mismatch.contains("token ids differ") || mismatch.contains("determinism hash differs") || mismatch.contains("output digest differs")
    });
    Ok(if determinism { 8 } else { 1 })
}

fn cmd_verify(args: &Args) -> Result<i32, CliError> {
    let receipt_path = args.require("--receipt")?;
    let text = std::fs::read_to_string(&receipt_path).map_err(|error| format!("receipt {receipt_path}: {error}"))?;
    let receipt: Value = serde_json::from_str(&text).map_err(|error| format!("receipt JSON: {error}"))?;
    let record = if let Some(key_path) = args.flag("--key") {
        let key = load_key_file(&PathBuf::from(key_path)).map_err(|error| error.to_string())?;
        key_record(&key).map_err(|error| error.to_string())?
    } else if let Some(public_key_hex) = args.flag("--pubkey") {
        let key_id = args
            .flag("--key-id")
            .or_else(|| receipt.get("key_id").and_then(Value::as_str).map(str::to_string))
            .ok_or_else(|| "missing --key-id and receipt has no key_id".to_string())?;
        key_record_from_hex(&key_id, &public_key_hex).map_err(|error| error.to_string())?
    } else {
        return Err(CliError::Usage("verify needs --key <key.json> or --pubkey <hex>".to_string()));
    };
    match verify_inference_receipt(&receipt, &[record]) {
        Ok(verified) => {
            let summary = json!({
                "ok": true,
                "receipt_sha256": verified.receipt_sha256,
                "key_id": verified.key_id,
                "kind_known": verified.kind_known,
                "payload": verified.payload,
            });
            if args.has("--json") {
                println!("{}", serde_json::to_string_pretty(&summary).unwrap_or_default());
            } else {
                println!("VERIFIED key_id={} receipt_sha256={}", verified.key_id, verified.receipt_sha256);
                println!("request_id: {}", verified.payload.get("request_id").and_then(Value::as_str).unwrap_or(""));
                println!("output_digest: {}", verified.payload.get("output_digest").and_then(Value::as_str).unwrap_or(""));
                println!("determinism_hash: {}", verified.payload.get("determinism_hash").and_then(Value::as_str).unwrap_or(""));
                println!("policy_verdict: {}", verified.payload.pointer("/policy/verdict").and_then(Value::as_str).unwrap_or(""));
            }
            Ok(0)
        }
        Err(error) => {
            let summary = json!({"ok": false, "reason": error.reason(), "error": error.to_string()});
            if args.has("--json") {
                println!("{}", serde_json::to_string_pretty(&summary).unwrap_or_default());
            } else {
                println!("REJECTED reason={} ({error})", error.reason());
            }
            Ok(1)
        }
    }
}

fn cmd_gate(args: &Args) -> Result<i32, CliError> {
    let tool = args.require("--tool")?;
    let payload = args.flag("--payload").unwrap_or_default();
    let safety_class = match args.flag("--safety-class") {
        Some(label) => safety_class_from_label(&label).ok_or_else(|| format!("unknown safety class '{label}'"))?,
        None => safety_class_for(&tool),
    };
    let decision: GateDecision = evaluate_raw(&tool, &payload, safety_class);
    if args.has("--json") {
        println!("{}", serde_json::to_string_pretty(&decision).unwrap_or_default());
    } else {
        println!(
            "tool={} safety={} verdict={} rule={} digest={}",
            decision.tool,
            decision.safety_class,
            decision.verdict,
            decision.rule_id.clone().or(decision.rule_checked.clone()).unwrap_or_default(),
            decision.action_digest
        );
    }
    if args.has("--fail-on-deny") && !decision.allowed() {
        return Ok(4);
    }
    Ok(0)
}

fn cmd_serve(args: &Args) -> Result<i32, CliError> {
    let model_path = args.require("--model")?;
    let key_path = PathBuf::from(args.require("--key")?);
    let key = load_key_file(&key_path).map_err(|error| error.to_string())?;
    let model = ModelSpec::new(model_path.clone(), model_path);
    let opts = load_options(args)?;
    let kind = engine_kind(args)?;
    let (engine, handle) = build_engine(kind, &model, &opts).map_err(|error| CliError::Runtime(error.to_string()))?;
    let state_dir = args.flag("--state-dir").map(PathBuf::from).unwrap_or_else(default_state_dir);
    let mut cfg = RunConfig::new(key, state_dir);
    cfg.workspace = args.flag("--workspace").map(PathBuf::from);
    cfg.offline = true;
    let daemon = DaemonConfig {
        bind: args.flag("--bind").unwrap_or_else(|| "127.0.0.1:8737".to_string()),
        offline: true,
        max_requests: match args.flag("--max-requests") {
            Some(value) => Some(value.parse::<u64>().map_err(|_| "--max-requests must be an integer".to_string())?),
            None => None,
        },
    };
    let listener = bind_listener(&daemon).map_err(|error| CliError::Runtime(error.to_string()))?;
    let address = listener.local_addr().map(|addr| addr.to_string()).unwrap_or_else(|_| daemon.bind.clone());
    eprintln!(
        "{}",
        json!({"listening": address, "model": handle.model_id, "backend": handle.backend, "device": handle.device, "offline": true})
    );
    serve_listener(listener, engine.as_ref(), &handle, &cfg, &daemon).map_err(|error| CliError::Runtime(error.to_string()))?;
    Ok(0)
}

fn main() {
    let items: Vec<String> = std::env::args().skip(1).collect();
    if items.is_empty() || items[0] == "--help" || items[0] == "-h" || items[0] == "help" {
        print!("{HELP}");
        std::process::exit(if items.is_empty() { 2 } else { 0 });
    }
    let command = items[0].clone();
    let args = Args::parse(&items[1..]);
    if args.has("--help") || args.has("-h") {
        print!("{HELP}");
        std::process::exit(0);
    }
    let result = match command.as_str() {
        "keygen" => cmd_keygen(&args),
        "info" => cmd_info(&args),
        "run" => cmd_run(&args),
        "replay" => cmd_replay(&args),
        "verify" => cmd_verify(&args),
        "gate" => cmd_gate(&args),
        "serve" => cmd_serve(&args),
        other => Err(CliError::Usage(format!("unknown command '{other}' (try --help)"))),
    };
    match result {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("error: {}", error.message());
            std::process::exit(error.exit_code());
        }
    }
}
