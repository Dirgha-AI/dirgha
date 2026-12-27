#!/usr/bin/env node
/**
 * Smoke-test a built standalone `dirgha` executable.
 *
 * Usage: node scripts/smoke-standalone.mjs <path-to-exe> [--version <v>] [--skip-ask]
 *
 * Runs the executable the way a user would: `--version`, `doctor --json`,
 * `--self-test`, `models list`, `demo`, `mcp --help`, and — when
 * OPENROUTER_API_KEY is set — a one-shot `ask` on a free model. Every command
 * runs with a fresh DIRGHA_CLI_CACHE_DIR so the first invocation exercises
 * payload extraction, and `--version` is repeated with a PATH that has no
 * Node.js on it to prove the executable is self-contained. A provider rate
 * limit (HTTP 429 on the shared free-model quota) is reported as SKIP, not a
 * failure: the executable ran and the provider refused the request.
 *
 * Exit 0 when every check passes (or the live ask is skipped for lack of a
 * key), 1 otherwise. Apache-2.0.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const FREE_MODEL = "nvidia/nemotron-3.5-lightning:free";
const ASK_PROMPT = "Reply with the single word: pong";

function parseArgs(argv) {
  const options = { exe: null, version: null, skipAsk: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version") options.version = argv[++i];
    else if (arg === "--skip-ask") options.skipAsk = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/smoke-standalone.mjs <exe> [--version <v>] [--skip-ask]");
      process.exit(0);
    } else if (!options.exe) options.exe = resolve(arg);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.exe) throw new Error("missing <exe> path");
  if (!options.version) {
    options.version = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;
  }
  return options;
}

function run(exe, args, { env = process.env, timeout = 180_000 } = {}) {
  const result = spawnSync(exe, args, {
    encoding: "utf8",
    env,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal,
    error: result.error,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function excerpt(text, limit = 600) {
  const trimmed = String(text ?? "").trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const exe = options.exe;
  const cacheDir = mkdtempSync(join(tmpdir(), "dirgha-smoke-cache-"));
  const env = { ...process.env, DIRGHA_CLI_CACHE_DIR: cacheDir };
  const results = [];

  const check = (name, fn) => {
    try {
      const detail = fn();
      results.push({ name, ok: true, detail });
      console.log(`PASS  ${name}  ${detail}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ name, ok: false, detail: message });
      console.log(`FAIL  ${name}  ${message}`);
    }
  };

  const expect = (condition, message) => {
    if (!condition) throw new Error(message);
  };

  check("version", () => {
    const r = run(exe, ["--version"], { env });
    expect(r.status === 0, `exit ${r.status}: ${excerpt(r.stderr)}`);
    const expected = `@dirgha/code ${options.version}`;
    expect(r.stdout.trim() === expected, `got ${JSON.stringify(r.stdout.trim())}, want ${JSON.stringify(expected)}`);
    return r.stdout.trim();
  });

  check("doctor", () => {
    const r = run(exe, ["doctor", "--json"], { env });
    expect(r.status === 0, `exit ${r.status}: ${excerpt(r.stderr)}`);
    const report = parseJson(r.stdout);
    expect(report !== null, `doctor did not print JSON: ${excerpt(r.stdout)}`);
    const data = report.data ?? report;
    expect(report.ok === true, `ok=${report.ok}`);
    expect(["READY", "HEALTHY"].includes(data.status), `status=${data.status}`);
    const wasm = data.lokahi_wasm_gate ?? {};
    expect(String(wasm.lokahi_50_red_team).startsWith("50/50"), `lokahi_50_red_team=${wasm.lokahi_50_red_team}`);
    expect(wasm.c_abi_verified === true, `c_abi_verified=${wasm.c_abi_verified}`);
    return `${data.status}, lokahi ${wasm.lokahi_50_red_team}, C ABI verified`;
  });

  check("self-test", () => {
    const r = run(exe, ["--self-test"], { env });
    expect(r.status === 0, `exit ${r.status}: ${excerpt(r.stderr)}`);
    const report = parseJson(r.stdout);
    expect(report !== null, `--self-test did not print JSON: ${excerpt(r.stdout)}`);
    expect(report.status === "PASS", `status=${report.status}`);
    expect(report.lokahi_50_red_team === "50/50 PASS", `lokahi_50_red_team=${report.lokahi_50_red_team}`);
    expect(report.c_abi_verified === true, `c_abi_verified=${report.c_abi_verified}`);
    return `${report.status}, ${report.lokahi_50_red_team}`;
  });

  check("models-list", () => {
    const r = run(exe, ["models", "list"], { env });
    expect(r.status === 0, `exit ${r.status}: ${excerpt(r.stderr)}`);
    expect(r.stdout.includes("Model catalogue"), `unexpected output: ${excerpt(r.stdout)}`);
    expect(r.stdout.includes("openrouter"), "openrouter provider missing from catalogue");
    return `${r.stdout.split(/\r?\n/).length} lines`;
  });

  check("demo", () => {
    const r = run(exe, ["demo"], { env });
    expect(r.status === 0, `exit ${r.status}: ${excerpt(r.stderr)}`);
    expect(r.stdout.length > 100, `unexpected output: ${excerpt(r.stdout)}`);
    return "offline proof passed";
  });

  check("mcp-help", () => {
    const r = run(exe, ["mcp", "--help"], { env });
    expect(r.status === 0, `exit ${r.status}: ${excerpt(r.stderr)}`);
    expect(r.stdout.includes("dirgha mcp serve"), `unexpected output: ${excerpt(r.stdout)}`);
    return "mcp serve help";
  });

  check("no-node-on-path", () => {
    const emptyPath = mkdtempSync(join(tmpdir(), "dirgha-empty-path-"));
    try {
      const r = run(exe, ["--version"], { env: { ...env, PATH: emptyPath, Path: emptyPath } });
      expect(r.status === 0, `exit ${r.status}: ${excerpt(r.stderr)}`);
      expect(r.stdout.trim() === `@dirgha/code ${options.version}`, `got ${JSON.stringify(r.stdout.trim())}`);
      return "runs with an empty PATH";
    } finally {
      rmSync(emptyPath, { recursive: true, force: true });
    }
  });

  if (options.skipAsk || !process.env.OPENROUTER_API_KEY) {
    console.log(
      options.skipAsk
        ? "SKIP  ask  disabled by --skip-ask"
        : "SKIP  ask  OPENROUTER_API_KEY not set",
    );
  } else {
    const r = run(
      exe,
      ["ask", ASK_PROMPT, "-m", FREE_MODEL, "--max-turns", "1", "--json"],
      { env, timeout: 240_000 },
    );
    const combined = `${r.stdout}\n${r.stderr}`;
    if (r.status !== 0 && /429|Rate limit exceeded|free-models-per-day/i.test(combined)) {
      // The shared free-model quota is an external limit, not a broken
      // executable: the CLI started, reached the provider and was refused.
      console.log("SKIP  ask  free-model rate limit (HTTP 429); the executable ran and the provider refused the request");
    } else {
      check("ask", () => {
        expect(r.status === 0, `exit ${r.status}: ${excerpt(r.stderr)} ${excerpt(r.stdout)}`);
        let answered = false;
        for (const line of r.stdout.split(/\r?\n/)) {
          if (!line.trim().startsWith("{")) continue;
          const event = parseJson(line);
          if (!event) continue;
          if (event.type === "text_delta" && /pong/i.test(String(event.delta ?? ""))) answered = true;
          if (event.type === "text" && /pong/i.test(String(event.text ?? ""))) answered = true;
        }
        expect(answered, `no pong in the streamed answer: ${excerpt(r.stdout)}`);
        return `${FREE_MODEL} answered`;
      });
    }
  }

  rmSync(cacheDir, { recursive: true, force: true });
  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) process.exit(1);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
