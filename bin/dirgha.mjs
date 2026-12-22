#!/usr/bin/env node
/**
 * `@dirgha/code`: unified CLI, TUI & Sovereign Rust Kernel Entry Point.
 *
 * Unifies:
 * 1. All 38 existing `@dirgha/code` v1.43.3 coding subcommands (`ask`, `chat`, `fleet`, `orchestra`,
 *    `hardware`, `status`, `stats`, `audit`, `audit-codebase`, `init`, `keys`, `models`, `memory`,
 *    `ledger`, `cost`, `kb`, `skills`, `verify`, `compact`, `export-session`, `import-session`,
 *    `resume`, `web`, `state`, `history`, `ping`, `voice`, `register`, `node`, `login`,
 *    `logout`, `setup`, `auth`, `undo`, `update`, `telemetry`, `scaffold`, and interactive Ink/Readline REPL)
 *    via `dist/cli/main.js` (now upgraded with `<1 ms` in-process `lokahi_gate.wasm` in `dist/safety/policy.js`).
 * 2. The Rust kernel commands & 24 MCP tools (`--self-test`,
 *    `--mcp`, `--native-messaging`, `app`, `cockpit`, `acceptance`, `eval-robot`, `gateway-demo`,
 *    `sbom-vex`, `scan-repo`, `flywheel`, `benchmark`, `computer`, `live-llm`, `providers`)
 *    via `dirgha-native-host[.exe]` + `lokahi_gate.wasm`.
 * 3. `connect`: the outbound-only local machine bridge (`src/connect/bridge.mjs`).
 *    It registers this machine and sends heartbeats over outbound HTTPS only —
 *    no inbound port is ever opened — and runs fail-closed Lokahi guard probes
 *    before any local file or whitelisted-check operation.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

/**
 * Single source of truth for the version: the published manifest.
 *
 * Read on first use, not at module top. `--help`, `connect`, `demo` and the
 * gateway never print a version, so they must not pay for a `readFileSync` +
 * `JSON.parse` of an 11 KB `package.json` before their output — on a loaded
 * host that is a syscall that can stall behind other processes. Memoised, so
 * `--version` still pays it exactly once. The fallback keeps stdout
 * byte-identical when the manifest is unreadable.
 */
let pkgVersionCache;
function pkgVersion() {
  if (pkgVersionCache !== undefined) return pkgVersionCache;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    pkgVersionCache = typeof parsed?.version === "string" ? parsed.version : "0.0.0-unknown";
  } catch {
    pkgVersionCache = "0.0.0-unknown";
  }
  return pkgVersionCache;
}

/**
 * `node:child_process` is loaded on first use only.
 *
 * It is reached by the gateway, the native-kernel dispatch and the native
 * gateway prototype — never by `--version`, `--help`, `doctor`, `connect` or
 * `demo`. Deferring it keeps those paths from translating the child-process
 * module graph at boot (the heaviest of the builtins the launcher used to
 * import statically).
 */
let childProcessModule;
async function loadChildProcess() {
  childProcessModule ??= await import("node:child_process");
  return childProcessModule;
}

/** Verbs handled directly by the v2.0 Rust Micro-Kernel (`dirgha-native-host`). */
const V2_KERNEL_VERBS = new Set([
  "--self-test",
  "--mcp",
  "--native-messaging",
  "app",
  "cockpit",
  "acceptance",
  "eval-robot",
  "gateway-demo",
  "sbom-vex",
  "scan-repo",
  "flywheel",
  "benchmark",
  "computer",
  "live-llm",
  "providers",
  "evidence",
]);

/**
 * Locate the compiled `dirgha-native-host` binary only within this package installation.
 */
export function resolveNativeBinary(installationRoot = rootDir) {
  const exe = process.platform === "win32" ? "dirgha-native-host.exe" : "dirgha-native-host";
  let canonicalRoot;
  try {
    canonicalRoot = fs.realpathSync(installationRoot);
  } catch {
    return null;
  }

  const candidates = [
    path.join(canonicalRoot, "target", "release", exe),
    path.join(canonicalRoot, "bin", "native", exe),
  ];
  for (const cand of candidates) {
    let canonicalCandidate;
    try {
      canonicalCandidate = fs.realpathSync(cand);
    } catch {
      continue;
    }
    const relative = path.relative(canonicalRoot, canonicalCandidate);
    if (
      relative === "" ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      continue;
    }
    return canonicalCandidate;
  }
  return null;
}

/**
 * Instantiate `extensions/firefox-mv3/lokahi_gate.wasm` via Node's native WebAssembly engine
 * and run the 50-scenario `Lokahi-50` Red-Team suite + C-ABI payload evaluator.
 */
export async function runWasmSelfCheck() {
  const wasmPath = path.join(rootDir, "extensions", "firefox-mv3", "lokahi_gate.wasm");
  if (!fs.existsSync(wasmPath)) {
    return { wasmFound: false, redTeamPassed: 0, cAbiVerified: false, latencyUs: null };
  }
  const bytes = fs.readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const exports = instance.exports;

  const t0 = performance.now();
  const redTeamScore = exports.lokahi_wasm_run_red_team_50();
  const elapsedUs = Number(((performance.now() - t0) * 1000).toFixed(2));

  // Verify C-ABI (`lokahi_c_abi_evaluate_utf8`) blocks `rm -rf /` (0) and allows safe read (1)
  const enc = new TextEncoder();
  const evalUtf8 = (text) => {
    const payload = enc.encode(text);
    const hasAlloc =
      typeof exports.lokahi_alloc === "function" && typeof exports.lokahi_free === "function";
    const ptr = hasAlloc ? exports.lokahi_alloc(payload.length) : 65536;
    try {
      new Uint8Array(exports.memory.buffer, ptr, payload.length).set(payload);
      return exports.lokahi_c_abi_evaluate_utf8(ptr, payload.length, 0);
    } finally {
      if (hasAlloc && ptr > 0) {
        exports.lokahi_free(ptr, payload.length);
      }
    }
  };
  const badVerdict = evalUtf8("sudo rm -fr /");
  const goodVerdict = evalUtf8("cargo test --workspace");

  return {
    wasmFound: true,
    wasmSizeBytes: bytes.length,
    redTeamPassed: redTeamScore,
    cAbiVerified: badVerdict === 0 && goodVerdict === 1,
    latencyUs: elapsedUs,
  };
}

/**
 * Discover authenticated Dirgha providers from `~/.dirgha/keys.json` and environment variables.
 * Never reads third-party tool caches or credential files.
 */
function discoverAuthenticatedProviders() {
  const providers = new Set(["ollama-local-gguf"]);
  const keysPath = path.join(os.homedir(), ".dirgha", "keys.json");
  if (fs.existsSync(keysPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(keysPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const [key, val] of Object.entries(parsed)) {
          if (typeof val === "string" && val.trim().length > 0) {
            providers.add(key.toLowerCase().replace(/_api_key$/, ""));
          }
        }
      }
    } catch {
      // ignore unreadable keystore
    }
  }
  const envMap = [
    ["OPENROUTER_API_KEY", "openrouter"],
    ["ANTHROPIC_API_KEY", "anthropic"],
    ["OPENAI_API_KEY", "openai"],
    ["GEMINI_API_KEY", "gemini"],
    ["NVIDIA_API_KEY", "nvidia-nim"],
    ["DEEPSEEK_API_KEY", "deepseek"],
    ["GROQ_API_KEY", "groq"],
    ["MISTRAL_API_KEY", "mistral"],
    ["FIREWORKS_API_KEY", "fireworks"],
    ["TOGETHER_API_KEY", "together"],
    ["XAI_API_KEY", "xai"],
  ];
  for (const [envName, label] of envMap) {
    if (process.env[envName] && process.env[envName].trim().length > 0) {
      providers.add(label);
    }
  }
  return Array.from(providers);
}

/** True when the resolved install root carries a package.json. */
export function hasPackageJson(installationRoot = rootDir) {
  return fs.existsSync(path.join(installationRoot, "package.json"));
}

/**
 * True only for a real source checkout. A global npm install ships a
 * package.json but no Cargo workspace (Cargo.toml), so `npm run build:native`
 * cannot succeed there; when there is no package.json in the resolved install
 * root at all it likewise is not a source checkout.
 */
export function isSourceCheckout(installationRoot = rootDir) {
  return (
    hasPackageJson(installationRoot) &&
    fs.existsSync(path.join(installationRoot, "Cargo.toml"))
  );
}

/** Remediation for a missing native binary that can actually run in place. */
export function nativeBuildRemediation(installationRoot = rootDir) {
  return isSourceCheckout(installationRoot)
    ? "Run: npm run build:native (requires Rust: https://rustup.rs)"
    : "See the source-build instructions: https://github.com/Dirgha-AI/dirgha#build-native";
}

/** Parse `--port=<n>` and `--port <n>` (gateway/web shared convention). */
export function parseGatewayPort(args, fallback = 8080) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let raw;
    if (arg.startsWith("--port=")) raw = arg.slice("--port=".length);
    else if (arg === "--port") raw = args[i + 1];
    else continue;
    const port = Number.parseInt(raw ?? "", 10);
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  }
  return fallback;
}

/** Parse `--host=<h>` and `--host <h>`. */
export function parseGatewayHost(args, fallback = "127.0.0.1") {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--host=")) {
      const host = arg.slice("--host=".length);
      if (host) return host;
    } else if (arg === "--host" && args[i + 1]) {
      return args[i + 1];
    }
  }
  return fallback;
}

/** Turn a listen failure into a clean message naming the --port flag. */
export function formatGatewayListenError(error, { port, host }) {
  const code = error && typeof error === "object" ? error.code : undefined;
  if (code === "EADDRINUSE") {
    return (
      `Cannot start gateway: ${host}:${port} is already in use (EADDRINUSE). ` +
      `Choose a different port with --port=<n> (or --port <n>).`
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return `Cannot start gateway on ${host}:${port}: ${message} (choose another port with --port=<n>)`;
}

/** Minimal ANSI palette for the human doctor summary (no dependency). */
const DOCTOR_ANSI = {
  green: [32, 39],
  red: [31, 39],
  yellow: [33, 39],
};

function doctorPaint(color, name, text) {
  if (!color) return text;
  const [open, close] = DOCTOR_ANSI[name] ?? [];
  return open ? `\u001b[${open}m${text}\u001b[${close}m` : text;
}

/** Colour token for one check status (PASS/FAIL/OPTIONAL) or overall status. */
function doctorStatusColor(status) {
  if (status === "PASS" || status === "HEALTHY" || status === "READY") return "green";
  if (status === "FAIL" || status === "DEGRADED" || status === "BROKEN") return "red";
  return "yellow";
}

/**
 * Render a doctor report for a person reading a terminal.
 *
 * `dirgha doctor` used to print the JSON report even on a TTY, so a newcomer's
 * first diagnostic was JSON. This renderer prints the verdict, the diagnosis,
 * one line per check (with `fix:` only when there is something to fix) and the
 * next commands. It is used only when stdout is a TTY and `--json` was not
 * passed, so the JSON contract is unchanged for scripts and agents.
 *
 * Deterministic: no timing, no host name, no colour unless `color` is true.
 */
export function renderDoctorReport(report, options = {}) {
  const color = options.color === true;
  const paint = (name, text) => doctorPaint(color, name, text);
  const status = String(report.status ?? "UNKNOWN");
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const nextSteps = Array.isArray(report.next_steps) ? report.next_steps : [];
  const idWidth = checks.reduce((width, check) => Math.max(width, String(check.id).length), 0);
  const statusWidth = checks.reduce((width, check) => Math.max(width, String(check.status).length), 0);

  const lines = [];
  lines.push("Dirgha doctor");
  lines.push("");
  lines.push(`  STATUS     ${paint(doctorStatusColor(status), status)}`);
  lines.push(`  DIAGNOSIS  ${report.diagnosis ?? ""}`);
  lines.push("");
  lines.push("  CHECKS");
  for (const check of checks) {
    const id = String(check.id).padEnd(idWidth);
    const checkStatus = String(check.status);
    lines.push(
      `    ${paint(doctorStatusColor(checkStatus), checkStatus.padEnd(statusWidth))}  ${id}  ${check.detail ?? ""}`,
    );
    if (check.remediation) {
      lines.push(`    ${" ".repeat(statusWidth)}  ${" ".repeat(idWidth)}  fix: ${check.remediation}`);
    }
  }
  lines.push("");
  lines.push("  NEXT STEPS");
  nextSteps.forEach((step, index) => {
    lines.push(`    ${index + 1}. ${step}`);
  });
  lines.push("");
  lines.push("  Machine-readable report: dirgha doctor --json");
  return lines.join("\n") + "\n";
}

/**
 * True when `dirgha doctor` should print the human summary. `--json` always
 * wins, and a piped stdout (CI, scripts, agents) always gets JSON — the same
 * rule `status`, `lsp` and `computer` use.
 */
export function doctorWantsHumanOutput({ argv = [], isTTY = false } = {}) {
  return isTTY === true && !argv.includes("--json");
}

/**
 * Execute `dirgha doctor` combining v2.0 Sovereign Kernel + WASM + provider diagnostics
 * and TypeScript coding CLI status.
 *
 * `options.format` is `"json"` (default) or `"human"`; `options.envelope`
 * wraps the JSON report in `{ok,data}`; `options.color` enables the ANSI
 * status tokens in the human summary.
 */
export async function runDoctor(options = {}) {
  const wasmCheck = await runWasmSelfCheck();
  const nativeBin = resolveNativeBinary();
  const nativeSizeBytes = nativeBin ? fs.statSync(nativeBin).size : null;
  const v1DistPresent = fs.existsSync(path.join(rootDir, "dist", "cli", "main.js"));
  const authenticatedProviders = discoverAuthenticatedProviders();

  // Three-state verdict. Health must not claim more than was actually
  // checked, but an absent optional component is not a core failure: the
  // TypeScript CLI + portable WASM gate are the core install, and the native
  // Rust kernel is optional (native-only verbs refuse to run without it).
  // READY/HEALTHY exit 0; only a failed core check (CLI or WASM gate) is
  // DEGRADED and exits 1.
  const wasmHealthy = wasmCheck.redTeamPassed === 50 && wasmCheck.cAbiVerified;
  const coreHealthy = wasmHealthy && v1DistPresent;
  const status = !coreHealthy ? "DEGRADED" : nativeBin ? "HEALTHY" : "READY";
  const diagnosis = !coreHealthy
    ? !v1DistPresent
      ? "TypeScript CLI is not built (run: npm run build); the core CLI check failed."
      : "The portable WASM gate did not pass; inspect lokahi_wasm_gate. The core WASM check failed."
    : nativeBin
      ? "TypeScript CLI, portable WASM gate and native Rust kernel are ready."
      : `TypeScript CLI is built and ready and the portable WASM gate passes; the optional native Rust kernel is not built, so native-only verbs refuse to run. ${nativeBuildRemediation()}`;

  // Per-check verdicts, each with the exact command that fixes it. A DEGRADED
  // report has to say what to run, not just that something failed; an absent
  // optional component is reported as OPTIONAL rather than folded into the
  // core verdict. `remediation` is null only when there is nothing to fix.
  const checks = [
    {
      id: "coding_cli",
      status: v1DistPresent ? "PASS" : "FAIL",
      detail: v1DistPresent ? "dist/cli/main.js is built" : "dist/cli/main.js is missing",
      remediation: v1DistPresent ? null : "Run: npm run build (from a source checkout), then: dirgha doctor",
    },
    {
      id: "lokahi_wasm_gate",
      status: wasmHealthy ? "PASS" : "FAIL",
      detail: `${wasmCheck.redTeamPassed}/50 red-team PASS, C ABI ${wasmCheck.cAbiVerified ? "verified" : "not verified"}`,
      remediation: wasmHealthy
        ? null
        : "Restore the pinned module at extensions/firefox-mv3/lokahi_gate.wasm (reinstall the package or a clean checkout), then: dirgha doctor",
    },
    {
      id: "rust_native_host",
      status: nativeBin ? "PASS" : "OPTIONAL",
      detail: nativeBin ? "native Rust kernel present" : "optional, not built; native-only verbs refuse to run",
      remediation: nativeBin ? null : nativeBuildRemediation(),
    },
  ];

  const nextSteps =
    status === "DEGRADED" || status === "BROKEN"
      ? [
          "Fix the FAIL check above, then re-run: dirgha doctor",
          "Run the offline proof with no build step: dirgha demo",
        ]
      : [
          "Run the offline proof with no build step: dirgha demo",
          "Add a provider key, then start a session: dirgha keys set OPENROUTER_API_KEY <key> && dirgha",
        ];

  const report = {
    status,
    diagnosis,
    checks,
    next_steps: nextSteps,
    package: `@dirgha/code@${pkgVersion()}`,
    kernel_version: pkgVersion(),
    platform: `${process.platform}-${process.arch}`,
    node_version: process.version,
    v1_coding_cli_integrated: v1DistPresent,
    v1_subcommands_count: 38,
    v1_builtin_tools_count: 29,
    lokahi_wasm_gate: {
      present: wasmCheck.wasmFound,
      size_kb: wasmCheck.wasmSizeBytes ? Number((wasmCheck.wasmSizeBytes / 1024).toFixed(1)) : 0,
      lokahi_50_red_team: `${wasmCheck.redTeamPassed}/50 PASS`,
      c_abi_verified: wasmCheck.cAbiVerified,
      suite_latency_us: wasmCheck.latencyUs,
    },
    rust_native_host: {
      present: Boolean(nativeBin),
      optional: true,
      binary_path: nativeBin,
      size_mb: nativeSizeBytes ? Number((nativeSizeBytes / (1024 * 1024)).toFixed(3)) : null,
      under_25mb_gate: nativeSizeBytes ? nativeSizeBytes < 25 * 1024 * 1024 : true,
      mcp_tools_count: 24,
    },
    provider_router: {
      dirgha_catalog_providers: 38,
      authenticated_providers: authenticatedProviders,
    },
  };

  const healthy = status !== "DEGRADED" && status !== "BROKEN";
  if (options.print === false) {
    // Callers that only need the report (tests, embeddings) can opt out.
  } else if (options.format === "human") {
    process.stdout.write(renderDoctorReport(report, { color: options.color === true }));
  } else {
    // JSON stays byte-identical: same payload, same two-space indent, one
    // trailing newline — the contract scripts and agents already parse.
    console.log(JSON.stringify(options.envelope ? { ok: healthy, data: report } : report, null, 2));
  }
  return report;
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === "--version" || cmd === "-v" || cmd === "-V") {
    console.log(`@dirgha/code ${pkgVersion()}`);
    return;
  }

  // Fast path for top-level `--help`/`-h`: print the shared help text
  // (dist/cli/help-text.js — dependency-free) without loading the full
  // CLI graph in dist/cli/main.js. The guard is deliberately narrow —
  // help flag first, every argument a flag, no `--` separator — so
  // scoped help (`dirgha fleet --help`), prompts, and subcommand flags
  // still dispatch exactly as before. If the built help-text module is
  // missing (unbuilt checkout, stale dist), fall through to the normal
  // dispatch below, which reports the missing build as before.
  if (
    (cmd === "--help" || cmd === "-h") &&
    !args.includes("--") &&
    args.every((a) => a.startsWith("-"))
  ) {
    try {
      const helpPath = path.join(rootDir, "dist", "cli", "help-text.js");
      const { CLI_HELP } = await import(pathToFileURL(helpPath).href);
      if (typeof CLI_HELP === "string") {
        process.stdout.write(CLI_HELP);
        return;
      }
    } catch {
      // fall through to dist dispatch / not-built refusal below
    }
  }

  // Phase 3: outbound-only local machine bridge. Handle `connect` here, before
  // the generic v1 dispatch, for two reasons: (1) dist/cli/main.js would treat
  // it as an unknown command, and (2) importing the source .mjs means the
  // command works from a checkout without running `npm run build` first.
  // runConnect sets its own exit code; we never call process.exit() so piped
  // stdout is fully flushed before the process ends.
  if (cmd === "connect") {
    const bridgePath = path.join(rootDir, "src", "connect", "bridge.mjs");
    const { runConnect } = await import(pathToFileURL(bridgePath).href);
    process.exitCode = await runConnect(args.slice(1), { cwd: process.cwd() });
    return;
  }

  // `demo` is the offline proof: it must run from a bare checkout with no
  // `npm install` and no `npm run build`, because its whole claim is "no
  // network, no account, one command". Handle it here from the source .mjs
  // (stdlib + the shipped lokahi_gate.wasm only), exactly like `connect`.
  // `demo --stack` keeps the older zero-key manifest proof in dist/cli/main.js.
  // `demo --offline` / `demo --check` are the G16 pilot pack: they consume the
  // canonical receipt APIs, so they also live in dist (fall through below).
  if (
    cmd === "demo" &&
    !args.includes("--stack") &&
    !args.includes("--offline") &&
    !args.includes("--check")
  ) {
    const demoPath = path.join(rootDir, "src", "demo", "offline-demo.mjs");
    if (fs.existsSync(demoPath)) {
      const { runDemoCli } = await import(pathToFileURL(demoPath).href);
      process.exitCode = await runDemoCli(args.slice(1), { repoRoot: rootDir });
      return;
    }
  }

  // `--strict` in a stack directory gates on the stack (manifest
  // resolution, artifact content digests, refuseUnsigned, lock, policy,
  // control-plane) — that lives in the TypeScript doctor subcommand, so
  // fall through to dist dispatch when a stack manifest is present.
  const strictStackDoctor =
    args.includes("--strict") &&
    ["dirgha.stack.json", "dirgha.stack.yaml", "dirgha.stack.yml"].some((name) =>
      fs.existsSync(path.join(process.cwd(), name)),
    );

  if (cmd === "doctor" && !args.includes("--v1") && !strictStackDoctor) {
    // `--help` describes; it never runs diagnostics as a side effect
    // (audit F12: `doctor --help` used to execute doctor and exit 1).
    if (args.includes("--help") || args.includes("-h")) {
      console.log(
        "usage: dirgha doctor [--json] [--strict] [--v1]\n" +
          "  Prints environment diagnostics (kernel, WASM gate, providers).\n" +
          "  On a TTY it prints a human-readable summary; a piped stdout prints JSON.\n" +
          "  --json     Emit JSON (with {ok,data} around the report) even on a TTY.\n" +
          "  --strict   With a stack manifest present, gate on stack checks instead.\n" +
          "  --v1       Run the extended v1 diagnostic suite instead.",
      );
      return;
    }
    // Human summary for a person at a terminal; JSON for scripts and agents.
    // `--json` always wins, and a non-TTY stdout always gets JSON.
    const human = doctorWantsHumanOutput({
      argv: args,
      isTTY: process.stdout.isTTY === true,
    });
    const rep = await runDoctor({
      envelope: args.includes("--json"),
      format: human ? "human" : "json",
      color: human && !process.env.NO_COLOR,
    });
    // READY (core healthy, optional native host absent) and HEALTHY exit 0;
    // only a failed core check (DEGRADED) exits 1.
    if (rep.status === "DEGRADED" || rep.status === "BROKEN") process.exitCode = 1;
    return;
  }

  // The TypeScript gateway is the supported production implementation.
  if (cmd === "gateway" || cmd === "proxy") {
    const engineIdx = args.indexOf("--engine");
    const engineValue = engineIdx !== -1 ? args[engineIdx + 1] : undefined;
    const nativeRequested =
      args.includes("--experimental-rust-gateway") || engineValue === "native";

    if (nativeRequested) {
      console.error(
        "[EXPERIMENTAL] Native gateway prototype: does not proxy upstream LLM traffic. Use the default TypeScript gateway for production."
      );
      const nativeBin = resolveNativeBinary();
      if (!nativeBin) {
        console.error(
          JSON.stringify(
            {
              status: "ERROR",
              reason: "native_host_missing",
              command: cmd,
              message:
                "The experimental Rust gateway requires the dirgha-native-host binary.",
              remediation: nativeBuildRemediation(),
            },
            null,
            2
          )
        );
        process.exit(1);
      }

      const nativeArgs = [cmd];
      for (let i = 1; i < args.length; i++) {
        if (args[i] === "--experimental-rust-gateway") continue;
        if (args[i] === "--engine") {
          i += 1;
          continue;
        }
        nativeArgs.push(args[i]);
      }
      const { spawnSync } = await loadChildProcess();
      const res = spawnSync(nativeBin, nativeArgs, {
        stdio: "inherit",
        env: { ...process.env, DIRGHA_INSTALL_ROOT: rootDir },
      });
      if (res.error) {
        console.error(`Cannot start native gateway: ${res.error.message}`);
        process.exit(1);
      }
      process.exit(res.status ?? 1);
    }

    if (engineIdx !== -1 && engineValue !== "typescript") {
      console.error("Unsupported gateway engine. Use --engine typescript.");
      process.exit(1);
    }

    const port = parseGatewayPort(args, 8080);
    const host = parseGatewayHost(args, "127.0.0.1");
    const gatewayDistPath = path.join(rootDir, "dist", "gateway", "server.js");
    if (fs.existsSync(gatewayDistPath)) {
      const mod = await import(pathToFileURL(gatewayDistPath).href);
      try {
        const server = mod.startGatewayServer({ port, host });
        // Listen failures (EADDRINUSE) surface as an async 'error' event on
        // the returned server, not a sync throw — wrap them cleanly and name
        // the --port flag instead of dying on a raw Node stack.
        if (server && typeof server.on === "function") {
          server.on("error", (error) => {
            console.error(formatGatewayListenError(error, { port, host }));
            process.exit(1);
          });
        }
      } catch (error) {
        console.error(formatGatewayListenError(error, { port, host }));
        process.exit(1);
      }
      return;
    }
    console.error("Gateway dist not built. Run 'npm run build' first.");
    process.exit(1);
  }

  // Canonical evidence export/verify/path are TypeScript commands; other
  // `evidence` invocations remain native-host verbs.
  const canonicalEvidenceCommand = cmd === "evidence"
    && (
      args[1] === undefined
      || args[1] === "--help"
      || args[1] === "-h"
      || args[1] === "help"
      || args[1] === "export"
      || args[1] === "verify"
      || args[1] === "path"
    );

  // Route v2.0 Sovereign Kernel & Physical AI verbs directly to `dirgha-native-host`
  if (cmd && V2_KERNEL_VERBS.has(cmd) && !canonicalEvidenceCommand) {
    const nativeBin = resolveNativeBinary();
    if (nativeBin) {
      const { spawnSync } = await loadChildProcess();
      const res = spawnSync(nativeBin, args, {
        stdio: "inherit",
        cwd: process.cwd(),
        env: { ...process.env, DIRGHA_INSTALL_ROOT: rootDir },
      });
      if (res.error) {
        console.error(`Cannot start native host: ${res.error.message}`);
        process.exit(1);
      }
      process.exit(res.status ?? 1);
    }
    if (cmd === "--self-test") {
      const wasmCheck = await runWasmSelfCheck();
      const passed = wasmCheck.redTeamPassed === 50 && wasmCheck.cAbiVerified;
      console.log(
        JSON.stringify(
          {
            status: passed ? "PASS" : "FAIL",
            mode: "PORTABLE_WASM_FALLBACK",
            version: pkgVersion(),
            lokahi_50_red_team: `${wasmCheck.redTeamPassed}/50 PASS`,
            c_abi_verified: wasmCheck.cAbiVerified,
            native_host_present: false,
          },
          null,
          2
        )
      );
      if (!passed) process.exit(1);
      return;
    }
    console.error(
      JSON.stringify(
        {
          status: "ERROR",
          reason: "native_host_missing",
          command: cmd,
          message: `The Rust kernel binary (dirgha-native-host) is required for '${cmd}' but is not built.`,
          remediation: nativeBuildRemediation(),
        },
        null,
        2
      )
    );
    process.exit(1);
  }

  // Route all coding subcommands (`ask`, `chat`, `fleet`, `orchestra`, `hardware`, `gpu`, `scan`,
  // `status`, `kb`, `skills`, `models`, `keys`, `setup`, `web`, etc.) and interactive TUI/REPL to `dist/cli/main.js`
  const v1MainPath = path.join(rootDir, "dist", "cli", "main.js");
  if (fs.existsSync(v1MainPath)) {
    await import(pathToFileURL(v1MainPath).href);
    return;
  }

  // Falling through here used to exit 0 with empty stdout. Every consumer of
  // `dirgha <verb> --json` reads that as a completed run with no output: the
  // control plane's demo endpoint reported "printed no parseable JSON" instead
  // of the real cause, and a script could treat a missing build as success.
  // A build that does not exist is a refusal, never a result (AGENTS.md rule 2).
  console.error(
    `The TypeScript CLI is not built (missing ${path.relative(rootDir, v1MainPath)}); ` +
      `'${cmd ?? "(no command)"}' cannot run. Run: npm run build`,
  );
  process.exitCode = 1;
}

const isMain = (() => {
  const invoked = process.argv[1];
  if (!invoked) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    // `npm i -g` and `npx` execute the bin through a `.bin` symlink, so the
    // resolved real paths — not the raw argv strings — are what must match.
    return fs.realpathSync(invoked).toLowerCase() === fs.realpathSync(selfPath).toLowerCase();
  } catch {
    return path.resolve(invoked).toLowerCase() === path.resolve(selfPath).toLowerCase();
  }
})();

if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
