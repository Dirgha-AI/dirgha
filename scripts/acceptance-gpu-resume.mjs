#!/usr/bin/env node
/**
 * acceptance-gpu-resume.mjs — Stage 1 acceptance: a checkpointed GPU job is
 * interrupted, the box and lease are torn down, and the run resumes on a fresh
 * box with receipt-chain continuity.
 *
 * Runs the real CLI (`dist/cli/main.js fleet launch --gpu … --checkpoint …`)
 * against a fake `instabox` CLI on PATH that records box state and executes
 * commands locally. No real GPU box is created and no money is spent.
 *
 * Usage: node scripts/acceptance-gpu-resume.mjs [--out <file>]
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "dist", "cli", "main.js");
if (!existsSync(CLI)) {
  console.error(`acceptance-gpu-resume: ${CLI} is missing; run \`npm run build\` first`);
  process.exit(2);
}
const outIdx = process.argv.indexOf("--out");
const outFile = outIdx >= 0 ? resolve(process.argv[outIdx + 1]) : null;
const work = mkdtempSync(join(tmpdir(), "dirgha-gpu-acceptance-"));
const bin = join(work, "bin");
mkdirSync(bin, { recursive: true });
const fakeState = join(work, "instabox-state.json");
const stateDir = join(work, "dag");
const remoteRoot = join(work, "remote");

const FAKE_INSTABOX = `#!/usr/bin/env node
const fs = require("node:fs");
const cp = require("node:child_process");
const statePath = process.env.FAKE_INSTABOX_STATE;
const load = () => (fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : { boxes: {}, calls: [] });
const save = (s) => fs.writeFileSync(statePath, JSON.stringify(s));
const args = process.argv.slice(2);
const s = load();
s.calls.push(args);
save(s);
const cmd = args[0];
if (cmd === "create") {
  const name = args[args.indexOf("--name") + 1];
  const gpu = args[args.indexOf("--gpu") + 1];
  s.boxes[name] = { name, state: "running", gpu };
  save(s);
  console.log(JSON.stringify({ name, state: "running", gpu }));
  process.exit(0);
}
if (cmd === "exec") {
  const box = args[1];
  const rec = s.boxes[box];
  if (!rec || rec.state !== "running") {
    console.error("instabox: sandbox " + box + " is stopped");
    process.exit(1);
  }
  const idx = args.indexOf("--");
  const argv = args.slice(idx + 1);
  const r = cp.spawnSync(argv[0], argv.slice(1), { stdio: "inherit", env: { ...process.env, FAKE_BOX: box } });
  process.exit(r.status === null ? 1 : r.status);
}
if (cmd === "stop") {
  const box = args[1];
  if (s.boxes[box]) s.boxes[box].state = "stopped";
  save(s);
  console.log("stopped " + box);
  process.exit(0);
}
if (cmd === "ls") {
  console.log(JSON.stringify(Object.values(s.boxes)));
  process.exit(0);
}
console.error("fake instabox: unknown command " + cmd);
process.exit(2);
`;
writeFileSync(join(bin, "instabox"), FAKE_INSTABOX);
chmodSync(join(bin, "instabox"), 0o755);

const JOB = `const { readFileSync, writeFileSync, appendFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.env.DIRGHA_RUN_DIR;
const every = Number(process.env.DIRGHA_CHECKPOINT_EVERY);
const total = Number(process.env.DIRGHA_TOTAL_STEPS);
const progress = join(dir, "progress.jsonl");
const lossAt = (s) => Math.round((10 - s * 0.5) * 100) / 100;
let start = 0;
let loss = 0;
if (process.env.DIRGHA_RESUME_FROM) {
  const ck = JSON.parse(readFileSync(process.env.DIRGHA_RESUME_FROM, "utf8"));
  start = ck.step; loss = ck.loss;
  appendFileSync(progress, JSON.stringify({ type: "resume", step: start, loss }) + "\\n");
}
for (let step = start + 1; step <= total; step++) {
  loss = lossAt(step);
  appendFileSync(progress, JSON.stringify({ type: "step", step, loss }) + "\\n");
  if (step % every === 0 || step === total) {
    writeFileSync(join(dir, "checkpoint-" + step + ".json"), JSON.stringify({ schema: "dirgha.gpu.checkpoint/v1", step, loss, state: "s" + step }));
  }
  if (process.env.FAKE_STOP_AFTER_STEP && step === Number(process.env.FAKE_STOP_AFTER_STEP)) process.exit(42);
}
`;
const jobFile = join(work, "train.cjs");
writeFileSync(jobFile, JOB);

function run(args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_OPTIONS: "",
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_INSTABOX_STATE: fakeState,
      DIRGHA_DAG_BIN: "",
      ...extraEnv,
    },
    timeout: 120_000,
  });
  let json = null;
  try {
    const out = result.stdout.trim();
    json = JSON.parse(out.slice(out.indexOf("{")));
  } catch {
    /* not JSON */
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json };
}

const leaseState = () => {
  const py = spawnSync("python3", ["-c", `
import json, sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
print(json.dumps({t: conn.execute("SELECT lease_id, status FROM " + t).fetchall() for t in ("leases", "gpu_leases")}))
`, join(stateDir, "db")], { encoding: "utf8" });
  if (py.status !== 0) {
    throw new Error(`lease query failed (status ${py.status}): ${(py.stderr ?? "").trim()}`);
  }
  return JSON.parse(py.stdout);
};
const hasLeaseHistory = (state) =>
  (state.leases ?? []).some((l) => l[1] !== "active") && (state.gpu_leases ?? []).some((l) => l[1] !== "active");
const noActiveLease = (state) =>
  (state.leases ?? []).every((l) => l[1] !== "active") && (state.gpu_leases ?? []).every((l) => l[1] !== "active");

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) console.error(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
};

const first = run(
  ["fleet", "launch", "--gpu", "a100:1", "--checkpoint", "every=2", "--gpu-cmd", `node ${jobFile}`, "--steps", "6", "--dag-state-dir", stateDir, "--run-id", "acc1", "--json"],
  { FAKE_STOP_AFTER_STEP: "2" },
);
if (!first.json) {
  console.error("first run did not produce JSON:\n", first.stdout, first.stderr);
  process.exit(1);
}
check("first attempt interrupted with exit 1", first.code === 1 && first.json.status === "interrupted", `code=${first.code} status=${first.json.status}`);
check("first attempt teardown verified (clean teardown after interrupt)", first.json.teardown?.verified === true && first.json.teardown?.box_stopped === true && first.json.teardown?.lease_released === true, JSON.stringify(first.json.teardown));
check("first attempt receipt chain verified", first.json.chain?.ok === true, JSON.stringify(first.json.chain));
check("first attempt checkpointed at step 2", JSON.stringify(first.json.receipt?.checkpoints?.map((c) => c.step)) === "[2]", JSON.stringify(first.json.receipt?.checkpoints));
const afterFirst = leaseState();
check("first attempt acquired a DAG lease and released it", (afterFirst.leases ?? []).length === 1 && (afterFirst.gpu_leases ?? []).length === 1 && noActiveLease(afterFirst) && hasLeaseHistory(afterFirst), JSON.stringify(afterFirst));
const stateAfterFirst = JSON.parse(readFileSync(fakeState, "utf8"));
const firstBox = first.json.box;
check("first box was created and is stopped", Boolean(stateAfterFirst.boxes[firstBox]) && stateAfterFirst.boxes[firstBox].state === "stopped" && stateAfterFirst.boxes[firstBox].gpu === "a100:1", JSON.stringify(stateAfterFirst.boxes));

const second = run(
  ["fleet", "launch", "--resume", "acc1", "--steps", "6", "--gpu-cmd", `node ${jobFile}`, "--dag-state-dir", stateDir, "--json"],
  { FAKE_STOP_AFTER_STEP: "" },
);
if (!second.json) {
  console.error("resume run did not produce JSON:\n", second.stdout, second.stderr);
  process.exit(1);
}
check("resumed attempt completed with exit 0", second.code === 0 && second.json.status === "completed", `code=${second.code} status=${second.json.status}`);
check("resumed attempt ran on a fresh box", second.json.box !== firstBox && Boolean(second.json.box), `${firstBox} -> ${second.json.box}`);
check("resumed receipt chain verified with step/loss continuity", second.json.chain?.ok === true && second.json.chain?.continuity?.steps === true && second.json.chain?.continuity?.loss === true && second.json.chain?.continuity?.links === true, JSON.stringify(second.json.chain));
const [r1, r2] = second.json.receipts ?? [];
check("resumed receipt links to pre-interrupt checkpoint hash", Boolean(r2?.resumed_from?.checkpoint_sha256) && r2.resumed_from.checkpoint_sha256 === r1?.checkpoints?.[0]?.sha256, `${r2?.resumed_from?.checkpoint_sha256} vs ${r1?.checkpoints?.[0]?.sha256}`);
check("no step discontinuity (resume at step 2, first new step 3, checkpoints 4 and 6)", r2?.resumed_from?.step === 2 && r2?.first_step === 3 && JSON.stringify(r2?.checkpoints?.map((c) => c.step)) === "[4,6]", JSON.stringify({ from: r2?.resumed_from, first: r2?.first_step, ckpts: r2?.checkpoints?.map((c) => c.step) }));
check("no loss discontinuity (restored loss equals pre-interrupt loss)", r2?.resume_ack?.step === 2 && r2?.resume_ack?.loss === r1?.last_loss && r2?.resumed_from?.loss === r1?.last_loss, JSON.stringify({ ack: r2?.resume_ack, prev: r1?.last_loss }));
check("resumed attempt teardown verified", second.json.teardown?.verified === true && second.json.teardown?.box_stopped === true && second.json.teardown?.lease_released === true && second.json.box !== firstBox, JSON.stringify(second.json.teardown));
const afterSecond = leaseState();
check("second attempt acquired a DAG lease and released it", (afterSecond.leases ?? []).length === 2 && (afterSecond.gpu_leases ?? []).length === 2 && noActiveLease(afterSecond) && hasLeaseHistory(afterSecond), JSON.stringify(afterSecond));
const stateAfterSecond = JSON.parse(readFileSync(fakeState, "utf8"));
check("both boxes are stopped (zero idle)", Object.values(stateAfterSecond.boxes).every((b) => b.state === "stopped"), JSON.stringify(stateAfterSecond.boxes));

const summary = {
  schema: "dirgha.gpu-acceptance/v1",
  at: new Date().toISOString(),
  ok: checks.every((c) => c.ok),
  cli: CLI.replace(ROOT + "/", ""),
  first: { box: firstBox, status: first.json.status, receipt: first.json.receipt, teardown: first.json.teardown, chain: first.json.chain },
  second: { box: second.json.box, status: second.json.status, receipt: second.json.receipt, teardown: second.json.teardown, chain: second.json.chain },
  boxes: Object.values(stateAfterSecond.boxes),
  leases: afterSecond,
  checks,
};
if (outFile) {
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`);
}
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.ok ? 0 : 1);
