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
export function parseGatewayPort(args, fallback = 8080, allowZero = false) {
  let result = fallback;
  const minimum = allowZero ? 0 : 1;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const raw = arg.startsWith("--port=")
      ? arg.slice("--port=".length)
      : arg === "--port"
        ? args[++i]
        : undefined;
    if (raw === undefined && arg !== "--port") continue;
    if (typeof raw !== "string" || !/^\d+$/.test(raw) || Number(raw) < minimum || Number(raw) > 65535) {
      throw new Error(
        `Invalid value for --port${raw ? `: ${JSON.stringify(raw)}` : ""}. ` +
          `Use an integer from ${minimum} to 65535, for example --port 8080.`,
      );
    }
    result = Number(raw);
  }
  return result;
}

/** Parse `--host=<h>` and `--host <h>`. */
export function parseGatewayHost(args, fallback = "127.0.0.1") {
  let result = fallback;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const raw = arg.startsWith("--host=")
      ? arg.slice("--host=".length)
      : arg === "--host"
        ? args[++i]
        : undefined;
    if (raw === undefined && arg !== "--host") continue;
    if (typeof raw !== "string" || !raw.trim() || raw.trim().startsWith("-")) {
      throw new Error("Invalid value for --host. Use a hostname or IP address, for example --host 127.0.0.1.");
    }
    result = raw.trim();
  }
  return result;
}

/** Validate every gateway option before either engine is resolved or started. */
export function readOptions(args) {
  let engineValue = "typescript";
  let experimental = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    // Preserve the native gateway's documented `--token <value>` spelling.
    // It is forwarded, not interpreted or logged by this launcher.
    if (["--port", "--host", "--engine", "--gateway-config", "--token"].includes(arg)) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-")) {
        throw new Error(`Missing value for ${arg}.`);
      }
      if (arg === "--engine") engineValue = value;
      i++;
      continue;
    }
    if (arg.startsWith("--engine=")) {
      engineValue = arg.slice("--engine=".length);
      continue;
    }
    if (arg.startsWith("--gateway-config=")) {
      if (!arg.slice("--gateway-config=".length).trim()) {
        throw new Error("Missing value for --gateway-config.");
      }
      continue;
    }
    if (
      arg.startsWith("--port=") ||
      arg.startsWith("--host=") ||
      ["--json", "--experimental-rust-gateway", "--help", "-h"].includes(arg)
    ) {
      if (arg === "--experimental-rust-gateway") experimental = true;
      continue;
    }
    throw new Error(`Unknown gateway option: ${arg}.`);
  }
  if (!["typescript", "native", "rust"].includes(engineValue)) {
    throw new Error(`Unknown gateway engine: ${JSON.stringify(engineValue)}. Use typescript or native.`);
  }
  return {
    engineValue,
    nativeRequested: experimental || ["native", "rust"].includes(engineValue),
  };
}

export function prepareNativeGatewayArgs(args, { port, host }) {
  const nativeArgs = [args[0]];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--experimental-rust-gateway") continue;
    if (["--engine", "--port", "--host"].includes(arg)) {
      const name = arg === "--engine" ? null : arg;
      if (name) nativeArgs.push(name, String(name === "--port" ? port : host));
      i++;
      continue;
    }
    if (arg.startsWith("--engine=")) continue;
    // Rust only accepts these options in separate-value form. Supplying the
    // already validated last values also preserves mixed-spelling precedence.
    if (arg.startsWith("--port=") || arg.startsWith("--host=")) {
      const name = arg.startsWith("--port=") ? "--port" : "--host";
      nativeArgs.push(name, String(name === "--port" ? port : host));
      continue;
    }
    nativeArgs.push(arg);
  }
  return nativeArgs;
}

export function validateGatewayEngineOptions(args, nativeRequested) {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") throw new Error("Gateway does not support --json; omit it for the startup report.");
    if (arg === "--gateway-config" || arg.startsWith("--gateway-config=")) {
      throw new Error("Gateway does not support --gateway-config. Use DIRGHA_GATEWAY_TOKEN for authentication.");
    }
    if (arg === "--token") {
      if (!nativeRequested) throw new Error("--token requires --engine native; the TypeScript gateway uses DIRGHA_GATEWAY_TOKEN.");
      i++;
    } else if (["--port", "--host", "--engine"].includes(arg)) {
      i++;
    }
  }
}

/** Strip credentials from a gateway error detail before it is printed. */
function redactGatewayDetail(text) {
  return String(text)
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/(x-api-key|authorization)\s*[:=]\s*\S+/gi, "$1: [redacted]")
    .replace(/\b(sk|pk|key|tok)-[A-Za-z0-9_-]{8,}/g, "[redacted]");
}

/**
 * Turn a gateway startup failure into a message with the remediation that
 * actually applies: an occupied port gets --port advice, a remote bind with no
 * credential gets the token env var, and configuration errors keep their own
 * message instead of a misleading port suggestion.
 */
export function formatGatewayListenError(error, { port, host }) {
  const code = error && typeof error === "object" ? error.code : undefined;
  if (code === "EADDRINUSE") {
    return (
      `Cannot start gateway: ${host}:${port} is already in use (EADDRINUSE). ` +
      `Choose a different port with --port=<n> (or --port <n>).`
    );
  }
  if (code === "EACCES") {
    return (
      `Cannot start gateway on ${host}:${port}: permission denied (EACCES). ` +
      `Choose an unprivileged port above 1024 with --port=<n>.`
    );
  }
  const raw = error instanceof Error ? error.message : String(error);
  const message = redactGatewayDetail(raw.replace(/\s+/g, " ").trim());
  if (/DIRGHA_GATEWAY_(TOKEN|KEY)|non-loopback/i.test(message)) {
    return (
      `Cannot start gateway on ${host}:${port}: ${message} ` +
      `Set DIRGHA_GATEWAY_TOKEN (or DIRGHA_GATEWAY_KEY) and retry, or bind to loopback with --host 127.0.0.1.`
    );
  }
  return `Cannot start gateway on ${host}:${port}: ${message}`;
}

/**
 * Turn a readiness health-check failure into the next step an operator needs,
 * using only the response's safe error fields (never the whole body).
 */
export function formatGatewayHealthError(status, body, { port, host }) {
  let detail = "";
  try {
    const parsed = typeof body === "string" ? JSON.parse(body) : body;
    const reason = parsed && typeof parsed === "object" ? parsed.error ?? parsed.message : null;
    if (typeof reason === "string" && reason.trim()) {
      detail = ` (${redactGatewayDetail(reason.trim())})`;
    }
  } catch {
    // Non-JSON health responses carry no message worth echoing.
  }
  const target = `http://${host}:${port}/v1/health`;
  if (status === 401 || status === 403) {
    return (
      `Gateway started on ${host}:${port}, but its health check at ${target} requires authentication (HTTP ${status})${detail}. ` +
      `Set DIRGHA_GATEWAY_TOKEN (or DIRGHA_GATEWAY_KEY) for both the gateway and the client, or bind to loopback with --host 127.0.0.1.`
    );
  }
  if (status >= 500) {
    return (
      `Gateway started on ${host}:${port}, but its health check at ${target} failed (HTTP ${status})${detail}. ` +
      `Check the gateway's provider configuration (dirgha keys set OPENROUTER_API_KEY <key>), then restart.`
    );
  }
  return (
    `Gateway started on ${host}:${port}, but its health check at ${target} failed (HTTP ${status})${detail}. ` +
    `Choose another port with --port=<n> and retry.`
  );
}

/**
 * Guard the object returned by startGatewayServer. Listen failures surface as
 * async 'error' events on the server, so a return value without `.on` has no
 * failure path at all — treat it as a boot failure instead of a silent exit 0.
 */
export function handleGatewayServer(server, { port, host, onError }) {
  if (!server || typeof server.on !== "function") {
    onError(
      `Cannot start gateway on ${host}:${port}: startGatewayServer did not return a listening server. ` +
        `The TypeScript CLI may be stale; run: npm run build`,
    );
    return false;
  }
  server.on("error", (error) => onError(formatGatewayListenError(error, { port, host })));
  return true;
}

/** Probe the gateway's own /v1/health after it listens; null when ready. */
async function probeGatewayHealth(server, { port, host }) {
  const address = typeof server.address === "function" ? server.address() : null;
  const boundPort = address && typeof address === "object" ? address.port : port;
  const rawHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const urlHost = rawHost.includes(":") ? `[${rawHost}]` : rawHost;
  const token = process.env.DIRGHA_GATEWAY_TOKEN || process.env.DIRGHA_GATEWAY_KEY;
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  try {
    const response = await fetch(`http://${urlHost}:${boundPort}/v1/health`, {
      headers,
      signal: AbortSignal.timeout(3000),
    });
    if (response.ok) return null;
    return formatGatewayHealthError(response.status, await response.text(), { port: boundPort, host });
  } catch (error) {
    const message = redactGatewayDetail(error instanceof Error ? error.message : String(error));
    return `Gateway started on ${host}:${boundPort}, but its health check could not be reached: ${message}. Check the gateway logs, then retry with --port=<n>.`;
  }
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

/** Display names for provider ids found in keys.json, keypool.json or env. */
const PROVIDER_DISPLAY = {
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  google: "Google Gemini",
  "nvidia-nim": "NVIDIA NIM",
  nvidia: "NVIDIA NIM",
  deepseek: "DeepSeek",
  groq: "Groq",
  mistral: "Mistral",
  fireworks: "Fireworks AI",
  together: "Together AI",
  xai: "xAI",
  cerebras: "Cerebras",
  deepinfra: "DeepInfra",
  perplexity: "Perplexity",
  cohere: "Cohere",
  kimi: "Kimi (Moonshot)",
  zai: "Z.AI / GLM",
  glm: "Z.AI / GLM",
};

const PROVIDER_ENV_ORDER = [
  ["OPENROUTER_API_KEY", "openrouter"],
  ["ANTHROPIC_API_KEY", "anthropic"],
  ["OPENAI_API_KEY", "openai"],
  ["GEMINI_API_KEY", "gemini"],
  ["GOOGLE_API_KEY", "gemini"],
  ["NVIDIA_API_KEY", "nvidia-nim"],
  ["DEEPSEEK_API_KEY", "deepseek"],
  ["GROQ_API_KEY", "groq"],
  ["MISTRAL_API_KEY", "mistral"],
  ["FIREWORKS_API_KEY", "fireworks"],
  ["TOGETHER_API_KEY", "together"],
  ["XAI_API_KEY", "xai"],
  ["CEREBRAS_API_KEY", "cerebras"],
  ["DEEPINFRA_API_KEY", "deepinfra"],
  ["PERPLEXITY_API_KEY", "perplexity"],
  ["COHERE_API_KEY", "cohere"],
  ["KIMI_API_KEY", "kimi"],
  ["ZAI_API_KEY", "zai"],
  ["GLM_API_KEY", "zai"],
];

export function providerDisplayName(id) {
  const key = String(id).toLowerCase().replace(/_api_key$/, "");
  return PROVIDER_DISPLAY[key] ?? key;
}

/**
 * Providers a person has actually connected: keys.json, keypool.json and
 * provider env vars. Unlike `discoverAuthenticatedProviders()` this does not
 * include the always-present `ollama-local-gguf` placeholder, so the human
 * summary can tell "connected" from "not connected".
 */
export function detectConfiguredProviders() {
  const ids = new Set();
  const keysPath = path.join(os.homedir(), ".dirgha", "keys.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(keysPath, "utf8"));
    if (parsed && typeof parsed === "object") {
      for (const [key, val] of Object.entries(parsed)) {
        if (typeof val === "string" && val.trim().length > 0) {
          ids.add(key.toLowerCase().replace(/_api_key$/, ""));
        }
      }
    }
  } catch {
    // no keystore yet
  }
  const poolPath = path.join(os.homedir(), ".dirgha", "keypool.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(poolPath, "utf8"));
    if (parsed && typeof parsed === "object") {
      for (const [key, val] of Object.entries(parsed)) {
        if (
          Array.isArray(val) &&
          val.some((entry) => entry && typeof entry.value === "string" && entry.value.trim().length > 0)
        ) {
          ids.add(key.toLowerCase().replace(/_api_key$/, ""));
        }
      }
    }
  } catch {
    // no key pool yet
  }
  for (const [envName, id] of PROVIDER_ENV_ORDER) {
    if (process.env[envName] && process.env[envName].trim().length > 0) ids.add(id);
  }
  const names = new Set();
  for (const id of ids) names.add(providerDisplayName(id));
  return Array.from(names).sort((a, b) => a.localeCompare(b));
}

/** Probe local model runners only when no hosted provider is configured. */
async function probeLocalModel() {
  const probes = [
    { name: "Ollama", url: "http://localhost:11434/api/tags" },
    { name: "llama.cpp", url: "http://localhost:8080/v1/models" },
  ];
  for (const probe of probes) {
    try {
      const res = await fetch(probe.url, { signal: AbortSignal.timeout(500) });
      if (res.status === 200) return probe.name;
    } catch {
      // not running
    }
  }
  return null;
}

export function findGitRoot(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Workspace facts for the human summary: git repo, ~/.dirgha, free disk. */
async function checkWorkspace(cwd) {
  const dirghaHome = path.join(os.homedir(), ".dirgha");
  let dirghaHomeWritable = false;
  try {
    await fs.promises.mkdir(dirghaHome, { recursive: true });
    await fs.promises.access(dirghaHome, fs.constants.W_OK);
    dirghaHomeWritable = true;
  } catch {
    dirghaHomeWritable = false;
  }
  let freeMb = null;
  try {
    const stats = await fs.promises.statfs(dirghaHome);
    freeMb = Math.round((stats.bsize * stats.bfree) / (1024 * 1024));
  } catch {
    freeMb = null;
  }
  const resolvedCwd = path.resolve(cwd);
  const gitRoot = findGitRoot(resolvedCwd);
  return {
    cwd: resolvedCwd,
    gitRoot,
    gitRepo: gitRoot !== null,
    dirghaHome,
    dirghaHomeWritable,
    freeMb,
  };
}

async function buildDoctorHumanContext(cwd) {
  const providers = detectConfiguredProviders();
  const localModel = providers.length === 0 ? await probeLocalModel() : null;
  const workspace = await checkWorkspace(cwd);
  return { providers, localModel, workspace, sourceCheckout: isSourceCheckout() };
}

function formatNameList(names) {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function plural(count, one, many) {
  return count === 1 ? one : many;
}

/**
 * Render a doctor report for a person reading a terminal.
 *
 * One plain verdict first, then only what matters — model provider, policy
 * gate, tools, workspace — with the exact one-line fix for anything missing
 * or broken. Internal detail (versions, gate size, tool counts, the optional
 * native host) is hidden behind `--verbose`. Used only when stdout is a TTY
 * and `--json` was not passed, so the JSON contract is unchanged for scripts
 * and agents.
 *
 * Deterministic: no timing, no host name, no colour unless `color` is true.
 */
export function renderDoctorReport(report, options = {}) {
  const color = options.color === true;
  const verbose = options.verbose === true;
  const context = options.context ?? {};
  const paint = (name, text) => doctorPaint(color, name, text);

  const checks = Array.isArray(report.checks) ? report.checks : [];
  const cliCheck = checks.find((check) => check.id === "coding_cli");
  const gateCheck = checks.find((check) => check.id === "lokahi_wasm_gate");
  const cliOk = cliCheck ? cliCheck.status === "PASS" : report.v1_coding_cli_integrated === true;
  const gateOk = gateCheck
    ? gateCheck.status === "PASS"
    : report.lokahi_wasm_gate?.lokahi_50_red_team === "50/50 PASS" &&
      report.lokahi_wasm_gate?.c_abi_verified === true;
  const sourceCheckout = context.sourceCheckout === true;

  const rawProviders = Array.isArray(report.provider_router?.authenticated_providers)
    ? report.provider_router.authenticated_providers
    : [];
  const providers = Array.isArray(context.providers)
    ? context.providers
    : rawProviders
        .filter((id) => id !== "ollama-local-gguf")
        .map((id) => providerDisplayName(id));
  const localModel = typeof context.localModel === "string" ? context.localModel : null;
  const workspace = {
    gitRepo: true,
    dirghaHomeWritable: true,
    freeMb: null,
    cwd: null,
    gitRoot: null,
    ...(context.workspace ?? {}),
  };

  let providerValue;
  let providerFix;
  let providerIssue = false;
  if (providers.length > 0) {
    providerValue = `${formatNameList(providers)} connected`;
  } else if (localModel) {
    providerValue = `${localModel} connected (local)`;
  } else {
    providerIssue = true;
    providerFix = "dirgha keys set OPENROUTER_API_KEY <key>";
    providerValue = `No model provider connected — run: ${providerFix}`;
  }

  let gateValue;
  let gateFix;
  let gateIssue = false;
  let gateBlocking = false;
  if (gateOk) {
    gateValue = "On";
  } else {
    gateIssue = true;
    gateBlocking = true;
    if (sourceCheckout) {
      gateFix = "git checkout -- extensions/firefox-mv3/lokahi_gate.wasm";
      gateValue = `Not working — run: ${gateFix}`;
    } else {
      gateFix = "npm install -g @dirgha/code";
      gateValue = `Not working — run: ${gateFix}`;
    }
  }

  let toolsValue;
  let toolsFix;
  let toolsIssue = false;
  let toolsBlocking = false;
  if (cliOk) {
    toolsValue = "Available";
  } else {
    toolsIssue = true;
    toolsBlocking = true;
    toolsFix = sourceCheckout ? "npm run build" : "npm install -g @dirgha/code";
    toolsValue = `Not available — run: ${toolsFix}`;
  }

  let workspaceValue;
  let workspaceFix;
  let workspaceIssue = false;
  if (!workspace.dirghaHomeWritable) {
    workspaceIssue = true;
    workspaceValue = "Cannot write to ~/.dirgha — check permissions on ~/.dirgha";
  } else if (workspace.freeMb !== null && workspace.freeMb !== undefined && workspace.freeMb < 100) {
    workspaceIssue = true;
    workspaceValue = "Low disk space — free at least 100 MB under ~/.dirgha";
  } else if (!workspace.gitRepo) {
    workspaceIssue = true;
    workspaceFix = "git init";
    workspaceValue = `No git repository in this folder — run: ${workspaceFix}`;
  } else {
    workspaceValue = "Ready";
  }

  const blocking = gateBlocking || toolsBlocking;
  const issueCount = [providerIssue, gateIssue, toolsIssue, workspaceIssue].filter(Boolean).length;

  let verdictLabel;
  let verdictColor;
  let sentence;
  if (blocking) {
    verdictLabel = "Not ready";
    verdictColor = "red";
    sentence = `Dirgha cannot run until the ${plural(issueCount, "problem", "problems")} below ${plural(issueCount, "is", "are")} fixed.`;
  } else if (issueCount > 0) {
    verdictLabel = `Ready, with ${issueCount} ${plural(issueCount, "thing", "things")} to fix`;
    verdictColor = "yellow";
    sentence = `Dirgha is installed, but ${issueCount} setup ${plural(issueCount, "step", "steps")} still ${plural(issueCount, "needs", "need")} fixing.`;
  } else {
    verdictLabel = "Ready";
    verdictColor = "green";
    sentence = "Dirgha is set up and you can start working.";
  }

  let nextCommand;
  if (blocking) {
    nextCommand = gateFix ?? toolsFix ?? "dirgha doctor";
  } else if (issueCount > 0) {
    nextCommand = providerFix ?? workspaceFix ?? "dirgha doctor";
  } else {
    nextCommand = "dirgha";
  }

  const labelWidth = "Model provider".length;
  const lines = [];
  lines.push(`${paint(verdictColor, verdictLabel)} — ${sentence}`);
  lines.push("");
  lines.push(`  ${"Model provider".padEnd(labelWidth)}  ${providerValue}`);
  lines.push(`  ${"Policy gate".padEnd(labelWidth)}  ${gateValue}`);
  lines.push(`  ${"Tools".padEnd(labelWidth)}  ${toolsValue}`);
  lines.push(`  ${"Workspace".padEnd(labelWidth)}  ${workspaceValue}`);
  lines.push("");
  lines.push(`Next: ${nextCommand}`);

  if (verbose) {
    const gate = report.lokahi_wasm_gate ?? {};
    const native = report.rust_native_host ?? {};
    const router = report.provider_router ?? {};
    const detailWidth = 16;
    const detail = (label, value) => lines.push(`  ${label.padEnd(detailWidth)}${value}`);
    lines.push("");
    lines.push("Details");
    detail("Package", String(report.package ?? "unknown"));
    detail("Platform", String(report.platform ?? "unknown"));
    detail("Node", String(report.node_version ?? "unknown"));
    detail(
      "Coding CLI",
      cliCheck ? `${cliCheck.status} — ${cliCheck.detail}` : String(report.v1_coding_cli_integrated),
    );
    detail(
      "Policy gate",
      `${gateCheck?.detail ?? `${gate.lokahi_50_red_team ?? "unknown"}, C ABI ${gate.c_abi_verified ? "verified" : "not verified"}`}; ${gate.size_kb ?? 0} KB; ${gate.suite_latency_us ?? "?"} µs`,
    );
    detail(
      "Native host",
      native.present
        ? `present${native.binary_path ? ` (${native.binary_path})` : ""}${native.size_mb ? `, ${native.size_mb} MB` : ""}`
        : "optional, not built; native-only verbs refuse to run",
    );
    detail(
      "Commands",
      `${report.v1_subcommands_count ?? 0} subcommands, ${report.v1_builtin_tools_count ?? 0} built-in tools, ${native.mcp_tools_count ?? 0} MCP tools`,
    );
    detail(
      "Providers",
      `${router.dirgha_catalog_providers ?? 0} catalog providers; configured: ${(router.authenticated_providers ?? []).join(", ") || "none"}`,
    );
    const workspaceBits = [];
    if (workspace.cwd) {
      workspaceBits.push(
        workspace.gitRepo
          ? workspace.gitRoot && workspace.gitRoot !== workspace.cwd
            ? `${workspace.cwd} (git: ${workspace.gitRoot})`
            : `${workspace.cwd} (git)`
          : `${workspace.cwd} (no git repository)`,
      );
    }
    workspaceBits.push(`~/.dirgha ${workspace.dirghaHomeWritable ? "writable" : "not writable"}`);
    if (workspace.freeMb !== null && workspace.freeMb !== undefined) {
      workspaceBits.push(`${workspace.freeMb} MB free`);
    }
    detail("Workspace", workspaceBits.join("; "));
    detail("Checks", checks.map((check) => `${check.id} ${check.status}`).join(", ") || "none");
    lines.push("");
    lines.push("Machine-readable report: dirgha doctor --json");
  }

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

/** Sub-verbs of the TypeScript Savvy computer-use CLI (`dirgha computer <verb>`). */
const SAVVY_COMPUTER_VERBS = new Set([
  "setup",
  "status",
  "start",
  "pause",
  "stop",
  "inject",
  "respond",
  "events",
  "screenshot",
  "--help",
  "-h",
  "help",
]);

/**
 * True when `dirgha computer ...` names the TypeScript Savvy computer-use
 * surface rather than the native-host workstation inspection. `args` is the
 * full argv (`["computer", "setup", ...]`).
 */
export function isSavvyComputerCommand(args = []) {
  return args[0] === "computer" && args[1] !== undefined && SAVVY_COMPUTER_VERBS.has(args[1]);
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
    const context = await buildDoctorHumanContext(options.cwd ?? process.cwd());
    process.stdout.write(
      renderDoctorReport(report, {
        color: options.color === true,
        verbose: options.verbose === true,
        context,
      }),
    );
  } else {
    // JSON stays byte-identical: same payload, same two-space indent, one
    // trailing newline — the contract scripts and agents already parse.
    console.log(JSON.stringify(options.envelope ? { ok: healthy, data: report } : report, null, 2));
  }
  return report;
}

const GATEWAY_USAGE = `Usage: dirgha gateway [options]  (alias: dirgha proxy)

Starts the local Anthropic-wire / OpenAI-wire gateway on a loopback address so
existing coding agents pass the same Lokahi gate before any tool runs.

Options:
  --port <n>                 Listen port (default 8080)
  --host <addr>              Bind address (default 127.0.0.1)
  --engine <typescript|native>
                             Gateway engine (default: typescript)
  --experimental-rust-gateway
                             Native prototype engine (requires dirgha-native-host)
  -h, --help                 Show this help

Environment:
  DIRGHA_GATEWAY_TOKEN, DIRGHA_GATEWAY_KEY
                             Bearer / x-api-key required for remote binds

Health: GET /health (or /v1/health) on the bound address.
Exit codes: 1 failed to start (port in use, missing build); 2 invalid option;
the server keeps running until interrupted.
`;

/** Usage for native-kernel verbs, printed before the optional host is resolved. */
const NATIVE_VERB_USAGE = {
  "--self-test": "Usage: dirgha --self-test\n  Run the Lokahi 50-case red-team self-test and report PASS/FAIL.",
  "--mcp": "Usage: dirgha --mcp\n  Serve the native-host MCP tool surface on stdio.",
  "--native-messaging": "Usage: dirgha --native-messaging\n  Serve the native-messaging stdio bridge.",
  app: "Usage: dirgha app [--port <port>] [--host <host>]\n  Serve the native cockpit app.",
  cockpit: "Usage: dirgha cockpit [--serve] [--app] [--port <port>] [--host <host>] [--once]\n  Serve or open the native cockpit (non-loopback binds need a token).",
  acceptance: "Usage: dirgha acceptance\n  Run the robot acceptance dossier.",
  "eval-robot": "Usage: dirgha eval-robot\n  Evaluate a robot episode.",
  "gateway-demo": "Usage: dirgha gateway-demo\n  Run the offline gateway demo.",
  "sbom-vex": "Usage: dirgha sbom-vex\n  Emit a CycloneDX VEX attestation (requires DIRGHA_DTRACK_SIGNING_KEY).",
  "scan-repo": "Usage: dirgha scan-repo\n  Scan a repository with the native audit engine.",
  flywheel: "Usage: dirgha flywheel\n  Run the flywheel engine.",
  benchmark: "Usage: dirgha benchmark\n  Run the native benchmark suite.",
  "live-llm": "Usage: dirgha live-llm [mode]\n  Run the live LLM harness.",
  providers: "Usage: dirgha providers\n  List native host providers.",
  evidence: "Usage: dirgha evidence\n  Native evidence command; canonical export/verify/path are TypeScript commands.",
};

function nativeVerbUsage(cmd) {
  return `${NATIVE_VERB_USAGE[cmd] ?? `Usage: dirgha ${cmd}`}\n`;
}

async function printTopLevelHelp() {
  try {
    const helpPath = path.join(rootDir, "dist", "cli", "help-text.js");
    const { CLI_HELP } = await import(pathToFileURL(helpPath).href);
    if (typeof CLI_HELP === "string") {
      process.stdout.write(CLI_HELP);
      return true;
    }
  } catch {
    // fall through to dist dispatch / not-built refusal below
  }
  return false;
}

async function main() {
  const args = process.argv.slice(2);
  let cmd = args[0];

  if (cmd === "--version" || cmd === "-v" || cmd === "-V") {
    console.log(`@dirgha/code ${pkgVersion()}`);
    return;
  }

  // Universal CLI verbs: `dirgha version` and `dirgha help [<verb>]` are
  // aliases for `--version` / `--help`, handled here before any other dispatch
  // so they never fall through to a prompt or start a server.
  if (cmd === "version") {
    console.log(`@dirgha/code ${pkgVersion()}`);
    return;
  }
  if (cmd === "help") {
    const topic = args[1];
    if (!topic || topic.startsWith("-")) {
      if (await printTopLevelHelp()) return;
    } else if (topic === "gateway" || topic === "proxy") {
      process.stdout.write(GATEWAY_USAGE);
      return;
    } else {
      args.splice(0, args.length, topic, "--help");
      cmd = args[0];
    }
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
        "usage: dirgha doctor [--json] [--strict] [--v1] [--verbose]\n" +
          "  Checks that Dirgha is ready to use: model provider, policy gate, tools and workspace.\n" +
          "  On a TTY it prints a short human summary; a piped stdout prints JSON.\n" +
          "  --json     Emit JSON (with {ok,data} around the report) even on a TTY.\n" +
          "  --verbose  Show internal details (versions, gate size, tool counts, native host).\n" +
          "  --strict   With a stack manifest present, gate on stack checks instead.\n" +
          "  --v1       Run the extended v1 diagnostic suite instead.\n" +
          "  Global options (place before doctor):\n" +
          "  --log-level <level>  Diagnostic threshold: DEBUG | INFO | WARN | ERROR\n" +
          "  --print-logs         Print diagnostic log lines to stderr\n",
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
      verbose: args.includes("--verbose"),
    });
    // READY (core healthy, optional native host absent) and HEALTHY exit 0;
    // only a failed core check (DEGRADED) exits 1.
    if (rep.status === "DEGRADED" || rep.status === "BROKEN") process.exitCode = 1;
    return;
  }

  // The TypeScript gateway is the supported production implementation.
  if (cmd === "gateway" || cmd === "proxy") {
    if (args.slice(1).some((a) => a === "--help" || a === "-h" || a === "help")) {
      process.stdout.write(GATEWAY_USAGE);
      return;
    }
    let options;
    let port;
    let host;
    try {
      options = readOptions(args);
      port = parseGatewayPort(args, 8080, options.nativeRequested);
      host = parseGatewayHost(args, "127.0.0.1");
      validateGatewayEngineOptions(args, options.nativeRequested);
    } catch (error) {
      process.stderr.write(`Cannot start gateway: ${error instanceof Error ? error.message : String(error)}\n${GATEWAY_USAGE}`);
      process.exitCode = 2;
      return;
    }
    const nativeRequested = options.nativeRequested;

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

      const nativeArgs = prepareNativeGatewayArgs(args, { port, host });
      const { spawnSync } = await loadChildProcess();
      const res = spawnSync(nativeBin, nativeArgs, {
        stdio: "inherit",
        env: { ...process.env, DIRGHA_INSTALL_ROOT: rootDir },
      });
      if (res.error) {
        console.error(
          `Cannot start native gateway: ${redactGatewayDetail(res.error.message)}. ` +
            `Check the native host build (${nativeBuildRemediation()}) or rerun with --engine typescript.`
        );
        process.exit(1);
      }
      process.exit(res.status ?? 1);
    }

    const gatewayDistPath = path.join(rootDir, "dist", "gateway", "server.js");
    if (fs.existsSync(gatewayDistPath)) {
      const mod = await import(pathToFileURL(gatewayDistPath).href);
      try {
        const server = mod.startGatewayServer({ port, host });
        // Listen failures (EADDRINUSE) surface as an async 'error' event on
        // the returned server, not a sync throw — wrap them cleanly and name
        // the --port flag instead of dying on a raw Node stack.
        handleGatewayServer(server, {
          port,
          host,
          onError: (message) => {
            console.error(message);
            process.exit(1);
          },
        });
        // Once bound, confirm the gateway itself reports ready; a refusal
        // (auth or provider configuration) gets its own remediation.
        if (typeof server?.once === "function") {
          server.once("listening", () => {
            probeGatewayHealth(server, { port, host }).then(
              (failure) => {
                if (failure) {
                  console.error(failure);
                  process.exit(1);
                }
              },
              () => {}
            );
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

  // `dirgha computer setup|status|start|...` is the TypeScript Savvy
  // computer-use surface; the bare `computer` verb stays a native-host
  // workstation inspection.
  const canonicalComputerCommand = cmd === "computer" && isSavvyComputerCommand(args);

  // Route v2.0 Sovereign Kernel & Physical AI verbs directly to `dirgha-native-host`.
  // `db` is not a native verb: `db path`, `db <query>` and `db migrate` are all
  // handled by the TypeScript CLI.
  if (cmd && V2_KERNEL_VERBS.has(cmd) && !canonicalEvidenceCommand && !canonicalComputerCommand) {
    // Scoped help describes; it must never resolve, spawn or refuse on the
    // optional native runtime (and must not run the verb to answer --help).
    if (args.slice(1).some((a) => a === "--help" || a === "-h" || a === "help")) {
      process.stdout.write(nativeVerbUsage(cmd));
      return;
    }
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
