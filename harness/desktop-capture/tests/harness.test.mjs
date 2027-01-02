import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ensureXvfb, stopXvfb, xSocketAlive } from "../capture.mjs";
import { FAKE_MODELS, fakeReply, startFakeModelServer } from "../fake-model-server.mjs";
import { COLD_START_BUDGET_MS, FRAME_DROP_GAP_MS, LATENCY_BUDGET_MS, RESULT_SCHEMA, VIDEO_FPS, WORKFLOWS, finalizeWorkflow, summarizeLatency, summarizeRun, validateResult } from "../metrics.mjs";
import { SCENARIOS, createScenario } from "../scenario.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const derived = ["input_to_paint_under_100ms", "zero_frame_drops", "zero_console_errors", "zero_unhandled_rejections"];

test("workflow catalog covers the ten GUI workflows with spec assertion names", () => {
  assert.equal(WORKFLOWS.length, 10);
  assert.deepEqual(WORKFLOWS.map((workflow) => workflow.id), SCENARIOS);
  const names = new Set(WORKFLOWS.flatMap((workflow) => workflow.assertions));
  for (const required of ["cold_start_under_3s", "transcript_md_valid", "input_to_paint_under_100ms", "zero_frame_drops", "approval_drawer_fires", "tree_renders_cleanly"]) assert.ok(names.has(required), `missing assertion ${required}`);
  assert.deepEqual([VIDEO_FPS, LATENCY_BUDGET_MS, COLD_START_BUDGET_MS, FRAME_DROP_GAP_MS], [60, 100, 3000, 30]);
});

test("summarizeLatency and finalizeWorkflow derive latency, frame-drop, error and rejection assertions", () => {
  assert.deepEqual(summarizeLatency([]), { count: 0, p50: null, p95: null, max: null, overThreshold: 0, thresholdMs: 100, pass: false });
  const fast = summarizeLatency([10, 12, 14, 16, 18, 20, 22, 24, 26, 28]);
  assert.deepEqual([fast.count, fast.max, fast.overThreshold, fast.pass], [10, 28, 0, true]);
  const slow = summarizeLatency([{ kind: "key", ms: 40 }, { kind: "key", ms: 140 }]);
  assert.deepEqual([slow.overThreshold, slow.max, slow.pass], [1, 140, false]);
  const def = { id: "sample", title: "Sample", assertions: ["cold_start_under_3s", ...derived] };
  const pass = finalizeWorkflow(def, { assertions: { cold_start_under_3s: { pass: true, detail: { firstReadyAtMs: 420 } } }, latency: [{ kind: "key", ms: 30 }], frameDrops: 0, maxFrameGap: 17, consoleErrors: [], rejections: [] });
  assert.equal(pass.status, "pass");
  assert.equal(pass.assertions.zero_frame_drops.detail.maxFrameGapMs, 17);
  const fail = finalizeWorkflow(def, { assertions: { cold_start_under_3s: { pass: false } }, latency: [{ kind: "wheel", ms: 130 }], frameDrops: 2, dropGaps: [33, 50], maxFrameGap: 50, consoleErrors: [{ kind: "console", text: "boom" }], rejections: ["TypeError: nope"], failure: "page crashed" });
  assert.equal(fail.status, "fail");
  for (const name of [...derived, "workflow_completed"]) assert.equal(fail.assertions[name].pass, false, name);
  assert.deepEqual(fail.assertions.zero_frame_drops.detail, { frameDrops: 2, dropGaps: [33, 50], maxFrameGapMs: 50 });
  const notRecorded = finalizeWorkflow({ id: "y", title: "Y", assertions: ["cold_start_under_3s"] }, {});
  assert.deepEqual([notRecorded.status, notRecorded.assertions.cold_start_under_3s.detail], ["fail", "assertion not recorded"]);
});

test("summarizeRun and validateResult accept a complete ten-workflow result", () => {
  const workflows = WORKFLOWS.map((def) => finalizeWorkflow(def, { assertions: Object.fromEntries(def.assertions.filter((name) => !derived.includes(name)).map((name) => [name, { pass: true }])), latency: [{ kind: "key", ms: 20 }], frameDrops: 0, consoleErrors: [], rejections: [] }));
  const result = { schema: RESULT_SCHEMA, capture: { video: { fps: 60 } }, workflows, summary: summarizeRun(workflows) };
  assert.deepEqual(validateResult(result), []);
  assert.deepEqual(result.summary, { total: 10, passed: 10, failed: 0, failedWorkflows: [], failedAssertions: [] });
  workflows[0] = { ...workflows[0], status: "fail", assertions: { ...workflows[0].assertions, cold_start_under_3s: { pass: false } } };
  assert.deepEqual(summarizeRun(workflows).failedWorkflows, ["cold-start"]);
  assert.deepEqual(validateResult({ ...result, workflows, capture: { video: { fps: 30 } } }), ["video fps is not 60"]);
  assert.ok(validateResult({ schema: "other", workflows: [] }).length >= 2);
});

test("scenario fixtures keep contiguous event sequences and consistent entities", () => {
  for (const name of SCENARIOS) {
    const scenario = createScenario(name);
    for (const [threadId, events] of Object.entries(scenario.eventsByThread)) {
      assert.deepEqual(events.map((event) => event.sequence), events.map((_, index) => index + 1), `${name}:${threadId}`);
      assert.ok(events.every((event) => event.threadId === threadId));
    }
    for (const approval of scenario.approvals) {
      const events = scenario.eventsByThread[approval.threadId];
      assert.ok(events.some((event) => event.payload.approval?.id === approval.id) && events.some((event) => event.payload.item?.id === approval.itemId && event.payload.item.kind === "approval_request"));
    }
  }
  assert.equal(createScenario("cold-start").threads.length, 0);
  assert.equal(createScenario("session-sidebar").threads.filter((thread) => thread.parentThreadId === null).length, 2);
  const tree = createScenario("subagent-tree").threads;
  assert.deepEqual([tree.find((thread) => thread.id === "thread-child").parentThreadId, tree.find((thread) => thread.id === "thread-grandchild").parentThreadId], ["thread-main", "thread-child"]);
  const diffs = createScenario("diff-view").diffs;
  assert.equal(diffs.length, 2);
  for (const file of diffs) for (const hunk of file.hunks) assert.ok(hunk.lines.some((line) => line.kind === "addition") && hunk.lines.some((line) => line.kind === "deletion"));
});

test("fake model endpoint serves models, echoes prompts, confirms attachments and sets CORS", async () => {
  assert.equal(fakeReply("fake-fast", "hello there"), "FAKEMODEL[fake-fast] echo: hello there");
  assert.equal(fakeReply("fake-reasoner", "summarize notes.txt\n\nAttached workspace context:\n- notes.txt"), "FAKEMODEL[fake-reasoner] saw attached file notes.txt");
  const server = await startFakeModelServer();
  try {
    const models = await fetch(`${server.baseUrl}/models`).then((response) => response.json());
    assert.deepEqual(models.data.map((model) => model.id), FAKE_MODELS);
    const completion = await fetch(`${server.baseUrl}/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "fake-reasoner", messages: [{ role: "user", content: "ping" }] }) });
    assert.equal(completion.headers.get("access-control-allow-origin"), "*");
    assert.equal((await completion.json()).choices[0].message.content, "FAKEMODEL[fake-reasoner] echo: ping");
    const posts = server.calls.filter((call) => call.method === "POST");
    assert.deepEqual([posts.length, posts[0].model], [1, "fake-reasoner"]);
    assert.equal((await fetch(`${server.baseUrl}/nope`)).status, 404);
    assert.equal((await fetch(`${server.baseUrl}/chat/completions`, { method: "OPTIONS" })).status, 204);
  } finally {
    await server.close();
  }
});

test("entry mounts the real desktop App and capture drives Xvfb + 60 fps x11grab", () => {
  const entry = readFileSync(path.join(root, "entry.tsx"), "utf8");
  assert.ok(entry.includes('from "../../desktop/src/App"') && entry.includes("createCaptureRuntime"));
  const capture = readFileSync(path.join(root, "capture.mjs"), "utf8");
  for (const token of ["x11grab", "libx264", "Xvfb", "addInitScript(PROBE_SOURCE)", "desktop-capture.mp4"]) assert.ok(capture.includes(token), token);
});

test("xSocketAlive rejects missing and stale sockets and accepts a live unix socket", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dirgha-xvfb-probe-"));
  try {
    const missing = path.join(dir, "X70");
    assert.equal(await xSocketAlive(missing), false);
    writeFileSync(missing, "");
    assert.equal(await xSocketAlive(missing), false);
    if (process.platform === "win32") return t.skip("unix domain sockets are not available on Windows");
    const live = path.join(dir, "X71");
    const server = createServer();
    await new Promise((resolve) => server.listen(live, resolve));
    try {
      assert.equal(await xSocketAlive(live), true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    assert.equal(await xSocketAlive(live), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureXvfb replaces a stale socket, reuses a live one and stopXvfb cleans up what it spawned", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dirgha-xvfb-ensure-"));
  try {
    const staleSocket = path.join(dir, "X72");
    writeFileSync(staleSocket, "");
    const spawned = [];
    const fakeSpawn = (command, args) => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.kill = (signal) => { child.killed = signal; child.exitCode = signal === "SIGKILL" ? 137 : 0; child.emit("exit", child.exitCode, signal); return true; };
      spawned.push({ command, args, child });
      writeFileSync(staleSocket, "");
      return child;
    };
    const started = await ensureXvfb(":72", 640, 480, { spawnProcess: fakeSpawn, socketDir: dir });
    assert.deepEqual([started.spawned, started.socket, spawned.length, spawned[0].command], [true, staleSocket, 1, "Xvfb"]);
    assert.deepEqual(spawned[0].args.slice(0, 4), [":72", "-screen", "0", "640x480x24"]);
    await stopXvfb(started);
    assert.equal(spawned[0].child.killed, "SIGTERM");
    assert.equal(existsSync(staleSocket), false);

    const liveSocket = path.join(dir, "X73");
    writeFileSync(liveSocket, "");
    const reused = await ensureXvfb(":73", 640, 480, { socketDir: dir, probe: async () => true, spawnProcess: () => { throw new Error("must not spawn while a live X server owns the socket"); } });
    assert.deepEqual([reused.spawned, reused.socket], [false, liveSocket]);
    assert.equal(existsSync(liveSocket), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
