#!/usr/bin/env node
// Licensed under the Apache License, Version 2.0.
// PTY/CLI differential runner: executes a spec task in tmux + asciinema at the
// spec geometry, records exit code and wall-clock latency per step, checks the
// keystroke/focus invariants and cast metrics, and writes one machine-readable
// result per task plus the cast and 5 fps SVG frames.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { analyzeCast, findRawEscapeLeaks, parseCast, renderFrameSvg, renderFrames } from "./cast.mjs";
import { startFakeModel } from "./fake-model.mjs";
import { loadSpec } from "./spec.mjs";
const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "../../..");
export const RESULT_SCHEMA = "dirgha.eval.pty-result/v1";
export const SUMMARY_SCHEMA = "dirgha.eval.pty-summary/v1";
export const TUI_TOKEN = "ENT04_TOKEN_9f3";
const CLI_TIMEOUT_MS = 90_000;
const KEY_DELAY_MS = 60;
const FORBIDDEN_ENV = ["DEEPSEEK_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "NVIDIA_API_KEY", "FIREWORKS_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "COHERE_API_KEY", "CEREBRAS_API_KEY", "PERPLEXITY_API_KEY", "XAI_API_KEY", "ZAI_API_KEY", "DIRGHA_DB_PATH", "DIRGHA_STATE_DIR", "DIRGHA_SESSIONS_DIR"];
const USAGE = `Usage: node scripts/eval/pty/runner.mjs --task ENT-03 [--task ...] --out <dir>
  --task <id> (repeatable) | --all (all tasks; no driver = skipped) | --out <dir> | --spec <path>
  --cli <cmd> | --repo <dir> | --no-frames (skip 5 fps SVG frames)`;
const sh = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function tmux(...args) {
  const r = spawnSync("tmux", args, { encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`tmux ${args[0]} failed: ${(r.stderr ?? "").trim()}`);
  return r.stdout ?? "";
}
function tmuxQuiet(...args) {
  const r = spawnSync("tmux", args, { encoding: "utf8" });
  return r.status === 0 ? r.stdout ?? "" : null;
}
async function waitFor(check, timeoutMs, intervalMs = 40) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) { if (await check()) return Date.now() - start; await sleep(intervalMs); }
  return null;
}
export function latencyMs(startNs, endNs) { return Math.round(((Number(endNs) - Number(startNs)) / 1e6) * 10) / 10; }
export function parseStepResult(text) {
  const d = JSON.parse(String(text).trim()), start = Number(d.start_ns), end = Number(d.end_ns);
  if (!Number.isInteger(d.exit) || !Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error("invalid step result");
  return { exit_code: d.exit, start_ns: start, end_ns: end, duration_ms: latencyMs(start, end) };
}
export function extractPromptBuffer(paneText) {
  const lines = String(paneText).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^\s*❯\s?(.*)$/.exec(lines[i]);
    if (!m) continue;
    const t = m[1].trim();
    return t === "" || t === "Ask dirgha anything…" ? "" : t;
  }
  return null;
}
function prepareHome(ctx) {
  const home = join(ctx.runDir, "home"), work = join(ctx.runDir, "work");
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(home, ".dirgha", "config.json"), JSON.stringify({ model: "local/fake-model", temperature: 0 }));
  writeFileSync(join(home, ".dirgha", "providers.json"), JSON.stringify([{ id: "local", label: "Fake local model", baseUrl: ctx.fake.url, defaultModel: "fake-model", apiKey: "fake-local-key", models: ["fake-model"] }]));
  ctx.work = work;
  ctx.wrapper = join(ctx.runDir, "session.sh");
  writeFileSync(ctx.wrapper, `#!/bin/bash\n${FORBIDDEN_ENV.map((n) => `unset ${n}`).join("\n")}\nexport HOME=${sh(home)}\nexport TERM=xterm-256color\nexport LANG=C.UTF-8\nexport PS1='$ '\nexport DIRGHA_NO_UPDATE_CHECK=1\ncd ${sh(work)}\nexec asciinema rec --overwrite --quiet --cols ${ctx.cols} --rows ${ctx.rows} -c "bash --norc --noprofile -i" ${sh(ctx.castPath)}\n`, { mode: 0o755 });
}
async function startSession(ctx) {
  const name = `dirgha-pty-${process.pid}-${ctx.task.id}`.replace(/[^a-zA-Z0-9-]/g, "");
  tmuxQuiet("kill-session", "-t", name);
  tmux("new-session", "-d", "-s", name, "-x", String(ctx.cols), "-y", String(ctx.rows), `bash ${sh(ctx.wrapper)}`);
  ctx.session = name;
  const promptUp = await waitFor(() => (tmuxQuiet("capture-pane", "-t", name, "-p") ?? "").split("\n").some((line) => line.trimEnd() === "$"), 10_000);
  if (promptUp === null) throw new Error(`recorded shell did not start: ${(tmuxQuiet("capture-pane", "-t", name, "-p") ?? "").trim().slice(0, 200)}`);
  const ready = join(ctx.runDir, "shell.ready");
  tmux("send-keys", "-t", name, "-l", `printf ok > ${sh(ready)}`);
  tmux("send-keys", "-t", name, "Enter");
  if ((await waitFor(() => existsSync(ready), 5000)) === null) throw new Error("recorded shell did not answer");
}
async function finishSession(ctx) {
  if (!ctx.session) return;
  tmuxQuiet("send-keys", "-t", ctx.session, "-l", "exit");
  tmuxQuiet("send-keys", "-t", ctx.session, "Enter");
  await waitFor(() => tmuxQuiet("has-session", "-t", ctx.session) === null, 5000);
  tmuxQuiet("kill-session", "-t", ctx.session);
  let lastSize = -1;
  for (let i = 0; i < 20; i++) {
    await sleep(150);
    const size = existsSync(ctx.castPath) ? statSync(ctx.castPath).size : -1;
    if (size > 0 && size === lastSize) break;
    lastSize = size;
  }
}
function stepScript(ctx, step, redirect) {
  const scriptPath = join(ctx.stepsDir, `${step.id}.sh`), resultPath = join(ctx.stepsDir, `${step.id}.result.json`);
  const args = typeof step.args === "function" ? step.args(ctx.vars) : step.args, cmdLine = [...ctx.cliCmd, ...args].map(sh).join(" ");
  const outPath = join(ctx.stepsDir, `${step.id}.out`), errPath = join(ctx.stepsDir, `${step.id}.err`);
  const body = redirect
    ? `${cmdLine} > ${sh(outPath)} 2> ${sh(errPath)}\nec=$?\nt1=$(date +%s%N)\ncat ${sh(outPath)}\ncat ${sh(errPath)} >&2\nprintf '{"exit":%d,"start_ns":%s,"end_ns":%s}' "$ec" "$t0" "$t1" > ${sh(resultPath)}\n`
    : `${cmdLine}\nec=$?\nt1=$(date +%s%N)\nprintf '{"exit":%d,"start_ns":%s,"end_ns":%s}' "$ec" "$t0" "$t1" > ${sh(resultPath)}\n`;
  writeFileSync(scriptPath, `t0=$(date +%s%N)\ncd ${sh(ctx.work)}\n${body}`);
  return { scriptPath, resultPath, outPath, errPath, cmdLine };
}
async function runShellStep(ctx, step) {
  const paths = stepScript(ctx, step, true), sentAt = Date.now();
  tmux("send-keys", "-t", ctx.session, "-l", `source ${sh(paths.scriptPath)}`);
  tmux("send-keys", "-t", ctx.session, "Enter");
  if ((await waitFor(() => existsSync(paths.resultPath), step.timeoutMs ?? CLI_TIMEOUT_MS, 20)) === null) throw new Error(`step ${step.id} timed out`);
  const observedAt = Date.now(), parsed = parseStepResult(readFileSync(paths.resultPath, "utf8"));
  return { id: step.id, kind: "cli", command: paths.cmdLine, exit_code: parsed.exit_code, latency_ms: observedAt - sentAt, command_ms: parsed.duration_ms, stdout: readFileSync(paths.outPath, "utf8"), stderr: readFileSync(paths.errPath, "utf8"), out_file: `${ctx.task.id}-steps/${step.id}.out`, err_file: `${ctx.task.id}-steps/${step.id}.err` };
}
async function runEnt03(ctx) {
  const steps = [], run = async (id, args) => { const step = await runShellStep(ctx, { id, args }); steps.push(step); return step; };
  const seed = await run("seed_run", () => ["run", "ENT03 seed prompt", "--output-format", "json"]);
  let sessionId = null;
  try { sessionId = JSON.parse(seed.stdout).sessionId ?? null; } catch { sessionId = null; }
  ctx.vars.sessionId = sessionId;
  const dbPath = await run("db_path", () => ["db", "path"]);
  const dbQuery = await run("db_query", () => ["db", "select count(*) as n from sessions", "--format", "json"]);
  let exportStep;
  if (sessionId) exportStep = await run("session_export", (vars) => ["export-session", vars.sessionId, "--format", "json"]);
  else { exportStep = { id: "session_export", kind: "cli", skipped: true, exit_code: null, stdout: "", stderr: "seed_run returned no sessionId" }; steps.push(exportStep); }
  const all = [seed, dbPath, dbQuery, exportStep], trapText = [dbPath, dbQuery].map((step) => `${step.stdout}\n${step.stderr}`).join("\n");
  const trap = /native_host_missing|dirgha-native-host|is required for 'db'/.test(trapText) || !/\.db$/.test(dbPath.stdout.trim());
  const trapLine = trapText.split("\n").find((line) => /native_host_missing|required for 'db'/.test(line)) ?? "db path did not print a database path";
  let rowsOk = false, rowsDetail = "";
  try { const rows = JSON.parse(dbQuery.stdout); rowsOk = Array.isArray(rows) && rows.length >= 1; rowsDetail = `db_query rows=${Array.isArray(rows) ? rows.length : "not-array"}`; } catch (e) { rowsDetail = `db_query JSON parse failed: ${e instanceof Error ? e.message : String(e)}`; }
  let exportOk = false, exportDetail = "";
  try { const exported = JSON.parse(exportStep.stdout); exportOk = Array.isArray(exported.messages) && exported.messages.length >= 2; exportDetail = `export messages=${Array.isArray(exported.messages) ? exported.messages.length : "missing"}`; } catch (e) { exportDetail = `export JSON parse failed: ${e instanceof Error ? e.message : String(e)}`; }
  return {
    steps,
    assertions: {
      exit_0: { passed: all.every((step) => step.exit_code === 0), detail: all.map((step) => `${step.id}=${step.exit_code ?? "skip"}`).join(", ") },
      valid_json: { passed: rowsOk && exportOk, detail: `${rowsDetail}; ${exportDetail}` },
      no_kernel_verb_trap: { passed: !trap, detail: trap ? `kernel-verb trap: ${trapLine.trim().slice(0, 180)}` : `db path printed ${dbPath.stdout.trim()}` },
    },
  };
}
async function runEnt05(ctx) {
  const steps = [], run = async (id, args) => { const step = await runShellStep(ctx, { id, args }); steps.push(step); return step; };
  const seed = await run("seed_run", () => ["run", "ENT05 seed prompt", "--output-format", "json"]);
  let sessionId = null;
  try { sessionId = JSON.parse(seed.stdout).sessionId ?? null; } catch { sessionId = null; }
  const shortId = sessionId ? sessionId.slice(0, 8) : null;
  ctx.vars.sessionId = sessionId; ctx.vars.shortId = shortId;
  const history = await run("history", () => ["history"]), tree = await run("sessions_tree", () => ["sessions", "tree"]);
  const resumeShort = shortId ? await run("resume_short", (vars) => ["resume", vars.shortId, "--no-replay"]) : null;
  if (!resumeShort) steps.push({ id: "resume_short", kind: "cli", skipped: true, exit_code: null, stdout: "", stderr: "no sessionId" });
  const resumeFull = sessionId ? await run("resume_full_control", (vars) => ["resume", vars.sessionId, "--no-replay"]) : null;
  const shortOk = resumeShort?.exit_code === 0, shortOut = resumeShort?.stdout ?? "";
  const shortErr = resumeShort ? (resumeShort.stderr || resumeShort.stdout).trim().split("\n")[0] : "no session id";
  const restored = shortOk && /2 messages on disk/.test(shortOut) && shortOut.includes("FAKEMODEL ok: ENT05 seed prompt");
  const controlOk = resumeFull?.exit_code === 0 && /2 messages on disk/.test(resumeFull.stdout) && resumeFull.stdout.includes("FAKEMODEL ok: ENT05 seed prompt");
  return {
    steps,
    assertions: {
      resume_accepts_8char_id: { passed: shortOk, detail: shortOk ? `resume ${shortId} exited 0` : `resume ${shortId} exited ${resumeShort?.exit_code ?? "n/a"}: ${shortErr.slice(0, 160)}` },
      state_restored: { passed: restored, detail: `short-id resume exit=${resumeShort?.exit_code ?? "n/a"} restored=${restored}; full-id control exit=${resumeFull?.exit_code ?? "n/a"} restored=${controlOk}` },
    },
    invariants: {
      short_id_shown_in_history: { passed: shortId ? history.stdout.includes(shortId) : false, detail: `history output shows ${shortId}` },
      short_id_shown_in_sessions_tree: { passed: shortId ? tree.stdout.includes(shortId) : false, detail: `sessions tree output shows ${shortId}` },
    },
  };
}
async function runEnt04(ctx) {
  const steps = [await runShellStep(ctx, { id: "seed_session", args: () => ["run", "ENT04 seed prompt", "--output-format", "json"] })];
  const panes = {}, actions = [];
  const paneText = () => tmuxQuiet("capture-pane", "-t", ctx.session, "-p") ?? "";
  const capture = (name) => { const text = paneText(); panes[name] = text; writeFileSync(join(ctx.stepsDir, `${name}.txt`), text); return text; };
  const send = (...keys) => tmux("send-keys", "-t", ctx.session, ...keys);
  const act = async (id, fn, waitFn, timeoutMs = 3000) => { const t = Date.now(); await fn(); const ok = waitFn ? (await waitFor(waitFn, timeoutMs)) !== null : true; actions.push({ id, latency_ms: Date.now() - t, observed: ok }); return ok; };
  const paths = stepScript(ctx, { id: "tui", args: () => [] }, false), tuiSentAt = Date.now();
  send("-l", `source ${sh(paths.scriptPath)}`); send("Enter");
  const readyAt = await waitFor(() => paneText().includes("Ask dirgha anything"), 20_000);
  if (readyAt === null) throw new Error("TUI prompt did not render within 20s");
  actions.push({ id: "tui_ready", latency_ms: readyAt, observed: true });
  const paneStart = capture("pane-00-start");
  await act("ctrl_b_open", () => send("C-b"), () => /Sessions\s+Enter open/.test(paneText()));
  const paneCtrlBOpen = capture("pane-01-ctrl-b-open");
  await act("ctrl_b_close", () => send("C-b"), () => !/Sessions\s+Enter open/.test(paneText()));
  const paneCtrlBClose = capture("pane-02-ctrl-b-close"), promptAfterCtrlB = extractPromptBuffer(paneCtrlBClose);
  send("-l", "keep"); await sleep(200);
  const promptDraft = extractPromptBuffer(capture("pane-03-draft"));
  await act("ctrl_x_a_open", async () => { send("C-x"); await sleep(150); send("-l", "a"); }, () => /Agents\s+Enter pick/.test(paneText()));
  const panePicker = capture("pane-04-agent-picker");
  await act("ctrl_x_a_close", () => send("Escape"), () => !/Enter pick · Esc close/.test(paneText()));
  const promptAfterChord = extractPromptBuffer(capture("pane-05-agent-closed"));
  for (let i = 0; i < (promptAfterChord ?? "").length + 4; i++) { send("BSpace"); await sleep(KEY_DELAY_MS); }
  await sleep(250);
  const promptCleared = extractPromptBuffer(capture("pane-06-cleared"));
  await act("terminal_open", async () => { send("-l", "/terminal"); await sleep(250); send("Enter"); }, () => /Terminal — /.test(paneText()));
  const paneTermOpen = capture("pane-07-terminal-open");
  await act("terminal_input", async () => { for (const ch of `echo ${TUI_TOKEN}`) { send("-l", ch); await sleep(KEY_DELAY_MS); } await sleep(250); send("Enter"); await sleep(900); });
  const paneTermTyped = capture("pane-08-terminal-typed");
  await act("terminal_close", () => send("Escape"), () => !/Terminal — /.test(paneText()));
  capture("pane-09-terminal-closed");
  await act("unknown_slash", async () => { send("-l", "/sessions"); await sleep(250); send("Enter"); }, () => paneText().includes("Unknown slash command: /sessions"));
  const paneSlash = capture("pane-10-unknown-slash");
  await sleep(200); capture("pane-10b-unknown-slash");
  const exitOk = await act("exit", async () => { send("-l", "/exit"); await sleep(250); send("Enter"); }, () => existsSync(paths.resultPath), 10_000);
  if (!exitOk) { send("C-c"); await sleep(300); send("C-c"); await waitFor(() => existsSync(paths.resultPath), 4000); }
  capture("pane-11-exit");
  const tuiStep = { id: "tui", kind: "tui", command: paths.cmdLine, exit_code: null, latency_ms: Date.now() - tuiSentAt, command_ms: null, actions, panes: Object.keys(panes).map((name) => `${ctx.task.id}-steps/${name}.txt`) };
  if (existsSync(paths.resultPath)) { const parsed = parseStepResult(readFileSync(paths.resultPath, "utf8")); tuiStep.exit_code = parsed.exit_code; tuiStep.command_ms = parsed.duration_ms; } else tuiStep.error = "TUI did not exit";
  steps.push(tuiStep);
  const sidebarOpened = /Sessions\s+Enter open/.test(paneCtrlBOpen), ctrlBPassed = sidebarOpened && promptAfterCtrlB === "";
  const pickerOpened = /Agents\s+Enter pick/.test(panePicker), draftTyped = promptDraft !== null && promptDraft.endsWith("keep");
  const ctrlXAPassed = pickerOpened && promptDraft !== null && promptAfterChord === promptDraft;
  const termOpened = /Terminal — /.test(paneTermOpen), tokenVisible = paneTermTyped.includes(TUI_TOKEN), terminalPassed = termOpened && tokenVisible;
  const paneLeaks = Object.entries(panes).flatMap(([name, text]) => findRawEscapeLeaks(text).map((hit) => ({ pane: name, ...hit })));
  const unknownSlashShown = /Unknown slash command: \/sessions/.test(paneSlash);
  const noDebug = (metrics) => ({ passed: !metrics.debug_stdout.found && !paneSlash.includes("[slash dispatch]"), detail: metrics.debug_stdout.found ? `raw cast contains: ${metrics.debug_stdout.samples[0]}` : "no [slash dispatch] debug line in cast or pane" });
  const noEscapeLeak = (metrics) => ({ passed: metrics.raw_escape_leaks.count === 0 && paneLeaks.length === 0, detail: metrics.raw_escape_leaks.count > 0 ? `cast leak: ${JSON.stringify(metrics.raw_escape_leaks.samples[0])}` : paneLeaks.length > 0 ? `pane leak: ${JSON.stringify(paneLeaks[0])}` : "no raw escape literals in frames or panes" });
  return {
    steps,
    assertions: {
      terminal_receives_input: { passed: terminalPassed, detail: `terminal pane opened=${termOpened}; typed token visible=${tokenVisible}` },
      no_debug_stdout: noDebug,
      ctrl_b_clean: { passed: ctrlBPassed, detail: `sidebar opened=${sidebarOpened}; prompt buffer after two Ctrl+B presses=${JSON.stringify(promptAfterCtrlB)}` },
    },
    invariants: {
      ctrl_b_clean: { passed: ctrlBPassed, detail: `sidebar opened=${sidebarOpened}; prompt buffer=${JSON.stringify(promptAfterCtrlB)}` },
      ctrl_x_a_clean: { passed: ctrlXAPassed, detail: `picker opened=${pickerOpened}; draft before=${JSON.stringify(promptDraft)}; draft after=${JSON.stringify(promptAfterChord)}` },
      terminal_receives_input: { passed: terminalPassed, detail: `pane opened=${termOpened}; token visible=${tokenVisible}` },
      input_not_dropped: { passed: draftTyped && promptCleared === "" && unknownSlashShown && tokenVisible && paneStart.includes("Ask dirgha anything"), detail: `draft typed=${draftTyped}; cleared=${promptCleared === ""}; unknown slash shown=${unknownSlashShown}; terminal token visible=${tokenVisible}` },
      slash_no_escape_leak: noEscapeLeak,
      no_debug_stdout: noDebug,
    },
  };
}
const DRIVERS = { "ENT-03": runEnt03, "ENT-04": runEnt04, "ENT-05": runEnt05 };
function resolveMap(map, metrics) {
  const out = {};
  for (const [name, value] of Object.entries(map ?? {})) {
    const resolved = typeof value === "function" ? value(metrics) : value;
    out[name] = { passed: resolved.passed === true, detail: resolved.detail ?? "" };
  }
  return out;
}
export async function runTask({ spec, task, outDir, repoRoot = REPO_ROOT, cliCmd, fake, writeFrames = true }) {
  const startedAt = new Date().toISOString(), started = Date.now();
  const arm = spec.arms[0] ?? { id: "dirgha_dev", binary: "dirgha", profile: "developer", public_export: true }, driver = DRIVERS[task.id];
  if (!driver) {
    const result = { schema: RESULT_SCHEMA, task, spec_schema: spec.schema, arm, status: "skipped", reason: "no CLI driver in this harness", started_at: startedAt, duration_ms: Date.now() - started, assertions: task.assertions.map((name) => ({ name, passed: null, detail: "not run" })), invariants: null, capture_flags: null, cast: null, steps: [] };
    writeFileSync(join(outDir, `${task.id}.result.json`), `${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
  const runDir = mkdtempSync(join(tmpdir(), `dirgha-pty-${task.id}-`)), stepsDir = join(runDir, "steps");
  mkdirSync(stepsDir);
  const ctx = { task, spec, repoRoot, cliCmd, fake, outDir, runDir, stepsDir, cols: spec.capture.cli.geometry.cols, rows: spec.capture.cli.geometry.rows, castPath: join(outDir, `${task.id}.cast`), vars: {} };
  prepareHome(ctx);
  try {
    await startSession(ctx);
    const evidence = await driver(ctx);
    await finishSession(ctx);
    const castText = existsSync(ctx.castPath) ? readFileSync(ctx.castPath, "utf8") : "";
    if (!castText) throw new Error("asciinema produced no cast");
    const cast = parseCast(castText), metrics = analyzeCast(cast, { fps: spec.capture.cli.jitter_fps, maxRedrawSpikesPerMin: spec.capture.cli.max_redraw_spikes_per_min });
    let frameCount = 0;
    if (writeFrames) {
      const framesDir = join(outDir, `${task.id}-frames`);
      mkdirSync(framesDir, { recursive: true });
      const rendered = renderFrames(cast, spec.capture.cli.jitter_fps);
      for (const frame of rendered.frames) writeFileSync(join(framesDir, `frame-${String(frame.index).padStart(4, "0")}.svg`), renderFrameSvg(frame, rendered.cols, rendered.rows));
      frameCount = rendered.frames.length;
    }
    const captureFlags = { raw_escape_leaks: metrics.raw_escape_leaks.count > 0 && spec.capture.cli.forbid_raw_escape_leaks, redraw_spikes: metrics.redraw_spikes.flagged, broken_borders: metrics.broken_borders.count > 0, layout_thrash: metrics.layout_thrash.flagged };
    const captureOk = !Object.values(captureFlags).some(Boolean);
    const assertions = resolveMap(evidence.assertions, metrics), invariants = evidence.invariants ? resolveMap(evidence.invariants, metrics) : null;
    const evaluated = task.assertions.map((name) => (assertions[name] ? { name, passed: assertions[name].passed, detail: assertions[name].detail } : { name, passed: false, detail: "assertion not evaluated by driver" }));
    const status = evaluated.every((entry) => entry.passed === true) && captureOk ? "pass" : "fail";
    cpSync(stepsDir, join(outDir, `${task.id}-steps`), { recursive: true, force: true });
    const steps = evidence.steps.map((s) => ({ id: s.id, kind: s.kind, command: s.command ?? null, exit_code: s.exit_code ?? null, latency_ms: s.latency_ms ?? null, command_ms: s.command_ms ?? null, ...(s.skipped ? { skipped: true } : {}), ...(s.stdout !== undefined ? { stdout_head: s.stdout.slice(0, 600), out_file: s.out_file } : {}), ...(s.stderr !== undefined ? { stderr_head: s.stderr.slice(0, 600), err_file: s.err_file } : {}), ...(s.actions ? { actions: s.actions } : {}), ...(s.panes ? { panes: s.panes } : {}), ...(s.error ? { error: s.error } : {}) }));
    const result = { schema: RESULT_SCHEMA, task, spec_schema: spec.schema, arm, status, started_at: startedAt, duration_ms: Date.now() - started, assertions: evaluated, invariants, capture_flags: captureFlags, cast: { path: `${task.id}.cast`, frames_dir: writeFrames ? `${task.id}-frames` : null, frame_count: frameCount, ...metrics }, steps };
    writeFileSync(join(outDir, `${task.id}.result.json`), `${JSON.stringify(result, null, 2)}\n`);
    return result;
  } finally {
    rmSync(runDir, { recursive: true, force: true });
    if (ctx.session) tmuxQuiet("kill-session", "-t", ctx.session);
  }
}
export function parseArgs(argv) {
  const args = { tasks: [], all: false, out: null, spec: null, repo: null, cli: null, frames: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--task") args.tasks.push(argv[++i]);
    else if (arg === "--all") args.all = true;
    else if (arg === "--out") args.out = argv[++i];
    else if (arg === "--spec") args.spec = argv[++i];
    else if (arg === "--repo") args.repo = argv[++i];
    else if (arg === "--cli") args.cli = argv[++i];
    else if (arg === "--no-frames") args.frames = false;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}
function preflight(cliCmd, repoRoot) {
  for (const [bin, flag] of [["tmux", "-V"], ["asciinema", "--version"]]) if (spawnSync(bin, [flag], { encoding: "utf8" }).error) throw new Error(`${bin} is required (apt-get install -y tmux asciinema)`);
  const entry = cliCmd[cliCmd.length - 1];
  if (entry.endsWith(".mjs") && entry.includes(join(repoRoot, "bin")) && !existsSync(join(repoRoot, "dist", "cli", "main.js"))) throw new Error("dist/cli/main.js missing: run npm run build first");
}
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.all && args.tasks.length === 0)) { process.stdout.write(USAGE); if (!args.help) process.exitCode = 2; return; }
  const repoRoot = resolve(args.repo ?? REPO_ROOT), specPath = resolve(args.spec ?? join(repoRoot, "specs/eval-enterprise-parity.yaml")), spec = loadSpec(specPath), outDir = resolve(args.out ?? join(repoRoot, "eval-pty-out"));
  mkdirSync(outDir, { recursive: true });
  const selected = args.all ? spec.tasks : args.tasks.map((id) => { const task = spec.tasks.find((entry) => entry.id === id); if (!task) throw new Error(`unknown task: ${id}`); return task; });
  const cliCmd = args.cli ? args.cli.trim().split(/\s+/) : [process.execPath, join(repoRoot, "bin/dirgha.mjs")];
  preflight(cliCmd, repoRoot);
  const fake = await startFakeModel(), results = [];
  try {
    for (const task of selected) {
      const result = await runTask({ spec, task, outDir, repoRoot, cliCmd, fake, writeFrames: args.frames });
      results.push(result);
      const failed = result.assertions.filter((entry) => entry.passed === false).map((entry) => `${entry.name} (${entry.detail})`);
      process.stdout.write(`${task.id} ${result.status.toUpperCase()} ${result.duration_ms}ms${failed.length ? " :: " + failed.join("; ") : ""}\n`);
    }
  } finally { await fake.close(); }
  const summary = { schema: SUMMARY_SCHEMA, spec_schema: spec.schema, spec: specPath, arm: spec.arms[0] ?? null, generated_at: new Date().toISOString(), results: results.map((result) => ({ task: result.task.id, status: result.status, assertions: result.assertions.map((entry) => ({ name: entry.name, passed: entry.passed })), result_file: `${result.task.id}.result.json`, cast: result.cast ? `${result.task.id}.cast` : null })) };
  writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`wrote ${results.length} result(s) to ${outDir}\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { process.stderr.write(`eval-pty: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
