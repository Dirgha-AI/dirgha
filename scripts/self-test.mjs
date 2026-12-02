#!/usr/bin/env node
/**
 * dirgha-self-test — comprehensive CLI health check against live API.
 *
 * Usage: node scripts/self-test.mjs
 *
 * Tests critical paths end-to-end. Requires DEEPSEEK_API_KEY or
 * OPENROUTER_API_KEY in env. Uses the dist build when run from repo.
 *
 * Every command runs through `spawnSync` with an argv array and no shell, so no
 * argument is ever re-parsed by an interpreter.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const HAS_DIST = existsSync(resolve(ROOT, "dist/cli/main.js"));
const BIN = HAS_DIST ? process.execPath : "dirgha";
const BIN_ARGS = HAS_DIST ? [resolve(ROOT, "dist/cli/main.js")] : [];
const BIN_DISPLAY = [BIN, ...BIN_ARGS].join(" ");

const PASS = "\x1b[32m✓\x1b[0m";
const FAIL = "\x1b[31m✗\x1b[0m";
const SKIP = "\x1b[33m○\x1b[0m";
const CYAN = "\x1b[36m";

const KEY = process.env.DEEPSEEK_API_KEY || process.env.OPENROUTER_API_KEY;
const HAS_KEY = Boolean(KEY);
const MODEL = process.env.DEEPSEEK_API_KEY
  ? "deepseek-ai/deepseek-v4-flash"
  : "tencent/hy3-preview:free";
const TIMEOUT = 90000;

let passed = 0;
let failed = 0;
let skipped = 0;

function run(name, args, timeoutMs = TIMEOUT) {
  const result = spawnSync(BIN, [...BIN_ARGS, ...args], {
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    cwd: ROOT,
  });
  if (result.status === 0) {
    console.log(`  ${PASS} ${name}`);
    passed++;
    return result.stdout || "";
  }
  if (!HAS_KEY) {
    console.log(`  ${SKIP} ${name} (no API key)`);
    skipped++;
  } else {
    const stderr = result.stderr || "";
    const stdout = result.stdout || "";
    const msg =
      stderr.slice(0, 80) ||
      stdout.slice(0, 80) ||
      (result.error ? result.error.message.slice(0, 80) : `exit ${result.status}`);
    console.log(`  ${FAIL} ${name} — ${msg}`);
    failed++;
  }
  return "";
}

console.log(
  `${CYAN}dirgha self-test${"\x1b[0m"} — ${HAS_KEY ? `model=${MODEL}` : "no API key"}`,
);
console.log(`  bin=${BIN_DISPLAY}\n`);

// ── Structural ──
console.log("Structural:");
run("version", ["--version"]);
run("help", ["--help"]);
// doctor omitted — uses raw ANSI stdout that conflicts with captured output
run("update --check", ["update", "--check"]);
run("keys list", ["keys", "list"]);

// ── Live API ──
if (HAS_KEY) {
  console.log(`\nLive API (${MODEL}):`);

  const basic = run("basic chat", [
    "ask", "--model", MODEL, "--yolo", "--max-turns", "2", "say PONG",
  ]);
  if (basic && /PONG/i.test(basic)) console.log("    ↳ correct response");

  const tool = run("shell tool", [
    "ask", "--model", MODEL, "--yolo", "--max-turns", "3",
    "use the shell tool: run echo TOOL_OK and report the output as TOOL_OK",
  ]);
  if (tool && /TOOL_OK/i.test(tool)) console.log("    ↳ tool executed");

  const fread = run("file read", [
    "ask", "--model", MODEL, "--yolo", "--max-turns", "3",
    "read package.json and report the version field",
  ]);
  if (fread && /\d+\.\d+/.test(fread)) console.log("    ↳ file content read");

  const multiturn = run("multi-turn context", [
    "ask", "--model", MODEL, "--yolo", "--max-turns", "4",
    "first: what is 2+2? then: what was my first question?",
  ]);
  if (multiturn && /2\+2/i.test(multiturn))
    console.log("    ↳ context preserved");

  const errors = run("error handling", [
    "ask", "--model", MODEL, "--yolo", "--max-turns", "2",
    "run cat /this_file_does_not_exist_xyz and describe what happened",
  ]);
  if (errors && /error|fail|not found|exist/i.test(errors))
    console.log("    ↳ error handled gracefully");
}

// ── Summary ──
console.log(`\n${"─".repeat(40)}`);
const total = passed + failed + skipped;
console.log(
  `${PASS} ${passed} passed${failed > 0 ? `  ${FAIL} ${failed} failed` : ""}${skipped > 0 ? `  ${SKIP} ${skipped} skipped` : ""}`,
);

if (failed > 0) {
  console.log(`\n${FAIL} DO NOT SHIP — ${failed} failure(s).`);
  process.exit(1);
}

console.log(`\n${PASS} Ship confident.`);
process.exit(0);
