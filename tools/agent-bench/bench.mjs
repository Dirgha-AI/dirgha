#!/usr/bin/env node
// agent-bench: run a deterministic task suite through the Dirgha CLI headless
// surface across model arms and grade every run with a machine-checkable oracle.
//
// Usage:
//   node tools/agent-bench/bench.mjs --out results/cli.jsonl --summary results/summary.md \
//     [--tasks id,id] [--arms arms.json] [--repeat 1] [--timeout 300] [--runs-dir dir]
//     [--units shard.jsonl] [--receipts receipts/] [--bin path/to/dirgha]
//
// Model keys are read from the environment (OPENROUTER_API_KEY, DEEPSEEK_API_KEY);
// never pass keys on the command line or store them in the repo.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { grade } from "./grade.mjs";
import {
  binaryInfo,
  canonicalJSON,
  fileSha,
  inspectSession,
  makeReceipt,
  runCost,
  sessionPathFor,
  sha256,
} from "./contract.mjs";
import { summarize, scoreboard } from "./summarize.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ARMS = path.join(HERE, "arms.json");
const DEFAULT_TASKS = path.join(HERE, "tasks.jsonl");

function parseArgs(argv) {
  const args = { repeat: 1, timeout: 300, runsDir: path.join(os.homedir(), ".capy", "work", "agent-bench-runs") };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--out") args.out = argv[++i];
    else if (a === "--summary") args.summary = argv[++i];
    else if (a === "--scoreboard") args.scoreboard = argv[++i];
    else if (a === "--tasks") args.tasks = argv[++i].split(",").filter(Boolean);
    else if (a === "--arms") args.arms = argv[++i];
    else if (a === "--tasks-file") args.tasksFile = argv[++i];
    else if (a === "--units") args.units = argv[++i];
    else if (a === "--receipts") args.receiptsDir = argv[++i];
    else if (a === "--repeat") args.repeat = Number(argv[++i]);
    else if (a === "--timeout") args.timeout = Number(argv[++i]);
    else if (a === "--runs-dir") args.runsDir = argv[++i];
    else if (a === "--bin") args.bin = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 14).join("\n"));
      process.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
  }
  if (!args.out) throw new Error("--out <jsonl> is required");
  return args;
}

const readJsonl = (file) =>
  fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));

function materialize(task, dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(task.files ?? {})) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function armEnv(arm, homeDir) {
  const env = { ...process.env, HOME: homeDir };
  for (const [k, v] of Object.entries(arm.env ?? {})) env[k] = v;
  if (arm.provider === "openrouter" && !env.OPENROUTER_API_KEY) {
    throw new Error("OPENROUTER_API_KEY is required for openrouter arms");
  }
  if (arm.provider === "deepseek-compat" && !env.DEEPSEEK_API_KEY) {
    throw new Error("DEEPSEEK_API_KEY is required for deepseek-compat arms");
  }
  return env;
}

function runCli({ bin, task, arm, ws, homeDir, streamFile, errFile, timeoutSec, env }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = [
      "run",
      task.prompt,
      "--output-format", "stream-json",
      "--cwd", ws,
      "--max-turns", String(task.max_turns ?? 14),
      "-m", arm.model,
      ...(task.cli_args ?? []),
    ];
    const [cmd, ...pre] = bin.includes(" ") ? bin.split(/\s+/) : [bin];
    const child = spawn(cmd, [...pre, ...args], { env, cwd: ws, stdio: ["ignore", "pipe", "pipe"] });
    const outFd = fs.openSync(streamFile, "w");
    const errFd = fs.openSync(errFile, "w");
    let timedOut = false;
    let firstEventMs = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutSec * 1000);
    child.stdout.on("data", (b) => {
      if (firstEventMs === null) firstEventMs = Date.now() - started;
      fs.writeSync(outFd, b);
    });
    child.stderr.on("data", (b) => fs.writeSync(errFd, b));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      fs.closeSync(outFd);
      fs.closeSync(errFd);
      resolve({ code, signal, timedOut, firstEventMs, wallSeconds: (Date.now() - started) / 1000 });
    });
  });
}

function parseStream(file) {
  const stats = {
    turns: 0, toolCalls: 0, toolErrors: 0, toolErrorNames: [], inputTokens: 0, outputTokens: 0, cachedTokens: 0,
    status: null, stopReason: null, exitCode: null, finalText: "", parseErrors: 0, eventTypes: {}, sessionId: null,
    errorMessage: null,
  };
  const toolNames = new Map();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      stats.parseErrors += 1;
      continue;
    }
    stats.eventTypes[ev.type] = (stats.eventTypes[ev.type] ?? 0) + 1;
    const d = ev.data ?? {};
    if (ev.type === "turn_end") {
      stats.turns += 1;
      if (d.stopReason) stats.stopReason = d.stopReason;
    } else if (ev.type === "tool_start") {
      stats.toolCalls += 1;
      if (d.id && d.name) toolNames.set(d.id, d.name);
    } else if (ev.type === "tool_end" && (d.isError === true || /^Error:|isError":\s*true/.test(String(d.output ?? "")))) {
      stats.toolErrors += 1;
      const name = d.name ?? d.tool ?? toolNames.get(d.id) ?? "unknown";
      if (!stats.toolErrorNames.includes(name)) stats.toolErrorNames.push(name);
    } else if (ev.type === "usage") {
      stats.inputTokens += Number(d.inputTokens ?? 0);
      stats.outputTokens += Number(d.outputTokens ?? 0);
      stats.cachedTokens += Number(d.cachedTokens ?? 0);
    } else if (ev.type === "text_delta") stats.finalText += String(d.delta ?? "");
    else if (ev.type === "error") stats.errorMessage = d.message ?? null;
    else if (ev.type === "run_end") {
      stats.status = d.status ?? null;
      stats.stopReason = d.stopReason ?? stats.stopReason;
      stats.exitCode = d.exitCode ?? null;
      stats.sessionId = d.sessionId ?? null;
      if (typeof d.turns === "number") stats.turns = d.turns;
      if (d.usage) {
        stats.inputTokens = Math.max(stats.inputTokens, Number(d.usage.inputTokens ?? 0));
        stats.outputTokens = Math.max(stats.outputTokens, Number(d.usage.outputTokens ?? 0));
        stats.cachedTokens = Math.max(stats.cachedTokens, Number(d.usage.cachedTokens ?? 0));
      }
    }
  }
  return stats;
}

function failureCategory(row) {
  if (row.timeout) return "timeout";
  if (row.crash) return "crash";
  if (row.stop_reason === "aborted" && !row.pass) return "provider_aborted";
  if (row.exit_code === 75 || row.stop_reason === "max_turns") return "max_turns_exit75";
  if (row.exit_code !== 0) return `exit_${row.exit_code}`;
  if (row.pass) {
    if ((row.session_duplicate_pairs ?? 0) > 0) return "session_duplicate_persistence";
    if ((row.session_order_violations ?? 0) > 0) return "session_order_violation";
    return "pass";
  }
  if (row.status === "ok" && row.input_tokens + row.output_tokens > 0 && !row.final_text_chars && !row.pass) {
    return "empty_success";
  }
  return "oracle_fail";
}

function selectUnits(arms, tasks, args) {
  if (args.units) {
    return readJsonl(args.units).map((u) => ({
      arm: arms.find((a) => a.id === u.arm),
      task: tasks.find((t) => t.id === u.task),
      repeat: u.repeat ?? 1,
    })).filter((u) => u.arm && u.task);
  }
  const units = [];
  for (const arm of arms) {
    for (const task of tasks) {
      for (let r = 1; r <= args.repeat; r += 1) units.push({ arm, task, repeat: r });
    }
  }
  return units;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  args.bin = args.bin ?? process.env.DIRGHA_BIN ?? "dirgha";
  const allTasks = readJsonl(args.tasksFile ?? DEFAULT_TASKS);
  const tasks = args.tasks ? allTasks.filter((t) => args.tasks.includes(t.id)) : allTasks;
  if (tasks.length === 0) throw new Error("no tasks selected");
  const arms = JSON.parse(fs.readFileSync(args.arms ?? DEFAULT_ARMS, "utf8"));
  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.mkdirSync(args.runsDir, { recursive: true });
  if (args.receiptsDir) fs.mkdirSync(args.receiptsDir, { recursive: true });
  fs.writeFileSync(args.out, "");
  const units = selectUnits(arms, tasks, args);
  if (units.length === 0) throw new Error("no units selected");
  const started = Date.now();
  const binMeta = binaryInfo(args.bin);
  const configHash = sha256(canonicalJSON({
    bin: args.bin,
    tasks: tasks.map((t) => [t.id, t.max_turns ?? 14]),
    arms: arms.map((a) => [a.id, a.model, a.env ?? {}]),
    timeout: args.timeout,
  }));
  const rows = [];
  // Group by arm so one slow arm does not block the rest of the shard.
  const byArm = new Map();
  for (const u of units) {
    if (!byArm.has(u.arm.id)) byArm.set(u.arm.id, []);
    byArm.get(u.arm.id).push(u);
  }
  const armRuns = await Promise.all([...byArm.entries()].map(async ([armId, armUnits]) => {
    const arm = armUnits[0].arm;
    const out = [];
    for (const { task, repeat } of armUnits) {
      const tag = repeat > 1 ? `-r${repeat}` : "";
      const ws = path.join(args.runsDir, arm.id, `${task.id}${tag}`);
      const homeDir = path.join(args.runsDir, arm.id, `${task.id}${tag}.home`);
      const streamFile = `${ws}.stream.jsonl`;
      const errFile = `${ws}.err.log`;
      fs.mkdirSync(path.dirname(ws), { recursive: true });
      fs.rmSync(homeDir, { recursive: true, force: true });
      fs.mkdirSync(homeDir, { recursive: true });
      materialize(task, ws);
      const env = armEnv(arm, homeDir);
      const proc = await runCli({
        bin: args.bin, task, arm, ws, homeDir, streamFile, errFile, timeoutSec: task.timeout ?? args.timeout, env,
      });
      const stats = parseStream(streamFile);
      const verdict = grade(task, ws, { final_text: stats.finalText });
      const sessionFile = sessionPathFor(homeDir, stats.sessionId);
      const session = inspectSession(sessionFile);
      const usage = {
        inputTokens: stats.inputTokens,
        outputTokens: stats.outputTokens,
        cachedTokens: stats.cachedTokens,
      };
      const row = {
        run_id: sha256(`${Date.now()}|${arm.id}|${task.id}|${repeat}|${Math.random()}`).slice(0, 16),
        ts: new Date().toISOString(),
        surface: "cli",
        arm: arm.id,
        model: arm.model,
        provider: arm.provider ?? null,
        base_url: arm.env?.DEEPSEEK_BASE_URL ?? arm.env?.OPENROUTER_BASE_URL ?? null,
        task: task.id,
        kind: task.kind,
        repeat,
        pass: verdict.pass,
        reason: verdict.reason,
        exit_code: proc.code,
        signal: proc.signal,
        timeout: proc.timedOut,
        crash: proc.signal !== null && proc.signal !== "SIGKILL" ? true : proc.code !== null && proc.code >= 128,
        status: stats.status,
        stop_reason: stats.stopReason,
        error_message: stats.errorMessage,
        turns: stats.turns,
        tool_calls: stats.toolCalls,
        tool_errors: stats.toolErrors,
        tool_error_names: stats.toolErrorNames,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cached_tokens: usage.cachedTokens,
        cost_usd: runCost(usage, arm.pricing ?? { inputPerMillion: 0, outputPerMillion: 0, cachedPerMillion: 0 }),
        final_text_chars: stats.finalText.length,
        stream_parse_errors: stats.parseErrors,
        first_event_ms: proc.firstEventMs,
        wall_s: Number(proc.wallSeconds.toFixed(1)),
        bin: args.bin,
        bin_sha256: binMeta.sha256,
        config_hash: configHash,
        session_id: stats.sessionId,
        session_path: sessionFile,
        session_sha256: session?.sha256 ?? null,
        session_messages: session?.messages ?? 0,
        session_duplicate_pairs: session?.duplicateGlobal ?? 0,
        session_order_violations: session?.orderViolations ?? 0,
        stream_sha256: fileSha(streamFile),
      };
      row.failure = failureCategory(row);
      fs.appendFileSync(args.out, `${JSON.stringify(row)}\n`);
      if (args.receiptsDir) {
        const receipt = makeReceipt(row, { kind: "agent-bench/cli", version: 1 });
        fs.writeFileSync(path.join(args.receiptsDir, `${row.run_id}.json`), `${JSON.stringify(receipt, null, 2)}\n`);
      }
      out.push(row);
      console.error(
        `[${arm.id}] ${task.id}: ${row.pass ? "PASS" : "FAIL"} ${row.reason} | exit=${row.exit_code} stop=${row.stop_reason} turns=${row.turns} ${row.wall_s}s`,
      );
    }
    return out;
  }));
  for (const r of armRuns) rows.push(...r);
  const summaryFile = args.summary ?? args.out.replace(/\.jsonl$/, ".md");
  summarize(rows, summaryFile, { suite: path.basename(args.tasksFile ?? DEFAULT_TASKS) });
  if (args.scoreboard) scoreboard(rows, args.scoreboard);
  console.error(`done: ${rows.length} runs, ${rows.filter((r) => r.pass).length} pass, ${((Date.now() - started) / 1000).toFixed(0)}s`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
