#!/usr/bin/env node
// Drive a running Dirgha Desktop (Linux/X11) through agent-bench tasks with
// xdotool + scrot, grading each task with the same oracle as the CLI runner.
//
// Preconditions: Desktop is open on a trusted workspace folder, the composer
// has a model connected, and the session access preset allows tools without
// per-command prompts (e.g. security.accessPreset = "full_access").
//
// Usage: DISPLAY=:95 node tools/agent-bench/desktop.mjs \
//   --workspace <dir> --shots <dir> --out <jsonl> [--timeout 240] [--arm id] taskId,taskId
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { grade } from "./grade.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = { timeout: 240, shots: path.join(HERE, "shots"), arm: "nemotron-3.5-lightning", model: "nvidia/nemotron-3.5-lightning:free" };
let taskIds = [];
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i];
  if (a === "--workspace") args.workspace = process.argv[++i];
  else if (a === "--shots") args.shots = process.argv[++i];
  else if (a === "--out") args.out = process.argv[++i];
  else if (a === "--timeout") args.timeout = Number(process.argv[++i]);
  else if (a === "--arm") args.arm = process.argv[++i];
  else if (a === "--model") args.model = process.argv[++i];
  else taskIds = a.split(",").filter(Boolean);
}
if (!args.workspace || !args.out || taskIds.length === 0) {
  console.error("usage: desktop.mjs --workspace <dir> --out <jsonl> [--shots <dir>] [--timeout 240] taskId,taskId");
  process.exit(2);
}
const env = { ...process.env, DISPLAY: process.env.DISPLAY ?? ":95" };
const xdo = (...a) => spawnSync("xdotool", a, { env, encoding: "utf8" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tasks = fs
  .readFileSync(path.join(HERE, "tasks.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l));
fs.mkdirSync(args.shots, { recursive: true });
fs.mkdirSync(path.dirname(args.out), { recursive: true });
fs.writeFileSync(args.out, "");

function materialize(task) {
  fs.mkdirSync(args.workspace, { recursive: true });
  for (const entry of fs.readdirSync(args.workspace)) fs.rmSync(path.join(args.workspace, entry), { recursive: true, force: true });
  for (const [rel, content] of Object.entries(task.files)) {
    const abs = path.join(args.workspace, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

for (const id of taskIds) {
  const task = tasks.find((t) => t.id === id);
  if (!task) throw new Error(`unknown task ${id}`);
  materialize(task);
  xdo("mousemove", "100", "116", "click", "1"); // New Session (sidebar)
  await sleep(1500);
  xdo("mousemove", "760", "650", "click", "1"); // composer
  await sleep(400);
  const prompt = task.prompt.replace(/\r?\n/g, " ").replace(/`/g, "'").replace(/"/g, "'");
  for (let i = 0; i < prompt.length; i += 32) {
    xdo("type", "--delay", "32", prompt.slice(i, i + 32));
    await sleep(450);
  }
  await sleep(2500);
  xdo("mousemove", "1155", "700", "click", "1"); // send
  const started = Date.now();
  let verdict = { pass: false, reason: "timeout" };
  while ((Date.now() - started) / 1000 < args.timeout) {
    await sleep(5000);
    verdict = grade(task, args.workspace, {});
    if (verdict.pass) break;
  }
  const wall = Number(((Date.now() - started) / 1000).toFixed(1));
  const shot = `desktop-${id}-${verdict.pass ? "pass" : "fail"}.png`;
  spawnSync("scrot", ["-o", path.join(args.shots, shot)], { env });
  const row = {
    ts: new Date().toISOString(),
    surface: "desktop",
    arm: args.arm,
    model: args.model,
    task: id,
    kind: task.kind,
    repeat: 1,
    pass: verdict.pass,
    reason: verdict.reason,
    wall_s: wall,
    screenshot: shot,
  };
  fs.appendFileSync(args.out, `${JSON.stringify(row)}\n`);
  console.error(`[desktop] ${id}: ${verdict.pass ? "PASS" : "FAIL"} ${verdict.reason} (${wall}s)`);
}
