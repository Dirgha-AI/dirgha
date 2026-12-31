#!/usr/bin/env node
// Deterministic, zero-cost contract/hardening suite for Dirgha CLI.
//
// Runs the CLI against a local mock OpenAI-compatible SSE server (loopback,
// no model spend) and asserts the SANC-640 long-horizon regressions:
//   1. cold-start     — a fresh HOME completes a task and persists its session
//   2. long-horizon   — 60 tool turns complete; session is ordered, no dupes
//   3. resume         — resuming a session does not duplicate persisted turns
//   4. timeout-retry  — a provider timeout is retried, not reported as aborted
//   5. stall-retry    — a stalled stream is retried, not fatal
//   6. append-race    — concurrent session appends land in call order
//
// Usage:
//   node tools/agent-bench/hardening.mjs [--bin "node bin/dirgha.mjs"] \
//     [--out results/hardening.json] [--receipts receipts/] [--only cold,long]
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectSession, sha256 } from "./contract.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");

function parseArgs(argv) {
  const args = { bin: `node ${path.join(REPO, "bin", "dirgha.mjs")}`, out: path.join(HERE, "results", "hardening.json"), only: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--bin") args.bin = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--receipts") args.receiptsDir = argv[++i];
    else if (a === "--only") args.only = argv[++i].split(",");
    else if (a === "--stall-seconds") args.stallSeconds = Number(argv[++i]);
  }
  return args;
}

const sse = (res, payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
const chunk = (delta, finish = null) => ({
  id: "chatcmpl-mock",
  object: "chat.completion.chunk",
  created: 0,
  model: "mock",
  choices: [{ index: 0, delta, finish_reason: finish }],
});
const usage = (inputTokens = 12, outputTokens = 6) => ({
  id: "chatcmpl-mock",
  object: "chat.completion.chunk",
  created: 0,
  model: "mock",
  choices: [],
  usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
});

function sendText(res, text) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  sse(res, chunk({ role: "assistant", content: text }));
  sse(res, chunk({}, "stop"));
  sse(res, usage());
  res.write("data: [DONE]\n\n");
  res.end();
}

function sendToolCall(res, id, name, input) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  sse(res, chunk({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } }] }));
  sse(res, chunk({}, "tool_calls"));
  sse(res, usage());
  res.write("data: [DONE]\n\n");
  res.end();
}

function startMock(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method !== "POST" || !req.url.includes("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          /* ignore */
        }
        handler({ req, res, body, requestNumber: server.requestCount += 1 });
      });
    });
    server.requestCount = 0;
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, port, url: `http://127.0.0.1:${port}/v1` });
    });
  });
}

function runCli({ bin, args, cwd, env, timeoutSec = 120 }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const [cmd, ...pre] = bin.includes(" ") ? bin.split(/\s+/) : [bin];
    const child = spawn(cmd, [...pre, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let timedOut = false;
    let firstEventMs = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutSec * 1000);
    child.stdout.on("data", (b) => {
      if (firstEventMs === null) firstEventMs = Date.now() - started;
      out += b.toString("utf8");
    });
    child.stderr.on("data", (b) => (err += b.toString("utf8")));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, err, timedOut, firstEventMs, wallSeconds: (Date.now() - started) / 1000 });
    });
  });
}

function parseEvents(stdout) {
  const events = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* non-JSON line */
    }
  }
  const runEnd = events.find((e) => e.type === "run_end")?.data ?? null;
  const turns = events.filter((e) => e.type === "turn_end").length;
  const errors = events.filter((e) => e.type === "error").map((e) => e.data?.message);
  const text = events.filter((e) => e.type === "text_delta").map((e) => e.data?.delta ?? "").join("");
  return { events, runEnd, turns, errors, text };
}

function baseEnv(home, baseUrl, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    DEEPSEEK_API_KEY: "mock-local-key",
    DEEPSEEK_BASE_URL: baseUrl,
    NO_COLOR: "1",
    DIRGHA_NO_UPDATE_CHECK: "1",
    ...extra,
  };
}

async function scenarioCold(args, work) {
  const dir = path.join(work, "cold");
  const home = path.join(dir, "home");
  const ws = path.join(dir, "ws");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  let requests = 0;
  const mock = await startMock(({ res }) => {
    requests += 1;
    if (requests === 1) sendToolCall(res, "call_1", "fs_write", { path: "ok.txt", content: "ok" });
    else sendText(res, "done");
  });
  try {
    const proc = await runCli({
      bin: args.bin,
      args: ["run", "Write ok.txt containing ok", "--output-format", "stream-json", "--cwd", ws, "--max-turns", "4", "-m", "deepseek/mock"],
      cwd: ws,
      env: baseEnv(home, mock.url),
      timeoutSec: 90,
    });
    const parsed = parseEvents(proc.out);
    const sessionFile = parsed.runEnd?.sessionId ? path.join(home, ".dirgha", "sessions", `${parsed.runEnd.sessionId}.jsonl`) : null;
    const session = inspectSession(sessionFile);
    const ok = proc.code === 0 && fs.existsSync(path.join(ws, "ok.txt")) && (session?.messages ?? 0) >= 2 && proc.firstEventMs !== null;
    return {
      scenario: "cold-start",
      pass: ok,
      reason: ok ? `cold start ok; first event ${proc.firstEventMs}ms; ${session?.messages ?? 0} messages` : `exit=${proc.code} file=${fs.existsSync(path.join(ws, "ok.txt"))} messages=${session?.messages ?? 0}`,
      wall_s: Number(proc.wallSeconds.toFixed(1)),
      first_event_ms: proc.firstEventMs,
      exit_code: proc.code,
      session,
    };
  } finally {
    mock.server.close();
  }
}

async function scenarioLongHorizon(args, work) {
  const dir = path.join(work, "long");
  const home = path.join(dir, "home");
  const ws = path.join(dir, "ws");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  const STEPS = 60;
  let requests = 0;
  const mock = await startMock(({ res }) => {
    requests += 1;
    if (requests <= STEPS) {
      sendToolCall(res, `call_${requests}`, "fs_write", { path: `steps/s${String(requests).padStart(2, "0")}.txt`, content: `step ${requests}` });
    } else sendText(res, "all steps written");
  });
  try {
    const proc = await runCli({
      bin: args.bin,
      args: ["run", "Write sixty step files", "--output-format", "stream-json", "--cwd", ws, "--max-turns", "70", "-m", "deepseek/mock"],
      cwd: ws,
      env: baseEnv(home, mock.url),
      timeoutSec: 180,
    });
    const parsed = parseEvents(proc.out);
    const sessionFile = parsed.runEnd?.sessionId ? path.join(home, ".dirgha", "sessions", `${parsed.runEnd.sessionId}.jsonl`) : null;
    const session = inspectSession(sessionFile);
    const stepsOk = fs.existsSync(path.join(ws, "steps", "s60.txt"));
    const ok =
      proc.code === 0 &&
      stepsOk &&
      (parsed.turns >= STEPS || (parsed.runEnd?.turns ?? 0) >= STEPS) &&
      (session?.duplicateConsecutive ?? 0) === 0 &&
      (session?.orderViolations ?? 0) === 0;
    return {
      scenario: "long-horizon-60",
      pass: ok,
      reason: ok
        ? `${parsed.turns} turns; session ${session?.messages} messages, 0 duplicates, order ok`
        : `exit=${proc.code} steps=${stepsOk} turns=${parsed.turns} dup=${session?.duplicateConsecutive} order=${session?.orderViolations} errors=${parsed.errors.join("; ").slice(0, 120)}`,
      wall_s: Number(proc.wallSeconds.toFixed(1)),
      exit_code: proc.code,
      turns: parsed.turns,
      session,
    };
  } finally {
    mock.server.close();
  }
}

async function scenarioResume(args, work) {
  const dir = path.join(work, "resume");
  const home = path.join(dir, "home");
  const ws = path.join(dir, "ws");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  let phase = 1;
  let requests = 0;
  let resumedRequests = 0;
  const mock = await startMock(({ res }) => {
    if (phase === 1) {
      requests += 1;
      if (requests <= 2) sendToolCall(res, `call_${requests}`, "fs_write", { path: `p${requests}.txt`, content: `p${requests}` });
      else sendText(res, "phase one done");
    } else {
      resumedRequests += 1;
      sendText(res, "resumed finished");
    }
  });
  try {
    const first = await runCli({
      bin: args.bin,
      args: ["run", "Write two files", "--output-format", "stream-json", "--cwd", ws, "--max-turns", "6", "-m", "deepseek/mock"],
      cwd: ws,
      env: baseEnv(home, mock.url),
      timeoutSec: 90,
    });
    const parsed = parseEvents(first.out);
    const sessionId = parsed.runEnd?.sessionId;
    const sessionFile = sessionId ? path.join(home, ".dirgha", "sessions", `${sessionId}.jsonl`) : null;
    const before = inspectSession(sessionFile);
    phase = 2;
    let second = { code: 99, out: "" };
    if (sessionId) {
      second = await runCli({
        bin: args.bin,
        args: ["resume", sessionId, "Continue and write p3", "--json", "--max-turns", "4", "-m", "deepseek/mock"],
        cwd: ws,
        env: baseEnv(home, mock.url),
        timeoutSec: 90,
      });
    }
    const after = inspectSession(sessionFile);
    const grew = (after?.messages ?? 0) > (before?.messages ?? 0);
    const ok =
      first.code === 0 &&
      second.code === 0 &&
      grew &&
      (after?.duplicateGlobal ?? 0) === 0 &&
      (after?.duplicateConsecutive ?? 0) === 0 &&
      (after?.orderViolations ?? 0) === 0;
    return {
      scenario: "resume-no-duplicate",
      pass: ok,
      reason: ok
        ? `resumed session grew ${before?.messages}→${after?.messages} messages, no duplicates`
        : `first=${first.code} resume=${second.code} grew=${grew} dup=${after?.duplicateGlobal} order=${after?.orderViolations} before=${before?.messages} after=${after?.messages}`,
      wall_s: Number(((first.wallSeconds ?? 0) + (second.wallSeconds ?? 0)).toFixed(1)),
      exit_code: second.code,
      session: after,
    };
  } finally {
    mock.server.close();
  }
}

async function scenarioTimeoutRetry(args, work) {
  const dir = path.join(work, "timeout");
  const home = path.join(dir, "home");
  const ws = path.join(dir, "ws");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  let requests = 0;
  const mock = await startMock(({ res }) => {
    requests += 1;
    if (requests === 1) {
      // Never answer the first attempt: the provider timeout must fire and
      // the loop must retry instead of labelling the run "aborted".
      return;
    }
    sendText(res, "recovered after timeout");
  });
  try {
    const proc = await runCli({
      bin: args.bin,
      args: ["run", "Say hi", "--output-format", "stream-json", "--cwd", ws, "--max-turns", "3", "--provider-timeout-ms", "1200", "-m", "deepseek/mock"],
      cwd: ws,
      env: baseEnv(home, mock.url),
      timeoutSec: 60,
    });
    const parsed = parseEvents(proc.out);
    const ok = proc.code === 0 && parsed.runEnd?.status === "ok" && parsed.runEnd?.stopReason !== "aborted" && requests >= 2;
    return {
      scenario: "timeout-retry-not-aborted",
      pass: ok,
      reason: ok
        ? `retried after timeout (${requests} attempts), status ok`
        : `exit=${proc.code} status=${parsed.runEnd?.status} stop=${parsed.runEnd?.stopReason} attempts=${requests} errors=${(parsed.errors ?? []).join(";").slice(0, 200)}`,
      wall_s: Number(proc.wallSeconds.toFixed(1)),
      exit_code: proc.code,
      attempts: requests,
    };
  } finally {
    mock.server.close();
  }
}

async function scenarioStallRetry(args, work) {
  const dir = path.join(work, "stall");
  const home = path.join(dir, "home");
  const ws = path.join(dir, "ws");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  let requests = 0;
  const stallMs = (args.stallSeconds ?? 32) * 1000;
  const mock = await startMock(({ res }) => {
    requests += 1;
    if (requests === 1) {
      // Send headers and one chunk, then go silent for longer than the stall
      // timeout: this is the byte-stall path, not a slow connect.
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      sse(res, chunk({ role: "assistant", content: "partial" }));
      setTimeout(() => {
        sse(res, chunk({}, "stop"));
        res.write("data: [DONE]\n\n");
        res.end();
      }, stallMs);
      return;
    }
    sendText(res, "recovered after stall");
  });
  try {
    const proc = await runCli({
      bin: args.bin,
      args: ["run", "Say hi", "--output-format", "stream-json", "--cwd", ws, "--max-turns", "3", "-m", "deepseek/mock"],
      cwd: ws,
      env: baseEnv(home, mock.url),
      timeoutSec: 120,
    });
    const parsed = parseEvents(proc.out);
    const ok = proc.code === 0 && parsed.runEnd?.status === "ok" && parsed.runEnd?.stopReason !== "aborted" && requests >= 2;
    return {
      scenario: "stall-retry-not-fatal",
      pass: ok,
      reason: ok
        ? `retried after stall (${requests} attempts), status ok`
        : `exit=${proc.code} status=${parsed.runEnd?.status} stop=${parsed.runEnd?.stopReason} attempts=${requests}`,
      wall_s: Number(proc.wallSeconds.toFixed(1)),
      exit_code: proc.code,
      attempts: requests,
    };
  } finally {
    mock.server.close();
  }
}

async function scenarioAppendRace(args, work) {
  const dir = path.join(work, "append-race");
  const home = path.join(dir, "home");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  const script = path.join(dir, "race.mjs");
  fs.mkdirSync(dir, { recursive: true });
  const sessionModule = path.join(REPO, "dist", "context", "session.js");
  fs.writeFileSync(
    script,
    `import { createSessionStore } from ${JSON.stringify(sessionModule)};
const store = createSessionStore();
const session = await store.create("race-test");
const N = 60;
await Promise.all(Array.from({ length: N }, (_, i) =>
  session.append({ type: "message", ts: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "m" + i }] } })
));
const msgs = await session.messages();
const order = msgs.map((m) => Array.isArray(m.content) ? m.content.map((p) => p.text ?? "").join("") : String(m.content));
let inOrder = true;
for (let i = 0; i < N; i += 1) if (order[i] !== "m" + i) { inOrder = false; break; }
console.log(JSON.stringify({ count: msgs.length, inOrder, first: order[0], last: order[order.length - 1] }));
`,
  );
  const proc = await new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, HOME: home }, cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    child.on("close", (code) => resolve({ code, out, err }));
  });
  let result = null;
  try {
    result = JSON.parse(proc.out.trim().split("\n").pop());
  } catch {
    /* handled below */
  }
  const ok = proc.code === 0 && result?.count === 60 && result?.inOrder === true;
  return {
    scenario: "session-append-order",
    pass: ok,
    reason: ok ? "60 concurrent appends persisted in call order" : `exit=${proc.code} result=${JSON.stringify(result)} err=${proc.err.slice(0, 120)}`,
    wall_s: 0,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(path.join(REPO, "dist", "context", "session.js"))) {
    console.error("dist/ is missing — run `npm run build` first");
    process.exit(2);
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "dirgha-hardening-"));
  const all = [
    ["cold", scenarioCold],
    ["long", scenarioLongHorizon],
    ["resume", scenarioResume],
    ["timeout", scenarioTimeoutRetry],
    ["stall", scenarioStallRetry],
    ["append", scenarioAppendRace],
  ];
  const selected = args.only ? all.filter(([name]) => args.only.includes(name)) : all;
  const results = [];
  for (const [name, fn] of selected) {
    const r = await fn(args, work);
    r.timestamp = new Date().toISOString();
    r.run_id = sha256(`${Date.now()}|${name}`).slice(0, 16);
    results.push(r);
    console.error(`[hardening] ${r.scenario}: ${r.pass ? "PASS" : "FAIL"} ${r.reason}`);
  }
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  const payload = {
    generated: new Date().toISOString(),
    bin: args.bin,
    suite: "agent-bench/hardening",
    passed: results.filter((r) => r.pass).length,
    total: results.length,
    results,
  };
  fs.writeFileSync(args.out, `${JSON.stringify(payload, null, 2)}\n`);
  if (args.receiptsDir) {
    fs.mkdirSync(args.receiptsDir, { recursive: true });
    for (const r of results) {
      const receipt = {
        run_id: r.run_id,
        ts: r.timestamp,
        kind: "agent-bench/hardening",
        scenario: r.scenario,
        pass: r.pass,
        reason: r.reason,
        wall_s: r.wall_s,
        receipt_sha256: sha256(JSON.stringify(r)),
      };
      fs.writeFileSync(path.join(args.receiptsDir, `hardening-${r.run_id}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
    }
  }
  fs.rmSync(work, { recursive: true, force: true });
  process.exit(results.every((r) => r.pass) ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
