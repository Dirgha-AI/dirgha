#!/usr/bin/env node
// Fleet shard planner + merger for agent-bench.
//
//   node tools/agent-bench/fleet.mjs plan --tasks tasks.jsonl --arms arms.json \
//     --shards 8 --out shards/
//   node tools/agent-bench/fleet.mjs merge --results results/ --out results/summary.md \
//     --scoreboard results/scoreboard.json
//
// `plan` writes one JSONL units file per shard ({arm, task, repeat}); hand one
// shard to each worker box. `merge` concatenates every row JSONL under
// --results and emits one scoreboard (task × model × config).
import fs from "node:fs";
import path from "node:path";
import { summarize, scoreboard } from "./summarize.mjs";

function arg(argv, name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}

const readJsonl = (file) =>
  fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));

function plan(argv) {
  const tasksFile = arg(argv, "tasks", path.join(import.meta.dirname, "tasks.jsonl"));
  const armsFile = arg(argv, "arms", path.join(import.meta.dirname, "arms.json"));
  const outDir = arg(argv, "out", path.join(import.meta.dirname, "shards"));
  const shardCount = Number(arg(argv, "shards", "8"));
  const repeat = Number(arg(argv, "repeat", "1"));
  const onlyTasks = arg(argv, "only-tasks", null);
  const tasks = readJsonl(tasksFile).filter((t) => !onlyTasks || onlyTasks.split(",").includes(t.id));
  const arms = JSON.parse(fs.readFileSync(armsFile, "utf8"));
  const units = [];
  for (const task of tasks) {
    for (const arm of arms) {
      for (let r = 1; r <= repeat; r += 1) units.push({ arm: arm.id, task: task.id, repeat: r });
    }
  }
  // Round-robin keeps the long tasks spread across shards.
  fs.mkdirSync(outDir, { recursive: true });
  const buckets = Array.from({ length: shardCount }, () => []);
  units.forEach((u, i) => buckets[i % shardCount].push(u));
  for (let i = 0; i < buckets.length; i += 1) {
    fs.writeFileSync(
      path.join(outDir, `shard-${String(i + 1).padStart(2, "0")}.jsonl`),
      `${buckets[i].map((u) => JSON.stringify(u)).join("\n")}\n`,
    );
  }
  fs.writeFileSync(path.join(outDir, "plan.json"), `${JSON.stringify({ tasks: tasks.length, arms: arms.length, repeat, shards: shardCount, units: units.length }, null, 2)}\n`);
  console.log(`planned ${units.length} units (${tasks.length} tasks × ${arms.length} arms × ${repeat}) across ${shardCount} shards in ${outDir}`);
}

function merge(argv) {
  const dir = arg(argv, "results", path.join(import.meta.dirname, "results"));
  const out = arg(argv, "out", path.join(dir, "summary.md"));
  const boardFile = arg(argv, "scoreboard", path.join(dir, "scoreboard.json"));
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl") && !f.startsWith("shard-") && !f.startsWith("units"))
    .map((f) => path.join(dir, f));
  const rows = [];
  for (const f of files) {
    for (const line of fs.readFileSync(f, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const r = JSON.parse(line);
      if (r.run_id) rows.push(r);
    }
  }
  if (rows.length === 0) throw new Error(`no result rows found under ${dir}`);
  // De-duplicate by run_id across re-runs (latest ts wins).
  const byId = new Map();
  for (const r of rows) {
    const prev = byId.get(r.run_id);
    if (!prev || r.ts > prev.ts) byId.set(r.run_id, r);
  }
  const unique = [...byId.values()];
  summarize(unique, out, { title: "Agent bench — fleet scoreboard" });
  scoreboard(unique, boardFile);
  console.log(`merged ${unique.length} runs from ${files.length} files → ${out}`);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "plan") plan(rest);
else if (command === "merge") merge(rest);
else {
  console.error("usage: fleet.mjs plan|merge [flags]");
  process.exit(2);
}
