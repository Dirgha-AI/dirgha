#!/usr/bin/env node
// agent-bench: run a deterministic task suite through the Dirgha CLI headless
// surface across model arms and grade every run with a machine-checkable oracle.
//
// Usage:
//   node tools/agent-bench/bench.mjs --out results/cli.jsonl --summary results/summary.md \
//     [--tasks id,id] [--arms arms.json] [--repeat 1] [--timeout 300] [--runs-dir ~/.capy/work/agent-bench-runs]
//
// Model keys are read from the environment (OPENROUTER_API_KEY, DEEPSEEK_API_KEY);
// never pass keys on the command line or store them in the repo.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { grade } from "./grade.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ARMS = path.join(HERE, "arms.json");
const DEFAULT_TASKS = path.join(HERE, "tasks.jsonl");

function parseArgs(argv) {
  const args = { repeat: 1, timeout: 300, runsDir: path.join(os.homedir(), ".capy", "work", "agent-bench-runs") };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--out") args.out = argv[++i];
    else if (a === "--summary") args.summary = argv[++i];
    else if (a === "--tasks") args.tasks = argv[++i].split(",").filter(Boolean);
    else if (a === "--arms") args.arms = argv[++i];
    else if (a === "--tasks-file") args.tasksFile = argv[++i];
    else if (a === "--repeat") args.repeat = Number(argv[++i]);
    else if (a === "--timeout") args.timeout = Number(argv[++i]);
    else if (a === "--runs-dir") args.runsDir = argv[++i];
    else if (a === "--bin") args.bin = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 12).join("\n"));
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
  for (const [rel, content] of Object.entries(task.files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function armEnv(arm) {
  const env = { ...process.env };
  for (const [k, v] of Object.entries(arm.env ?? {})) env[k] = v;
  if (arm.provider === "openrouter" && !env.OPENROUTER_API_KEY) {
    throw new Error("OPENROUTER_API_KEY is required for openrouter arms");
  }
  if (arm.provider === "deepseek-compat" && !env.DEEPSEEK_API_KEY) {
    throw new Error("DEEPSEEK_API_KEY is required for deepseek-compat arms");
  }
  return env;
}

function runCli({ bin, task, arm, ws, streamFile, errFile, timeoutSec, env }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = [
      "run",
      task.prompt,
      "--output-format", "stream-json",
      "--cwd", ws,
      "--max-turns", String(task.max_turns ?? 14),
      "-m", arm.model,
    ];
    const child = spawn(bin, args, { env, cwd: ws, stdio: ["ignore", "pipe", "pipe"] });
    const outFd = fs.openSync(streamFile, "w");
    const errFd = fs.openSync(errFile, "w");
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutSec * 1000);
    child.stdout.on("data", (b) => fs.writeSync(outFd, b));
    child.stderr.on("data", (b) => fs.writeSync(errFd, b));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      fs.closeSync(outFd);
      fs.closeSync(errFd);
      resolve({ code, signal, timedOut, wallSeconds: (Date.now() - started) / 1000 });
    });
  });
}

function parseStream(file) {
  const stats = {
    turns: 0, toolCalls: 0, toolErrors: 0, toolErrorNames: [], inputTokens: 0, outputTokens: 0, cachedTokens: 0,
    status: null, stopReason: null, exitCode: null, finalText: "", parseErrors: 0, eventTypes: {},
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
    if (ev.type === "turn_end") stats.turns += 1;
    else if (ev.type === "tool_start") {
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
    else if (ev.type === "run_end") {
      stats.status = d.status ?? null;
      stats.stopReason = d.stopReason ?? null;
      stats.exitCode = d.exitCode ?? null;
      if (typeof d.turns === "number") stats.turns = d.turns;
    }
  }
  return stats;
}

function failureCategory(row) {
  if (row.timeout) return "timeout";
  if (row.crash) return "crash";
  if (row.exit_code === 75 || row.stop_reason === "max_turns") return "max_turns_exit75";
  if (row.exit_code !== 0) return `exit_${row.exit_code}`;
  if (row.status === "ok" && row.output_tokens > 0 && !row.final_text_chars && row.kind === "audit" && !row.pass) {
    return "empty_success";
  }
  if (row.pass) return "pass";
  return "oracle_fail";
}

async function runArm(arm, tasks, args) {
  const env = armEnv(arm);
  const rows = [];
  for (const task of tasks) {
    for (let r = 0; r < args.repeat; r += 1) {
      const tag = args.repeat > 1 ? `-r${r + 1}` : "";
      const ws = path.join(args.runsDir, arm.id, `${task.id}${tag}`);
      const streamFile = `${ws}.stream.jsonl`;
      const errFile = `${ws}.err.log`;
      fs.mkdirSync(path.dirname(ws), { recursive: true });
      materialize(task, ws);
      const proc = await runCli({
        bin: args.bin, task, arm, ws, streamFile, errFile, timeoutSec: args.timeout, env,
      });
      const stats = parseStream(streamFile);
      const verdict = grade(task, ws, { final_text: stats.finalText });
      const row = {
        ts: new Date().toISOString(),
        surface: "cli",
        arm: arm.id,
        model: arm.model,
        task: task.id,
        kind: task.kind,
        repeat: r + 1,
        pass: verdict.pass,
        reason: verdict.reason,
        exit_code: proc.code,
        signal: proc.signal,
        timeout: proc.timedOut,
        crash: proc.signal !== null && proc.signal !== "SIGKILL" ? true : proc.code !== null && proc.code >= 128,
        status: stats.status,
        stop_reason: stats.stopReason,
        turns: stats.turns,
        tool_calls: stats.toolCalls,
        tool_errors: stats.toolErrors,
        tool_error_names: stats.toolErrorNames,
        input_tokens: stats.inputTokens,
        output_tokens: stats.outputTokens,
        cached_tokens: stats.cachedTokens,
        final_text_chars: stats.finalText.length,
        stream_parse_errors: stats.parseErrors,
        wall_s: Number(proc.wallSeconds.toFixed(1)),
      };
      row.failure = failureCategory(row);
      fs.appendFileSync(args.out, `${JSON.stringify(row)}\n`);
      rows.push(row);
      console.error(
        `[${arm.id}] ${task.id}: ${row.pass ? "PASS" : "FAIL"} ${row.reason} | exit=${row.exit_code} stop=${row.stop_reason} turns=${row.turns} ${row.wall_s}s`,
      );
    }
  }
  return rows;
}

function summarize(rows, outFile) {
  const arms = [...new Set(rows.map((r) => r.arm))];
  const tasks = [...new Set(rows.map((r) => r.task))];
  const pct = (n, d) => (d === 0 ? "0%" : `${Math.round((100 * n) / d)}%`);
  const lines = [];
  lines.push("# Agent bench — CLI summary", "");
  lines.push(`Runs: ${rows.length} · tasks: ${tasks.length} · arms: ${arms.length} · generated ${new Date().toISOString()}`, "");
  lines.push("## Pass rate per model", "", "| model | passes | runs | pass rate | avg wall s | avg turns | tool errors | crashes | max_turns exits |", "|---|---|---|---|---|---|---|---|---|");
  for (const arm of arms) {
    const rs = rows.filter((r) => r.arm === arm);
    const pass = rs.filter((r) => r.pass).length;
    const avg = (f) => (rs.reduce((s, r) => s + f(r), 0) / Math.max(rs.length, 1)).toFixed(1);
    lines.push(
      `| ${arm} | ${pass} | ${rs.length} | ${pct(pass, rs.length)} | ${avg((r) => r.wall_s)} | ${avg((r) => r.turns)} | ` +
        `${rs.reduce((s, r) => s + r.tool_errors, 0)} | ${rs.filter((r) => r.crash).length} | ${rs.filter((r) => r.exit_code === 75 || r.stop_reason === "max_turns").length} |`,
    );
  }
  lines.push("", "## Pass rate per task kind", "", "| kind | " + arms.join(" | ") + " |", `|---|${arms.map(() => "---").join("|")}|`);
  for (const kind of [...new Set(rows.map((r) => r.kind))]) {
    const cells = arms.map((arm) => {
      const rs = rows.filter((r) => r.kind === kind && r.arm === arm);
      return `${rs.filter((r) => r.pass).length}/${rs.length}`;
    });
    lines.push(`| ${kind} | ${cells.join(" | ")} |`);
  }
  lines.push("", "## Per-task results", "", "| task | kind | " + arms.join(" | ") + " |", `|---|---|${arms.map(() => "---").join("|")}|`);
  for (const task of tasks) {
    const kind = rows.find((r) => r.task === task).kind;
    const cells = arms.map((arm) => {
      const rs = rows.filter((r) => r.task === task && r.arm === arm);
      if (rs.length === 0) return "—";
      return rs.every((r) => r.pass) ? "pass" : `FAIL (${rs[0].failure})`;
    });
    lines.push(`| ${task} | ${kind} | ${cells.join(" | ")} |`);
  }
  lines.push("", "## Failure categories", "", "| category | count | tasks |", "|---|---|---|");
  const cats = {};
  for (const r of rows.filter((x) => !x.pass)) {
    cats[r.failure] ??= [];
    cats[r.failure].push(`${r.arm}/${r.task}`);
  }
  for (const [cat, list] of Object.entries(cats).sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`| ${cat} | ${list.length} | ${list.slice(0, 6).join(", ")}${list.length > 6 ? ", …" : ""} |`);
  }
  lines.push("", "## Contract anomalies observed", "");
  const inv = rows.filter((r) => r.exit_code === 75 && r.final_text_chars > 0);
  const empty = rows.filter((r) => r.status === "ok" && r.exit_code === 0 && r.final_text_chars === 0);
  lines.push(`- stopReason inversion (answer present but exit 75 / max_turns): ${inv.length} runs`);
  lines.push(`- empty success (status ok, exit 0, no answer text): ${empty.length} runs`);
  lines.push(`- crashes (signal/SIGABRT): ${rows.filter((r) => r.crash).length} runs`);
  lines.push(`- timeouts: ${rows.filter((r) => r.timeout).length} runs`);
  lines.push("");
  fs.writeFileSync(outFile, lines.join("\n"));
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
  fs.writeFileSync(args.out, "");
  const started = Date.now();
  const results = await Promise.all(arms.map((arm) => runArm(arm, tasks, args)));
  const rows = results.flat();
  summarize(rows, args.summary ?? args.out.replace(/\.jsonl$/, ".md"));
  console.error(`done: ${rows.length} runs, ${rows.filter((r) => r.pass).length} pass, ${((Date.now() - started) / 1000).toFixed(0)}s`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
