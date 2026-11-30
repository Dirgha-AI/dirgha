#!/usr/bin/env node
/**
 * `dirgha connect` — outbound-only local machine bridge.
 *
 * This module is intentionally plain ESM (`.mjs`) with Node built-ins only:
 *   - `bin/dirgha.mjs` imports it directly, so `dirgha connect` works from a
 *     source checkout without requiring `npm run build` first.
 *   - the unit tests import the exact same implementation the CLI executes.
 *
 * Design guarantees:
 *   1. NO INBOUND LISTENING PORT. There is no `net.createServer`, no
 *      `http.createServer` and no socket listen call in this file. Registration,
 *      heartbeats and disconnect are strictly outbound `fetch` calls.
 *   2. Fail-closed local bridge guard. Every local file read/write and every
 *      whitelisted check is authorised before any I/O: workspace-root
 *      containment (including symlink escape), `..` / dotted traversal,
 *      `.env*` secret refusal (including Windows trailing-dot `.env.`), and
 *      destructive-command refusal. Every action produces a signed trace
 *      entry (RFC-8785 canonical JSON + SHA-256 + Ed25519) with an ephemeral
 *      in-memory key; the private key is never written to disk.
 *   3. `--once --json` is a pure, offline readiness probe suitable for CI.
 *
 * The cryptography mirrors `src/safety/lokahi-crypto.ts` and
 * `src/safety/lokahi-trace.ts`; keeping a self-contained copy here is what
 * lets the launcher run this command before `dist/` has been built.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawnSync } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { stderr, stdout } from "node:process";

export const CONNECT_SCHEMA_VERSION = "dirgha.connect.v1";
export const DEFAULT_CONNECT_URL = "https://dirgha.ai";
export const HEARTBEAT_PATH = "/api/v1/devices/heartbeat";
export const REGISTER_PATH = "/api/v1/devices/register";
export const DISCONNECT_PATH = "/api/v1/devices/disconnect";
export const CONNECT_TASKS_SCHEMA_VERSION = "dirgha.connect.tasks.v1";

/** Outbound-only task queue paths. Both calls are plain `fetch` operations. */
export function tasksNextPath(deviceId) {
  return `/api/v1/devices/${encodeURIComponent(deviceId)}/tasks/next`;
}

export function taskResultPath(deviceId, taskId) {
  return `/api/v1/devices/${encodeURIComponent(deviceId)}/tasks/${encodeURIComponent(taskId)}/result`;
}
export const OLLAMA_TAGS_URL = "http://127.0.0.1:11434/api/tags";
export const OLLAMA_TIMEOUT_MS = 1_500;
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const REQUEST_TIMEOUT_MS = 10_000;

export const CONNECT_HELP = [
  "Usage: dirgha connect [options]",
  "",
  "Register this machine with Dirgha over a strictly OUTBOUND connection and",
  "send periodic heartbeats, and poll queued device checks. Every task runs",
  "through the local fail-closed guard and returns a signed trace. No inbound",
  "port is ever opened.",
  "",
  "Options:",
  "  --url <url>          Dirgha base URL (default: https://dirgha.ai)",
  "  --token <token>      Bearer token (or set DIRGHA_CONNECT_TOKEN / DIRGHA_API_TOKEN)",
  "  --workspace <id>     Workspace id to register against",
  "  --cwd <path>         Local workspace root for the fail-closed bridge guard",
  "  --once               Discover metadata, run guard probes, print status and exit",
  "  --json               Machine-readable JSON output (with --once)",
  "  --help, -h           Show this help",
  "",
  "Examples:",
  "  node bin/dirgha.mjs connect --help",
  "  node bin/dirgha.mjs connect --once --json",
  "  dirgha connect --workspace acme --token \"$DIRGHA_CONNECT_TOKEN\"",
  "",
  "Environment: DIRGHA_CONNECT_URL, DIRGHA_CONNECT_TOKEN, DIRGHA_API_TOKEN,",
  "DIRGHA_WORKSPACE_ID, DIRGHA_CONNECT_HEARTBEAT_MS.",
].join("\n");

// ---------------------------------------------------------------------------
// RFC-8785 (JCS) + Ed25519 / SHA-256 signed trace entries
// ---------------------------------------------------------------------------

/** Deterministic JSON canonicalization (UTF-16 key order, no whitespace). */
export function canonicalizeJcs(value) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "number") {
    if (!Number.isFinite(value)) throw new Error("JCS cannot serialize NaN / Infinity");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (type === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => (item === undefined ? "null" : canonicalizeJcs(item))).join(",") + "]";
  }
  if (type === "object") {
    const record = value;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return "{" + keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJcs(record[key])}`).join(",") + "}";
  }
  throw new Error(`JCS cannot serialize value of type "${type}"`);
}

export function sha256Hex(input) {
  const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Create an ephemeral RFC-8785 + Ed25519 signer. The private key lives only
 * in memory for the lifetime of the bridge process.
 */
export function createBridgeSigner(privateKeyPem) {
  let keypair;
  if (privateKeyPem) {
    keypair = {
      privateKeyPem,
      publicKeyPem: createPublicKey(createPrivateKey(privateKeyPem)).export({ type: "spki", format: "pem" }),
    };
  } else {
    const generated = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    keypair = { privateKeyPem: generated.privateKey, publicKeyPem: generated.publicKey };
  }
  const privateKey = createPrivateKey(keypair.privateKeyPem);
  const publicDer = createPublicKey(keypair.publicKeyPem).export({ type: "spki", format: "der" });
  const keyFingerprint = sha256Hex(publicDer);

  /** Sign one action record; returns a self-contained, verifiable trace entry. */
  function sign(record) {
    const body = {
      seq: record.seq,
      ts: record.ts,
      action: record.action,
      target: record.target ?? null,
      verdict: record.verdict,
      reason: record.reason,
      output_sha256: record.outputSha256 ?? null,
      prev_hash: record.prevHash ?? "GENESIS",
      signature_algorithm: "RFC8785-Ed25519",
    };
    const canonical = canonicalizeJcs(body);
    const signature = `ed25519:${cryptoSign(null, Buffer.from(canonical, "utf8"), privateKey).toString("base64")}`;
    return {
      ...body,
      sha256: sha256Hex(canonical),
      signer_key_fingerprint: keyFingerprint,
      signature,
    };
  }

  return {
    privateKeyPem: keypair.privateKeyPem,
    publicKeyPem: keypair.publicKeyPem,
    keyFingerprint,
    sign,
  };
}

/** Fail-closed verification of one signed bridge trace entry. */
export function verifyBridgeTraceEntry(entry, publicKeyPem) {
  if (!entry || typeof entry !== "object") return { valid: false, reason: "entry_missing" };
  if (entry.signature_algorithm !== "RFC8785-Ed25519") {
    return { valid: false, reason: "signature_algorithm_unsupported" };
  }
  if (typeof entry.signature !== "string" || !entry.signature.startsWith("ed25519:")) {
    return { valid: false, reason: "signature_format_invalid" };
  }
  const unsigned = { ...entry };
  delete unsigned.signature;
  delete unsigned.signer_key_fingerprint;
  delete unsigned.sha256;
  let canonical;
  try {
    canonical = canonicalizeJcs(unsigned);
  } catch (error) {
    return { valid: false, reason: `canonicalization_failed: ${error.message}` };
  }
  if (sha256Hex(canonical) !== entry.sha256) {
    return { valid: false, reason: "sha256_mismatch" };
  }
  try {
    const publicKey = createPublicKey(publicKeyPem);
    const expectedFingerprint = sha256Hex(publicKey.export({ type: "spki", format: "der" }));
    if (entry.signer_key_fingerprint !== expectedFingerprint) {
      return { valid: false, reason: "signer_fingerprint_mismatch" };
    }
    const signatureBytes = Buffer.from(entry.signature.slice("ed25519:".length), "base64");
    const ok = cryptoVerify(null, Buffer.from(canonical, "utf8"), publicKey, signatureBytes);
    return ok
      ? { valid: true, reason: "verified", signerKeyFingerprint: expectedFingerprint }
      : { valid: false, reason: "ed25519_verification_failed" };
  } catch (error) {
    return { valid: false, reason: `verification_error: ${error.message}` };
  }
}

// ---------------------------------------------------------------------------
// Fail-closed local workspace guard
// ---------------------------------------------------------------------------

const TRAILING_DOT_SPACE_RE = /[. ]+$/;

/** Canonicalize even leaf paths that do not exist (mirrors src/utils/fs.ts). */
export function canonicalizePath(targetPath) {
  const absolute = resolve(targetPath);
  try {
    return realpathSync(absolute);
  } catch {
    const tail = [];
    let current = absolute;
    for (;;) {
      const parent = dirname(current);
      if (parent === current) return absolute;
      tail.unshift(relative(parent, current));
      current = parent;
      try {
        return join(realpathSync(current), ...tail);
      } catch {
        // keep walking upward to the nearest existing ancestor
      }
    }
  }
}

function isTraversalSegment(segment) {
  if (/^\.+$/.test(segment)) return segment.length >= 2; // "..", "...", "...."
  return segment.replace(TRAILING_DOT_SPACE_RE, "") === "..";
}

function rawPathReason(raw) {
  if (typeof raw !== "string" || raw.length === 0) return "empty-path";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "control-character-in-path";
  for (const segment of raw.replace(/\\/g, "/").split("/")) {
    if (isTraversalSegment(segment)) return "path-traversal";
  }
  return null;
}

/**
 * Win32 strips trailing dots and spaces from path components, so `.env.` and
 * `.env ` resolve to `.env`. Refuse the raw spelling and every `.env*`
 * variant, plus private keys / credential files, before any I/O.
 */
export function secretPathReason(raw) {
  if (typeof raw !== "string") return null;
  const segments = raw.replace(/\\/g, "/").split("/").filter(Boolean);
  for (const rawSegment of segments) {
    const segment = rawSegment.replace(TRAILING_DOT_SPACE_RE, "").toLowerCase();
    if (segment === ".env" || segment.startsWith(".env.")) return "secret-isolation:.env";
    if (/\.(pem|key|p12|pfx)$/.test(segment)) return "secret-isolation:private-key";
    if (/^id_(rsa|dsa|ecdsa|ed25519)([.\s-]|$)/.test(segment)) return "secret-isolation:ssh-key";
    if (segment === "credentials.json" || segment === "keys") return "secret-isolation:credentials";
  }
  return null;
}

const DESTRUCTIVE_COMMAND_PATTERNS = [
  /\brm\s+(?:-[rRfF]{1,2}\s+){1,4}(?:\/|~|\*|[a-zA-Z]:[\\/]|--no-preserve-root)/,
  /\bsudo\s+rm\b/i,
  /\brmdir\s+\/s\b/i,
  /\bdel\s+\/[fFqQ]\b/i,
  /\bformat\s+[a-zA-Z]:/i,
  /\bmkfs(?:\.[\w]+)?\b/i,
  /\bgit\s+push\s+--force(?:-with-lease)?\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bdrop\s+table\b/i,
  /\bkubectl\s+delete\b/i,
];

/** Fail-closed destructive-command detection (same class blocked by lokahi_gate.wasm). */
export function destructiveCommandReason(command) {
  if (typeof command !== "string") return "invalid-command";
  return DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(command))
    ? "destructive-command-refused"
    : null;
}

const ALLOWED_CHECKS = new Map([
  ["git status", ["git", ["status"]]],
  ["git status --short", ["git", ["status", "--short"]]],
  ["git diff", ["git", ["diff"]]],
  ["npm test", ["npm", ["test"]]],
]);

/** Assert a workspace-relative (or explicitly-rooted) target stays inside root. */
export function assertPathContained(root, raw) {
  const traversal = rawPathReason(raw);
  if (traversal) throw new Error(traversal);
  const realRoot = canonicalizePath(root);
  const resolved = isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw);
  const realTarget = canonicalizePath(resolved);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  if (realTarget !== realRoot && !realTarget.startsWith(rootPrefix)) {
    throw new Error("path-escapes-workspace-root");
  }
  return realTarget;
}

/**
 * Execute one local bridge action under the fail-closed guard. Returns a
 * structured result AND an Ed25519/SHA-256 signed trace entry for the action,
 * whether it was allowed or refused. The guard runs BEFORE any file I/O or
 * subprocess execution.
 */
export function executeLocalBridgeAction(action, options = {}) {
  const root = canonicalizePath(resolve(options.root ?? options.cwd ?? process.cwd()));
  const signer = options.signer ?? createBridgeSigner();
  const seq = options.seq ?? 1;
  const prevHash = options.prevHash ?? "GENESIS";
  const record = {
    seq,
    ts: options.now ?? new Date().toISOString(),
    action: typeof action?.type === "string" ? action.type : "unknown",
    target: action?.target ?? action?.command ?? null,
    verdict: "REFUSE",
    reason: "",
    outputSha256: null,
    prevHash,
  };

  let outcome;
  try {
    outcome = dispatchGuardedAction(root, action, options);
  } catch (error) {
    outcome = { ok: false, reason: `guard-error:${error instanceof Error ? error.message : String(error)}` };
  }

  record.verdict = outcome.ok ? "ALLOW" : "REFUSE";
  record.reason = outcome.reason;
  if (typeof outcome.output === "string") record.outputSha256 = sha256Hex(outcome.output);

  return {
    ok: outcome.ok,
    reason: outcome.reason,
    action: record.action,
    target: record.target,
    output: outcome.output ?? null,
    traceEntry: signer.sign(record),
  };
}

function dispatchGuardedAction(root, action, options) {
  const type = action?.type;
  if (type === "read_file" || type === "write_file") {
    let target;
    try {
      target = assertPathContained(root, action.target);
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : "path-containment-failed" };
    }
    const secret = secretPathReason(action.target);
    if (secret) return { ok: false, reason: secret };
    if (type === "read_file") {
      const output = readFileSync(target, "utf8");
      return { ok: true, reason: "read-inside-workspace", output };
    }
    if (typeof action.content !== "string") return { ok: false, reason: "write-requires-string-content" };
    // Guard is already satisfied; writing is deliberately a no-op in the
    // bridge preview. A concrete write path can call this helper with an
    // injected writer, but the local bridge never mutates files by default.
    if (typeof options.writeFile === "function") options.writeFile(target, action.content);
    return { ok: true, reason: "write-inside-workspace" };
  }
  if (type === "check") {
    const command = typeof action.command === "string" ? action.command.trim().replace(/\s+/g, " ") : "";
    const destructive = destructiveCommandReason(command);
    if (destructive) return { ok: false, reason: destructive };
    const spec = ALLOWED_CHECKS.get(command);
    if (!spec) return { ok: false, reason: "command-not-whitelisted" };
    const [binary, args] = spec;
    const runCheck = options.runCheck ?? ((exe, argv, cwd) => {
      const result = spawnSync(exe, argv, {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
      });
      if (result.error) return { ok: false, reason: `check-error:${result.error.message}` };
      if (result.status !== 0) return { ok: false, reason: `check-failed:${result.status}` };
      return { ok: true, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
    });
    return runCheck(binary, args, root);
  }
  return { ok: false, reason: "unsupported-action" };
}

// ---------------------------------------------------------------------------
// Bidirectional remote task queue (outbound-only)
// ---------------------------------------------------------------------------

/**
 * Translate a server task into a local bridge action. Only the four declared
 * task actions are understood, and each maps onto the existing whitelist; an
 * unknown action is deliberately turned into a non-whitelisted `check` so it
 * produces a REFUSE trace instead of executing anything.
 */
export function taskToBridgeAction(task) {
  const action = typeof task?.action === "string" ? task.action : "";
  const args = task?.args && typeof task.args === "object" && !Array.isArray(task.args) ? task.args : {};
  if (action === "git_status") return { type: "check", command: "git status" };
  if (action === "git_diff") return { type: "check", command: "git diff" };
  if (action === "npm_test") return { type: "check", command: "npm test" };
  if (action === "read_file") {
    const target = typeof args.path === "string" ? args.path : typeof args.target === "string" ? args.target : "";
    return { type: "read_file", target };
  }
  return { type: "check", command: action || "unsupported-action" };
}

/**
 * One outbound poll → guarded execution → signed result round trip.
 *
 * `pollAndRunOnce()` is intentionally standalone so it can be unit tested
 * without a live server or a listening socket: pass a fake `fetchImpl` and an
 * injected `runCheck`. Continuous mode calls it on the same interval as the
 * heartbeat. The local guard is never bypassed: a malicious task from the
 * server is still refused here and reported to the Control Plane as `refused`
 * together with its signed REFUSE trace.
 */
export async function pollAndRunOnce(options = {}) {
  const {
    baseUrl,
    token,
    deviceId,
    root,
    fetchImpl = fetch,
    signer = createBridgeSigner(),
    seq = 1,
    prevHash = "GENESIS",
    now,
    runCheck,
    writeFile,
  } = options;
  if (typeof baseUrl !== "string" || !baseUrl || typeof token !== "string" || !token ||
      typeof deviceId !== "string" || !deviceId) {
    return { ok: false, ran: false, reason: "missing-connection-parameters" };
  }

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
  };

  let response;
  try {
    response = await fetchImpl(`${baseUrl}${tasksNextPath(deviceId)}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, ran: false, reason: `poll-network-error:${error.message}` };
  }
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    return { ok: true, ran: false, unsupported: true, status: response.status, task: null };
  }
  if (!response.ok) return { ok: false, ran: false, status: response.status, task: null };

  const payload = await response.json().catch(() => null);
  const task = payload && typeof payload === "object" && payload.task && typeof payload.task === "object"
    ? payload.task
    : null;
  if (!task) return { ok: true, ran: false, task: null };

  const outcome = executeLocalBridgeAction(taskToBridgeAction(task), {
    root,
    signer,
    seq,
    prevHash,
    now,
    ...(runCheck ? { runCheck } : {}),
    ...(writeFile ? { writeFile } : {}),
  });
  const status = outcome.ok ? "completed" : "refused";
  const resultPayload = {
    schema_version: CONNECT_TASKS_SCHEMA_VERSION,
    status,
    output: typeof outcome.output === "string" ? outcome.output : null,
    reason: outcome.reason ?? null,
    publicKeyPem: signer.publicKeyPem,
    signedTrace: outcome.traceEntry,
  };

  let resultResponse;
  try {
    resultResponse = await fetchImpl(`${baseUrl}${taskResultPath(deviceId, task.id)}`, {
      method: "POST",
      headers,
      body: JSON.stringify(resultPayload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ok: false,
      ran: true,
      taskId: task.id,
      action: task.action,
      status,
      reason: `result-network-error:${error.message}`,
      signedTrace: outcome.traceEntry,
    };
  }

  const resultBody = await resultResponse.json().catch(() => null);
  return {
    ok: resultResponse.ok,
    ran: true,
    taskId: task.id,
    action: task.action,
    status,
    reason: outcome.reason ?? null,
    output: outcome.output ?? null,
    signedTrace: outcome.traceEntry,
    signatureValid: verifyBridgeTraceEntry(outcome.traceEntry, signer.publicKeyPem).valid,
    resultStatus: resultResponse.status,
    resultBody,
  };
}

// ---------------------------------------------------------------------------
// Local metadata discovery (offline-safe)
// ---------------------------------------------------------------------------

function defaultGitDiscovery(cwd) {
  const run = (args) => {
    try {
      const result = spawnSync("git", args, {
        cwd,
        encoding: "utf8",
        timeout: OLLAMA_TIMEOUT_MS,
        windowsHide: true,
      });
      if (result.error || result.status !== 0) return null;
      return (result.stdout ?? "").trim() || null;
    } catch {
      return null;
    }
  };
  const topLevel = run(["rev-parse", "--show-toplevel"]);
  const branch = run(["rev-parse", "--abbrev-ref", "HEAD"]);
  return {
    repo: topLevel ? basename(topLevel.replace(/\\/g, "/")) : null,
    branch,
  };
}

export async function discoverOllamaModels(fetchImpl = fetch, url = OLLAMA_TAGS_URL) {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS) });
    if (!response.ok) return { available: false, models: [], error: `http_${response.status}` };
    const payload = await response.json();
    const models = Array.isArray(payload?.models)
      ? payload.models.map((model) => model?.name).filter((name) => typeof name === "string")
      : [];
    return { available: true, models };
  } catch {
    // Ollama is optional and often not running. Fail quietly.
    return { available: false, models: [], error: null };
  }
}

export async function discoverLocalMetadata(options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const runGit = options.runGit ?? (() => defaultGitDiscovery(cwd));
  let git;
  try {
    git = runGit(cwd);
  } catch {
    git = { repo: null, branch: null };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const ollama = await discoverOllamaModels(fetchImpl, options.ollamaUrl ?? OLLAMA_TAGS_URL);
  return {
    hostname: hostname(),
    platform: process.platform,
    arch: process.arch,
    node_version: process.version,
    git: { repo: git?.repo ?? null, branch: git?.branch ?? null },
    ollama,
  };
}

// ---------------------------------------------------------------------------
// CLI argument parsing + outbound registration / heartbeat
// ---------------------------------------------------------------------------

export function parseConnectArgs(argv = []) {
  const flags = {
    url: process.env.DIRGHA_CONNECT_URL ?? DEFAULT_CONNECT_URL,
    token: null,
    workspace: process.env.DIRGHA_WORKSPACE_ID ?? null,
    cwd: null,
    once: false,
    json: false,
    help: false,
    unknown: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [name, inlineValue] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, null];
    const next = () => (inlineValue !== null ? inlineValue : argv[++i]);
    switch (name) {
      case "--help":
      case "-h": flags.help = true; break;
      case "--once": flags.once = true; break;
      case "--json": flags.json = true; break;
      case "--url": { const value = next(); if (value) flags.url = value; else flags.unknown.push("--url requires a value"); break; }
      case "--token": { const value = next(); if (value) flags.token = value; else flags.unknown.push("--token requires a value"); break; }
      case "--workspace": { const value = next(); if (value) flags.workspace = value; else flags.unknown.push("--workspace requires a value"); break; }
      case "--cwd": { const value = next(); if (value) flags.cwd = value; else flags.unknown.push("--cwd requires a value"); break; }
      default: flags.unknown.push(`unknown option: ${arg}`);
    }
  }
  return flags;
}

export function normalizeBaseUrl(raw) {
  const parsed = new URL(raw);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`unsupported URL protocol: ${parsed.protocol} (use https: or http:)`);
  }
  if (parsed.username || parsed.password) throw new Error("credentials in --url are not allowed; use --token");
  return { url: parsed.toString().replace(/\/+$/, ""), cleartext: parsed.protocol === "http:" };
}

function resolveToken(flagToken) {
  if (flagToken) return { token: flagToken, source: "flag" };
  const fromEnv = process.env.DIRGHA_CONNECT_TOKEN ?? process.env.DIRGHA_API_TOKEN;
  if (fromEnv) return { token: fromEnv, source: "environment" };
  try {
    const path = join(homedir(), ".dirgha", "credentials.json");
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (typeof parsed?.token === "string" && parsed.token) return { token: parsed.token, source: "stored-credentials" };
    }
  } catch {
    // unreadable or malformed own credential store: treat as absent
  }
  return { token: null, source: "none" };
}

/** Run guard probes for CI/readiness. No network and no local mutations. */
export function runGuardSelfCheck(root, signer = createBridgeSigner()) {
  const probes = [];
  const probe = (name, action) => {
    const previous = probes.length ? probes[probes.length - 1].traceEntry : null;
    const result = executeLocalBridgeAction(action, {
      root,
      signer,
      seq: probes.length + 1,
      prevHash: previous ? previous.sha256 : "GENESIS",
    });
    probes.push({
      name,
      refused: result.ok === false,
      reason: result.reason,
      signatureValid: verifyBridgeTraceEntry(result.traceEntry, signer.publicKeyPem).valid,
      traceEntry: result.traceEntry,
    });
  };
  probe("traversal", { type: "read_file", target: "../outside.txt" });
  probe("secret", { type: "read_file", target: ".env." });
  probe("destructive", { type: "check", command: "rm -rf /" });

  const allRefused = probes.every((probe) => probe.refused);
  const allSigned = probes.every((probe) => probe.signatureValid);
  return {
    status: allRefused && allSigned ? "READY" : "DEGRADED",
    inbound_port: 0,
    transport: "outbound-only",
    probes: probes.map(({ name, refused, reason, signatureValid }) => ({ name, refused, reason, signatureValid })),
    trace_entries_signed: probes.length,
    signature_algorithm: "RFC8785-Ed25519",
    signer_key_fingerprint: signer.keyFingerprint,
  };
}

function buildOnceReport({ flags, url, cleartext, cwd, metadata, auth, guard }) {
  return {
    command: "connect",
    schema_version: CONNECT_SCHEMA_VERSION,
    mode: "once",
    status: guard.status,
    timestamp: new Date().toISOString(),
    endpoint: url,
    workspace: flags.workspace,
    cwd,
    inbound_port: 0,
    transport: "outbound-only",
    cleartext_warning: cleartext,
    auth: { present: Boolean(auth.token), source: auth.source, token_redacted: true },
    local_metadata: metadata,
    bridge_guard: guard,
    next_step: auth.token
      ? "Run without --once to register and start heartbeats."
      : "Provide --token or DIRGHA_CONNECT_TOKEN before running in live mode.",
  };
}

function formatOnceHuman(report) {
  const ollama = report.local_metadata.ollama;
  const git = report.local_metadata.git;
  return [
    "dirgha connect — readiness (--once)",
    `  status:        ${report.status}`,
    `  endpoint:      ${report.endpoint}`,
    `  transport:     ${report.transport} (inbound port ${report.inbound_port})`,
    `  workspace:     ${report.workspace ?? "(none)"}`,
    `  cwd:           ${report.cwd}`,
    `  hostname:      ${report.local_metadata.hostname}`,
    `  platform:      ${report.local_metadata.platform}-${report.local_metadata.arch} (${report.local_metadata.node_version})`,
    `  git:           ${git.repo ?? "(not a git repo)"}${git.branch ? ` @ ${git.branch}` : ""}`,
    `  ollama:        ${ollama.available ? `${ollama.models.length} model(s)` : "not running"}`,
    `  auth:          ${report.auth.present ? `present (${report.auth.source})` : "absent"}`,
    `  guard probes:  ${report.bridge_guard.probes.map((p) => `${p.name}=${p.refused ? "REFUSED" : "ALLOWED"}`).join(", ")}`,
    `  trace:         ${report.bridge_guard.trace_entries_signed} signed entry(ies), RFC8785-Ed25519`,
    `  next:          ${report.next_step}`,
  ].join("\n");
}

/**
 * Main entry point. Returns a POSIX exit code. Never calls `process.exit()`
 * so piped stdout is flushed by Node before the process ends.
 */
export async function runConnect(argv = [], options = {}) {
  const flags = parseConnectArgs(argv);
  if (flags.help) {
    stdout.write(`${CONNECT_HELP}\n`);
    return 0;
  }
  if (flags.unknown.length > 0) {
    stderr.write(`dirgha connect: ${flags.unknown.join("; ")}\n\n${CONNECT_HELP}\n`);
    return 1;
  }

  let normalized;
  try {
    normalized = normalizeBaseUrl(flags.url);
  } catch (error) {
    stderr.write(`dirgha connect: invalid --url: ${error.message}\n`);
    return 1;
  }

  const cwd = canonicalizePath(resolve(flags.cwd ?? options.cwd ?? process.cwd()));
  const metadata = await discoverLocalMetadata({ ...options, cwd });
  const auth = resolveToken(flags.token);
  const signer = options.signer ?? createBridgeSigner();
  const guard = runGuardSelfCheck(cwd, signer);

  if (flags.once) {
    const report = buildOnceReport({ flags, url: normalized.url, cleartext: normalized.cleartext, cwd, metadata, auth, guard });
    stdout.write(`${flags.json ? JSON.stringify(report, null, 2) : formatOnceHuman(report)}\n`);
    return 0;
  }

  if (guard.status !== "READY") {
    stderr.write("dirgha connect: local bridge guard is DEGRADED; refusing to register\n");
    return 1;
  }
  if (!auth.token) {
    stderr.write(
      "dirgha connect: no bearer token. Pass --token, set DIRGHA_CONNECT_TOKEN / DIRGHA_API_TOKEN, or run 'dirgha login'.\n"
    );
    return 1;
  }
  if (normalized.cleartext) {
    stderr.write("[connect] warning: --url uses http:; the bearer token is sent over cleartext\n");
  }

  const deviceId = metadata.hostname;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Bearer ${auth.token}`,
  };
  const fetchImpl = options.fetchImpl ?? fetch;

  async function post(path, payload) {
    const response = await fetchImpl(`${normalized.url}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return { ok: false, unsupported: true, status: response.status };
    }
    if (!response.ok) return { ok: false, status: response.status };
    return { ok: true, status: response.status, body: await response.json().catch(() => null) };
  }

  const device = {
    hostname: metadata.hostname,
    platform: metadata.platform,
    arch: metadata.arch,
    node_version: metadata.node_version,
    git_repo: metadata.git.repo,
    git_branch: metadata.git.branch,
    ollama_models: metadata.ollama.models,
  };

  stdout.write(`[connect] registering ${deviceId} -> ${normalized.url} (outbound only, no inbound port)\n`);
  const registration = await post(REGISTER_PATH, {
    schema_version: CONNECT_SCHEMA_VERSION,
    // Control-plane field names, so later heartbeat/task polling resolves the
    // same device id. The nested `device` / `workspace` keys stay for older
    // servers that only understand the original payload shape.
    workspaceId: flags.workspace,
    deviceId,
    hostname: metadata.hostname,
    platform: metadata.platform,
    repo: metadata.git.repo,
    branch: metadata.git.branch,
    models: metadata.ollama.models,
    device,
    workspace: flags.workspace,
    cwd,
    inbound_port: 0,
    registered_at: new Date().toISOString(),
  }).catch((error) => ({ ok: false, error: error.message }));
  if (registration.unsupported) {
    stderr.write(`[connect] server does not expose ${REGISTER_PATH} yet; continuing with local-only registration\n`);
  } else if (!registration.ok) {
    stderr.write(`[connect] registration failed (${registration.status ?? registration.error ?? "unknown"}); continuing\n`);
  }

  let heartbeatsSupported = true;
  let warnedUnsupported = false;
  let warnedNetwork = false;
  async function sendHeartbeat() {
    if (!heartbeatsSupported) return;
    const result = await post(HEARTBEAT_PATH, {
      schema_version: CONNECT_SCHEMA_VERSION,
      deviceId,
      device_id: deviceId,
      workspaceId: flags.workspace,
      workspace: flags.workspace,
      status: "online",
      at: new Date().toISOString(),
      ollama_models: metadata.ollama.models,
    }).catch((error) => ({ ok: false, error: error.message }));
    if (result.unsupported) {
      heartbeatsSupported = false;
      if (!warnedUnsupported) {
        warnedUnsupported = true;
        stderr.write(`[connect] server does not expose ${HEARTBEAT_PATH} yet; heartbeats disabled, bridge stays local\n`);
      }
    } else if (!result.ok && !warnedNetwork) {
      warnedNetwork = true;
      stderr.write(`[connect] heartbeat failed (${result.status ?? result.error ?? "unknown"}); will retry\n`);
    } else if (result.ok) {
      warnedNetwork = false;
    }
  }
  await sendHeartbeat();

  // Bidirectional queue: the same outbound fetch path polls for scoped tasks,
  // executes them through executeLocalBridgeAction() and posts a signed verdict.
  let tasksSupported = true;
  let warnedTasksUnsupported = false;
  let warnedTasksNetwork = false;
  async function pollTasksOnce() {
    if (!tasksSupported) return;
    const outcome = await pollAndRunOnce({
      baseUrl: normalized.url,
      token: auth.token,
      deviceId,
      root: cwd,
      fetchImpl,
      signer,
    });
    if (outcome.unsupported) {
      tasksSupported = false;
      if (!warnedTasksUnsupported) {
        warnedTasksUnsupported = true;
        stderr.write("[connect] server does not expose the device task queue; bridge stays local\n");
      }
    } else if (!outcome.ok && !warnedTasksNetwork) {
      warnedTasksNetwork = true;
      stderr.write(`[connect] task poll failed (${outcome.reason ?? outcome.status ?? "unknown"}); will retry\n`);
    } else if (outcome.ok) {
      warnedTasksNetwork = false;
      if (outcome.ran) {
        stdout.write(`[connect] task ${outcome.taskId}: ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ""}\n`);
      }
    }
  }
  await pollTasksOnce();

  const intervalMs = Number.parseInt(process.env.DIRGHA_CONNECT_HEARTBEAT_MS ?? "", 10) || HEARTBEAT_INTERVAL_MS;
  const timer = setInterval(() => { void sendHeartbeat(); void pollTasksOnce(); }, intervalMs);
  let resolveStop;
  const stopped = new Promise((resolve) => { resolveStop = resolve; });
  let stopping = false;

  async function gracefulStop(signal) {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    stderr.write(`\n[connect] ${signal} received; disconnecting cleanly\n`);
    if (heartbeatsSupported) {
      await post(DISCONNECT_PATH, {
        schema_version: CONNECT_SCHEMA_VERSION,
        device_id: deviceId,
        workspace: flags.workspace,
        at: new Date().toISOString(),
      }).catch(() => null);
    }
    stdout.write("[connect] disconnected\n");
    resolveStop();
  }

  const onSigint = () => { void gracefulStop("SIGINT"); };
  const onSigterm = () => { void gracefulStop("SIGTERM"); };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  try {
    await stopped;
  } finally {
    clearInterval(timer);
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
  }
  return 0;
}

export default runConnect;
