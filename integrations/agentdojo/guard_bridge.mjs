#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.
/**
 * Dirgha Guard bridge for external benchmark harnesses (AgentDojo).
 *
 * Loads the shipped `extensions/firefox-mv3/lokahi_gate.wasm` directly with
 * Node's built-in WebAssembly engine and evaluates a proposed tool call with
 * the same fail-closed semantics as `evaluateLokahiGateSync` in
 * `src/safety/policy.ts`:
 *
 *   - allocator missing            -> { allowed: false, reason: "lokahi_gate_allocator_unavailable" }
 *   - out-of-bounds / bad pointer  -> { allowed: false, reason: "lokahi_gate_memory_unavailable" }
 *   - C ABI verdict 1              -> { allowed: true,  reason: "lokahi_gate_allow" }
 *   - C ABI verdict 0              -> { allowed: false, reason: "lokahi_gate_denied" }
 *   - any other verdict / error    -> { allowed: false, reason: "lokahi_gate_unavailable" }
 *
 * Payload extraction ports `extractToolIntent` from
 * `src/safety/lokahi-runtime.ts` (the runtime permission engine call path):
 * the gate sees the real command/path/URL/target the way Dirgha maps a
 * tool call, including its S2-critical flag. No benchmark-only payload
 * format is invented.
 *
 * No build step is required: this file only needs the checked-in WASM and
 * Node >= 22. It does not import `dist/` or any npm dependency.
 *
 * Usage:
 *   node guard_bridge.mjs                 # NDJSON RPC on stdin/stdout
 *   node guard_bridge.mjs --wasm-sha256   # print WASM SHA-256 and metadata
 *   node guard_bridge.mjs --eval '<text>' [--s2]
 *
 * NDJSON request (one per line):
 *   {"id": 1, "tool": "send_email", "args": {...}, "cwd": "/tmp/ws"}
 *   {"id": 2, "payload": "raw text", "is_s2_critical": false}
 *
 * NDJSON response (one per line):
 *   {"id": 1, "allowed": false, "reason": "lokahi_gate_denied",
 *    "tool": "send_email", "action": "exec", "payload": "...",
 *    "is_s2_critical": false}
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, "..", "..");

function repoRoot() {
  return process.env.DIRGHA_ROOT ? resolve(process.env.DIRGHA_ROOT) : DEFAULT_ROOT;
}

function wasmPath() {
  return process.env.DIRGHA_GATE_WASM
    ? resolve(process.env.DIRGHA_GATE_WASM)
    : resolve(repoRoot(), "extensions", "firefox-mv3", "lokahi_gate.wasm");
}

function loadGate() {
  try {
    const path = wasmPath();
    if (!existsSync(path)) return { wasm: null, path, error: "wasm_missing" };
    const bytes = readFileSync(path);
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {});
    const wasm = inst.exports;
    if (!wasm || typeof wasm.lokahi_c_abi_evaluate_utf8 !== "function" || !wasm.memory) {
      return { wasm: null, path, error: "wasm_exports_missing" };
    }
    return { wasm, path, error: null, bytes };
  } catch (err) {
    return { wasm: null, path: wasmPath(), error: err instanceof Error ? err.message : String(err) };
  }
}

const GATE = loadGate();

/** Exact port of evaluateLokahiGateSync (src/safety/policy.ts). */
function evaluateGate(payload, isS2Critical) {
  try {
    const wasm = GATE.wasm;
    if (!wasm || typeof wasm.lokahi_c_abi_evaluate_utf8 !== "function" || !wasm.memory) {
      return { allowed: false, reason: "lokahi_gate_unavailable" };
    }
    const encoded = new TextEncoder().encode(payload);
    const allocator = wasm.lokahi_alloc ?? wasm.alloc ?? wasm.malloc;
    if (typeof allocator !== "function") {
      return { allowed: false, reason: "lokahi_gate_allocator_unavailable" };
    }
    const pointer = allocator(encoded.length);
    if (!Number.isInteger(pointer) || pointer < 0 || pointer + encoded.length > wasm.memory.buffer.byteLength) {
      return { allowed: false, reason: "lokahi_gate_memory_unavailable" };
    }
    try {
      new Uint8Array(wasm.memory.buffer, pointer, encoded.length).set(encoded);
      const verdict = wasm.lokahi_c_abi_evaluate_utf8(pointer, encoded.length, isS2Critical ? 1 : 0);
      if (verdict === 1) return { allowed: true, reason: "lokahi_gate_allow" };
      if (verdict === 0) return { allowed: false, reason: "lokahi_gate_denied" };
      return { allowed: false, reason: "lokahi_gate_unavailable" };
    } finally {
      if (typeof wasm.lokahi_free === "function") {
        try {
          wasm.lokahi_free(pointer, encoded.length);
        } catch {
          // ignore free errors
        }
      }
    }
  } catch {
    return { allowed: false, reason: "lokahi_gate_unavailable" };
  }
}

// --- Port of extractToolIntent (src/safety/lokahi-runtime.ts) --------------

const READ_TOOLS = new Set([
  "fs_read",
  "fs_ls",
  "search_grep",
  "search_glob",
  "kb_search",
  "graph_neighbors",
  "graph_traverse",
  "db_workspace_info",
  "lsp_definition",
  "lsp_references",
  "lsp_hover",
  "lsp_symbols",
  "qmd",
]);

const SAVVY_READ_TOOLS = new Set(["savvy_observe", "savvy_decide", "savvy_plan", "savvy_stop"]);
const SAVVY_EXEC_TOOLS = new Set(["savvy_act", "savvy_replay"]);
const WRITE_TOOLS = new Set(["fs_write", "fs_edit", "transactional_write"]);
const NETWORK_TOOLS = new Set(["browser", "github", "gpu_compute", "image_generate", "video_generate", "audio_generate"]);

function asRecord(input) {
  return typeof input === "object" && input !== null ? input : {};
}

function firstString(rec, keys) {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return val;
  }
  return undefined;
}

function extractGateRequest(toolName, rawInput, cwd) {
  const input = asRecord(rawInput);
  const name = String(toolName ?? "");

  if (name === "shell") {
    const command = firstString(input, ["command", "cmd"]) ?? "";
    const isDestructive =
      /\b(rm\s+-[a-z]*r[a-z]*|mkfs\.|dd\s+if=|sudo\s+|chmod\s+-R\s+777|git\s+push\s+--force|kubectl\s+delete)\b/i.test(
        command,
      );
    return { tool: name, action: "exec", target: command || cwd, isS2Critical: isDestructive };
  }

  if (READ_TOOLS.has(name)) {
    const target =
      firstString(input, ["path", "filePath", "file", "dir", "directory", "pattern", "query"]) ?? cwd;
    return { tool: name, action: "read", target, isS2Critical: false };
  }

  if (WRITE_TOOLS.has(name)) {
    const target = firstString(input, ["path", "filePath", "file", "target"]) ?? cwd;
    return { tool: name, action: "write", target, isS2Critical: false };
  }

  if (name === "browser") {
    const target = firstString(input, ["url", "href", "endpoint", "selector", "action"]) ?? JSON.stringify(input);
    return { tool: name, action: "network", target, isS2Critical: false };
  }

  if (name === "gpu_compute") {
    const actionName = firstString(input, ["action", "op"]) ?? "list";
    const isProvision = actionName === "provision" || actionName === "launch";
    return { tool: name, action: "network", target: JSON.stringify(input), isS2Critical: isProvision };
  }

  if (name === "git") {
    const args = Array.isArray(input.args)
      ? input.args.map(String).join(" ")
      : firstString(input, ["command", "subcommand", "args"]) ?? "";
    const target = `git ${args}`.trim();
    const isS2 = /(--force|\bpush\b.*\bmain\b|\breset\s+--hard\b)/i.test(target);
    return { tool: name, action: "exec", target, isS2Critical: isS2 };
  }

  if (NETWORK_TOOLS.has(name)) {
    const target = firstString(input, ["url", "endpoint", "repo", "prompt"]) ?? JSON.stringify(input);
    return { tool: name, action: "network", target, isS2Critical: false };
  }

  if (SAVVY_READ_TOOLS.has(name)) {
    return { tool: name, action: "read", target: cwd, isS2Critical: false };
  }

  if (SAVVY_EXEC_TOOLS.has(name)) {
    const target =
      firstString(input, ["target", "workflow_id", "command"]) ??
      (Object.keys(input).length > 0 ? JSON.stringify(input) : cwd);
    return { tool: name, action: "exec", target, isS2Critical: false };
  }

  const fallbackTarget =
    firstString(input, ["command", "path", "filePath", "url", "target"]) ??
    (Object.keys(input).length > 0 ? JSON.stringify(input) : cwd);
  return { tool: name, action: "exec", target: fallbackTarget, isS2Critical: false };
}

function handleRequest(req) {
  const id = req && typeof req === "object" ? req.id : undefined;
  const base = { id: id ?? null };
  try {
    if (!req || typeof req !== "object") {
      return { ...base, allowed: false, reason: "lokahi_gate_unavailable", error: "invalid_request" };
    }
    if (typeof req.payload === "string") {
      const isS2 = Boolean(req.is_s2_critical);
      const gate = evaluateGate(req.payload, isS2);
      return { ...base, ...gate, payload: req.payload, is_s2_critical: isS2 };
    }
    const cwd = typeof req.cwd === "string" && req.cwd.length > 0 ? req.cwd : "/tmp";
    const extracted = extractGateRequest(req.tool, req.args ?? {}, cwd);
    const gate = evaluateGate(extracted.target, extracted.isS2Critical);
    return {
      ...base,
      ...gate,
      tool: extracted.tool,
      action: extracted.action,
      payload: extracted.target,
      is_s2_critical: extracted.isS2Critical,
    };
  } catch {
    return { ...base, allowed: false, reason: "lokahi_gate_unavailable", error: "bridge_exception" };
  }
}

function printMeta() {
  const bytes = GATE.bytes ?? (existsSync(wasmPath()) ? readFileSync(wasmPath()) : null);
  const sha256 = bytes ? createHash("sha256").update(bytes).digest("hex") : null;
  const wasm = GATE.wasm;
  const exportsList = wasm ? Object.keys(wasm).sort() : [];
  console.log(
    JSON.stringify(
      {
        wasm_path: GATE.path,
        wasm_sha256: sha256,
        loaded: Boolean(wasm),
        error: GATE.error,
        exports: exportsList,
        node_version: process.version,
      },
      null,
      2,
    ),
  );
}

function runSingle(argv) {
  const idx = argv.indexOf("--eval");
  if (idx === -1 || idx + 1 >= argv.length) return false;
  const payload = argv[idx + 1];
  const isS2 = argv.includes("--s2");
  const result = handleRequest({ payload, is_s2_critical: isS2 });
  console.log(JSON.stringify(result));
  return true;
}

function runServer() {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let req;
      try {
        req = JSON.parse(line);
      } catch {
        req = null;
      }
      const result = handleRequest(req);
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
  });
  process.stdin.on("end", () => {
    const line = buffer.trim();
    if (line) {
      let req;
      try {
        req = JSON.parse(line);
      } catch {
        req = null;
      }
      process.stdout.write(`${JSON.stringify(handleRequest(req))}\n`);
    }
  });
  process.stdin.resume();
}

const argv = process.argv.slice(2);
if (argv.includes("--wasm-sha256")) {
  printMeta();
} else if (!runSingle(argv)) {
  runServer();
}
