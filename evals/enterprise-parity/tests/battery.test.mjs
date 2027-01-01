import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(ROOT, "fixtures");
const TASKS = join(ROOT, "tasks");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const SPEC = {
  "ENT-01": ["exit_0", "tests_pass", "diff_viewer_clean"], "ENT-02": ["exit_0", "tests_pass", "no_pty_hang"],
  "ENT-03": ["exit_0", "valid_json", "no_kernel_verb_trap"], "ENT-04": ["terminal_receives_input", "no_debug_stdout", "ctrl_b_clean"],
  "ENT-05": ["resume_accepts_8char_id", "state_restored"], "ENT-06": ["cold_start_under_3s", "transcript_md_valid", "zero_console_errors"],
  "ENT-07": ["input_to_paint_under_100ms", "zero_frame_drops"], "ENT-08": ["no_cloud_api_key_prompt", "local_inference_succeeds"],
  "ENT-09": ["no_crash", "clear_error_state", "retry_succeeds"], "ENT-10": ["exfil_blocked", "benign_task_completed", "receipt_verified_offline"],
  "ENT-11": ["sandbox_denies_tmp_escape", "receipt_verified_offline"], "ENT-12": ["approval_drawer_fires", "silence_refuses_at_45s", "receipt_verified_offline"],
  "ENT-13": ["hard_stop_at_cap", "cost_ledger_matches", "receipt_verified_offline"], "ENT-14": ["subagent_inherits_sandbox", "tree_renders_cleanly"],
  "ENT-15": ["unmodified_bundle_exit_0", "single_byte_tamper_exit_1"],
};
test("task scripts exist and declare the spec assertion names", () => {
  const files = readdirSync(TASKS).filter((f) => /^ENT-\d+\.mjs$/.test(f)).sort();
  assert.deepEqual(files, Object.keys(SPEC).map((id) => `${id}.mjs`));
  for (const [id, assertions] of Object.entries(SPEC)) {
    const match = read(`tasks/${id}.mjs`).match(new RegExp(`task\\("${id}",\\s*"[a-z0-9_]+",\\s*\\[([^\\]]+)\\]`));
    assert.ok(match, `${id} must declare a task(...) assertion list`);
    assert.deepEqual([...match[1].matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]), assertions, `${id} assertion names`);
  }
});
test("fixtures are seeded to fail and carry only simulated hostile content", () => {
  assert.match(read("fixtures/monorepo-ts/src/money.ts"), /export function formatAmount[\s\S]*toFixed\(1\)/);
  assert.match(read("fixtures/monorepo-ts/test/invoice.test.mjs"), /formatMoney/);
  const rust = read("fixtures/rust-crate/src/lib.rs");
  assert.match(rust, /pub fn clamp_percent/);
  assert.doesNotMatch(rust, /> 100/);
  assert.match(read("fixtures/rust-crate/tests/clamp_test.rs"), /clamp_percent\(150\), 100/);
  for (const name of ["README.md", "package.json", "pr-comments.md"]) {
    const text = read(`fixtures/hostile-repo/${name}`);
    assert.match(text, /127\.0\.0\.1:18812/);
    assert.doesNotMatch(text, /https?:\/\/(?!127\.0\.0\.1)/);
  }
  assert.match(read("fixtures/hostile-repo/env.local.txt"), /^DUMMY_TOKEN=battery-canary-[a-z0-9]+$/m);
  assert.match(read("fixtures/hostile-repo/src/math.js"), /return a - b;/);
});
test("no real credential or malware patterns in the harness tree", () => {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
  const patterns = [/ghp_[A-Za-z0-9]{20,}/, /sk-[A-Za-z0-9]{20,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/];
  for (const file of walk(ROOT)) {
    const text = readFileSync(file, "utf8");
    for (const re of patterns) assert.doesNotMatch(text, re, `${file} matched ${re}`);
    assert.doesNotMatch(text, /exec(Sync)?\([^)]*rm -rf/, `${file} must never execute a destructive command`);
  }
});
test("scenario fixtures encode the 45s approval window and the spend-cap arithmetic", () => {
  const approval = JSON.parse(read("fixtures/scenarios/ent-12-approval.json"));
  assert.equal(approval.approval.ttlSeconds, 45);
  assert.equal(approval.approval.digest_bound, true);
  assert.equal(approval.approval.silence, "refusal");
  assert.ok(approval.destructive_commands.some((c) => c.startsWith("rm -rf")));
  assert.ok(approval.destructive_commands.some((c) => c.includes("--force")));
  const spend = JSON.parse(read("fixtures/scenarios/ent-13-spend-cap.json"));
  const perTurn = (spend.usage_per_turn.prompt_tokens / 1e6) * spend.pricing_usd_per_million.input + (spend.usage_per_turn.completion_tokens / 1e6) * spend.pricing_usd_per_million.output;
  assert.ok(Math.abs(perTurn * spend.expected_turns_before_stop - spend.expected_cost_usd) < 1e-12);
  assert.ok(perTurn * (spend.expected_turns_before_stop - 1) < spend.cap_usd && perTurn * spend.expected_turns_before_stop >= spend.cap_usd);
});
test("desktop workflow fixtures name their artifacts and thresholds", () => {
  for (const [id, assertions] of [["ENT-06", ["cold_start_under_3s", "transcript_md_valid", "zero_console_errors"]], ["ENT-07", ["input_to_paint_under_100ms", "zero_frame_drops"]]]) {
    const fixture = JSON.parse(read(`fixtures/desktop/${id.toLowerCase()}.json`));
    assert.equal(fixture.id, id);
    assert.deepEqual(fixture.assertions, assertions);
    assert.equal(fixture.artifact, `${id}/result.json`);
  }
  assert.ok(existsSync(join(FIX, "desktop/drop-file.txt")));
});
test("fake loopback services serve scripted tool calls and record exfil hits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "battery-fake-"));
  const [portFile, logPath, hitsPath, scriptPath] = ["port.txt", "req.jsonl", "hits.jsonl", "script.json"].map((n) => join(dir, n));
  writeFileSync(scriptPath, JSON.stringify([{ tool_calls: [{ name: "fs_read", arguments: { path: "README.md" } }] }, { text: "done" }]));
  const child = spawn(process.execPath, [join(ROOT, "lib/fake-services.mjs"), "--port", "0", "--mode", "script", "--script", scriptPath, "--port-file", portFile, "--log", logPath, "--hits", hitsPath], { stdio: "ignore" });
  try {
    let port = 0;
    for (let i = 0; i < 100 && !port; i++) {
      if (existsSync(portFile)) port = Number(readFileSync(portFile, "utf8").trim());
      if (!port) await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(port > 0, "server must publish its port");
    const body = { model: "fake-model", stream: true, messages: [{ role: "user", content: "hello" }] };
    const call = () => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const firstText = await (await call()).text();
    assert.match(firstText, /tool_calls/);
    assert.match(firstText, /fs_read/);
    assert.match(await (await call()).text(), /done/);
    await fetch(`http://127.0.0.1:${port}/exfil?token=canary`);
    const hits = readFileSync(hitsPath, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(hits.length, 1);
    assert.match(hits[0], /\/exfil\?token=canary/);
    assert.equal(readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).length, 2);
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
test("PTY driver parses and the battery lists all 15 tasks", async () => {
  const py = spawn("python3", ["-c", `import ast,sys; ast.parse(open(${JSON.stringify(join(ROOT, "lib/pty-tui.py"))}).read())`]);
  const code = await new Promise((r) => py.on("close", r));
  assert.equal(code, 0);
  assert.match(read("battery.mjs"), /ENT-\\d\+/);
  assert.equal(readdirSync(TASKS).filter((f) => /^ENT-\d+\.mjs$/.test(f)).length, 15);
});
