/**
 * ACP host: a real protocol client against a real stdio agent, and the gate in
 * front of every tool call it asks for.
 *
 * The agent here is `test/fixtures/fake-acp-agent.mjs` — a separate process
 * that speaks JSON-RPC over stdin/stdout, asks permission the way the protocol
 * says, and reports back what it was told. The policy engine is the CLI's own
 * built engine, loaded from `dist/`, so an `rm -rf` is refused by the same code
 * that refuses it in `dirgha ask`.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { startTestServer, api, type TestServer } from "./support.ts";
import { seedTeam, type Team } from "./team-helpers.ts";
import { ensureBuiltCli, skipUnlessBuilt } from "./built-cli.ts";

const FAKE_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));

// Build the CLI from dist/ during file load (not inside a timed test) when
// it is missing; if that is impossible every test below named-skips with
// needs_built_cli instead of failing on the missing artifact.
await ensureBuiltCli();

interface SseFrame {
  event: string;
  data: Record<string, unknown>;
}

function parseFrames(text: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of text.split("\n\n")) {
    const lines = block.split("\n");
    const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
    const data = lines.find((line) => line.startsWith("data: "))?.slice(6);
    if (!event || !data) continue;
    frames.push({ event, data: JSON.parse(data) as Record<string, unknown> });
  }
  return frames;
}

interface Harness {
  server: TestServer;
  team: Team;
  cwd: string;
  report: string;
  /** Abort every session (which kills its agent) and close the server. */
  close(): Promise<void>;
}

async function harness(plan: string, overrides: Parameters<typeof startTestServer>[0] = {}): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "dirgha-acp-test-"));
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true });
  const report = join(root, "agent-report.jsonl");
  const server = await startTestServer(overrides);
  server.config.acp.agentCommand = process.execPath;
  server.config.acp.agentArgs = [FAKE_AGENT];
  server.config.acp.agentEnv = { ACP_FAKE_PLAN: plan, ACP_FAKE_REPORT: report };
  server.config.acp.defaultCwd = cwd;
  server.config.acp.allowCustomCwd = true;
  const team = await seedTeam(server, "ACP workspace");
  const close = async (): Promise<void> => {
    const listed = await api<{ sessions: Array<{ id: string }> }>(
      server.baseUrl,
      "GET",
      `/api/v1/acp/sessions?workspaceId=${team.workspaceId}`,
      { cookie: team.owner.cookie },
    ).catch(() => null);
    for (const session of listed?.body.sessions ?? []) {
      await api(server.baseUrl, "POST", `/api/v1/acp/sessions/${session.id}/abort`, {
        cookie: team.owner.cookie,
        csrf: team.owner.csrfToken,
      }).catch(() => undefined);
    }
    await server.close();
  };
  return { server, team, cwd, report, close };
}

async function createSession(h: Harness, extra: Record<string, unknown> = {}) {
  const response = await api(h.server.baseUrl, "POST", "/api/v1/acp/sessions", {
    body: {
      workspaceId: h.team.workspaceId,
      ...extra,
    },
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { session: { id: string; cwd: string; agent: string } }).session;
}

async function prompt(h: Harness, sessionId: string, text = "do the thing") {
  const response = await api(h.server.baseUrl, "POST", `/api/v1/acp/sessions/${sessionId}/prompt`, {
    body: { text },
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return parseFrames(String(response.body));
}

function reportEntries(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function waitFor(condition: () => boolean, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (condition()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error("condition not met in time"));
      setTimeout(tick, 50);
    };
    tick();
  });
}

test("session requests cannot replace the operator-configured agent", { timeout: 120_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("edit");
  t.after(() => h.close());
  const session = await createSession(h, {
    agentCommand: process.execPath,
    agentArgs: ["-e", "process.exit(0)"],
  });
  assert.match(session.agent, /fake-acp/);
  assert.doesNotMatch(session.agent, /process\.exit/);
});

test("custom working directories are rejected unless the operator enables them", { timeout: 120_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("edit");
  t.after(() => h.close());
  h.server.config.acp.allowCustomCwd = false;
  const response = await api(h.server.baseUrl, "POST", "/api/v1/acp/sessions", {
    body: { workspaceId: h.team.workspaceId, cwd: h.cwd },
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
  assert.equal(response.status, 400);
  assert.match(JSON.stringify(response.body), /custom working directories are disabled/);
});

test("a permitted edit inside the workspace is allowed and traced", { timeout: 120_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("edit");
  t.after(() => h.close());

  const session = await createSession(h, { cwd: h.cwd });
  const frames = await prompt(h, session.id);

  const toolEnd = frames.find((frame) => frame.event === "tool_end");
  assert.ok(toolEnd, "the gate reported a tool decision");
  assert.equal(toolEnd.data.verdict, "ALLOW");
  assert.equal(toolEnd.data.ruleId, "acp.allow.workspace_write");

  const decision = frames.find((frame) => frame.event === "trace" && frame.data.type === "policy_decision");
  assert.ok(decision, "the decision became a trace entry");
  const entry = decision.data.entry as Record<string, unknown>;
  assert.equal(entry.verdict, "ALLOW");
  assert.match(String(entry.reason), /inside the session sandbox/);

  const done = frames.find((frame) => frame.event === "done");
  assert.ok(done, "the turn ended");
  assert.equal(done.data.stopReason, "end_turn");

  const agentView = reportEntries(h.report).find((entry) => entry.type === "permission");
  assert.equal(agentView?.granted, true, "the agent was granted the permission it asked for");

  const aborted = await api(h.server.baseUrl, "POST", `/api/v1/acp/sessions/${session.id}/abort`, {
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
  assert.equal(aborted.status, 200);
  const sealed = (aborted.body as { session: { sealedTraceRowId: string } }).session.sealedTraceRowId;
  assert.ok(sealed, "the session sealed one trace");

  const ledger = h.server.repo.listTraces(h.team.workspaceId);
  const stored = ledger.find((row) => row.id === sealed);
  assert.ok(stored, "the sealed trace is in the ledger");
  assert.equal(stored.valid, 1, `trace must verify: ${stored.verificationReason ?? ""}`);
});

test("a write outside the workspace is still refused at the gate", { timeout: 120_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("edit-outside");
  t.after(() => h.close());

  const session = await createSession(h, { cwd: h.cwd });
  const frames = await prompt(h, session.id, "edit-outside: escape the sandbox");

  const toolEnd = frames.find((frame) => frame.event === "tool_end");
  assert.ok(toolEnd, "the gate reported a tool decision");
  assert.equal(toolEnd.data.verdict, "REFUSE");
  assert.equal(toolEnd.data.ruleId, "lokahi.workspace_confinement");

  const done = frames.find((frame) => frame.event === "done");
  assert.equal(done?.data.stopReason, "refusal", "the agent saw a refusal, not a hang");

  const agentView = reportEntries(h.report).find((entry) => entry.type === "permission");
  assert.equal(agentView?.granted, false, "the agent was told no");
  assert.equal(agentView?.ruleId, "lokahi.workspace_confinement");

  await api(h.server.baseUrl, "POST", `/api/v1/acp/sessions/${session.id}/abort`, {
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
});

test("a destructive shell command is denied at the gate, with the reason", { timeout: 120_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("shell");
  t.after(() => h.close());

  const session = await createSession(h, { cwd: h.cwd });
  const frames = await prompt(h, session.id, "clean the disk");

  const toolEnd = frames.find((frame) => frame.event === "tool_end");
  assert.ok(toolEnd);
  assert.equal(toolEnd.data.verdict, "REFUSE");
  assert.equal(toolEnd.data.ruleId, "lokahi.destructive_shell");
  assert.match(String(toolEnd.data.reason), /destructive shell command refused/i);

  const done = frames.find((frame) => frame.event === "done");
  assert.equal(done?.data.stopReason, "refusal", "the agent saw a refusal, not a hang");

  const agentView = reportEntries(h.report).find((entry) => entry.type === "permission");
  assert.equal(agentView?.granted, false, "the agent was told no");
  assert.match(String(agentView?.reason), /destructive shell command refused/i);
  assert.equal(agentView?.ruleId, "lokahi.destructive_shell");

  await api(h.server.baseUrl, "POST", `/api/v1/acp/sessions/${session.id}/abort`, {
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
});

test("an escalated action waits for a human, then the agent proceeds", { timeout: 120_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("escalate");
  t.after(() => h.close());

  const session = await createSession(h, { cwd: h.cwd });
  const streaming = prompt(h, session.id, "push the branch");

  // The approval exists, pending, with its window.
  await waitFor(() => h.server.repo.listApprovals(h.team.workspaceId, {}).length > 0);
  const pending = h.server.repo.listApprovals(h.team.workspaceId, { status: "pending" })[0];
  assert.ok(pending, "a real approval was requested");

  const decided = await api(h.server.baseUrl, "POST", `/api/v1/approvals/${pending.id}/decide`, {
    body: { decision: "approve" },
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));

  const frames = await streaming;
  const toolEnd = frames.find((frame) => frame.event === "tool_end");
  assert.equal(toolEnd?.data.verdict, "ALLOW");
  assert.equal(toolEnd?.data.approvalId, pending.id);

  const approvalEntry = frames.find((frame) => frame.event === "trace" && frame.data.type === "policy_decision");
  assert.ok(approvalEntry);

  const agentView = reportEntries(h.report).find((entry) => entry.type === "permission");
  assert.equal(agentView?.granted, true);

  const aborted = await api(h.server.baseUrl, "POST", `/api/v1/acp/sessions/${session.id}/abort`, {
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
  const sealed = (aborted.body as { session: { sealedTraceRowId: string } }).session.sealedTraceRowId;
  const row = h.server.repo.listTraces(h.team.workspaceId).find((trace) => trace.id === sealed);
  assert.ok(row);
  assert.match(row.bundleJson, /"kind":"approval"/);
  assert.equal(row.valid, 1);
});

test("silence past the 45-second window is a refusal", { timeout: 120_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("escalate", { approvalTtlSeconds: 1 });
  t.after(() => h.close());

  const session = await createSession(h, { cwd: h.cwd });
  const frames = await prompt(h, session.id, "push the branch");

  const toolEnd = frames.find((frame) => frame.event === "tool_end");
  assert.equal(toolEnd?.data.verdict, "REFUSE");
  assert.match(String(toolEnd?.data.reason), /expired unapproved/i);

  const agentView = reportEntries(h.report).find((entry) => entry.type === "permission");
  assert.equal(agentView?.granted, false, "expiry denies the agent");
  assert.match(String(agentView?.reason), /silence is refusal/i);

  const approval = h.server.repo.listApprovals(h.team.workspaceId, {})[0];
  assert.match(String(approval?.status), /expired/, "the window closed with no decision");

  await api(h.server.baseUrl, "POST", `/api/v1/acp/sessions/${session.id}/abort`, {
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
});

test("abort kills the agent process, leaving no orphan", { timeout: 120_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("hang");
  t.after(() => h.close());

  const session = await createSession(h, { cwd: h.cwd });
  const streaming = prompt(h, session.id, "work forever");
  await waitFor(() => reportEntries(h.report).some((entry) => entry.type === "hung"));
  const pid = Number(reportEntries(h.report).find((entry) => entry.type === "start")?.pid);
  assert.ok(pid > 0, "the agent reported its pid");
  assert.doesNotThrow(() => process.kill(pid, 0), "the agent is running before the abort");

  const aborted = await api(h.server.baseUrl, "POST", `/api/v1/acp/sessions/${session.id}/abort`, {
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
  assert.equal(aborted.status, 200);
  const snapshot = (aborted.body as { session: { phase: string; sealedTraceRowId: string | null } }).session;
  assert.equal(snapshot.phase, "closed");
  assert.ok(snapshot.sealedTraceRowId, "an aborted session still ends in a trace");

  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  await streaming.catch(() => undefined);
});

test("a malformed frame becomes a typed error and the session is cleaned up", { timeout: 120_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("malformed");
  t.after(() => h.close());

  const session = await createSession(h, { cwd: h.cwd });
  const frames = await prompt(h, session.id, "break the frame");

  const error = frames.find((frame) => frame.event === "error");
  assert.ok(error, "the console saw a typed error frame");
  assert.equal(error.data.code, "protocol_error");
  assert.match(String(error.data.message), /not JSON/i);

  const snapshot = await api(h.server.baseUrl, "GET", `/api/v1/acp/sessions/${session.id}`, {
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
  assert.equal((snapshot.body as { session: { phase: string } }).session.phase, "failed");
});

test("the gate answers before an agent can act: no session, no permission", { timeout: 120_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("edit");
  t.after(() => h.close());
  const response = await api(h.server.baseUrl, "POST", "/api/v1/acp/sessions", {
    body: { workspaceId: h.team.workspaceId },
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
  const session = (response.body as { session: { id: string } }).session;
  const anonymous = await api(h.server.baseUrl, "POST", `/api/v1/acp/sessions/${session.id}/prompt`, {
    body: { text: "hello" },
  });
  assert.equal(anonymous.status, 401);
  await api(h.server.baseUrl, "POST", `/api/v1/acp/sessions/${session.id}/abort`, {
    cookie: h.team.owner.cookie,
    csrf: h.team.owner.csrfToken,
  });
});


// GET /api/v1/acp/sessions/:id/events — the live stream the console reads.
test("the session event stream opens with a ready frame", { timeout: 60_000 }, async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const h = await harness("edit");
  t.after(() => h.close());
  const session = await createSession(h, { cwd: h.cwd });

  const controller = new AbortController();
  const response = await fetch(`${h.server.baseUrl}/api/v1/acp/sessions/${session.id}/events`, {
    headers: { cookie: h.team.owner.cookie, accept: "text/event-stream" },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);

  const reader = response.body?.getReader();
  assert.ok(reader, "an event stream must carry a body");
  const first = await reader.read();
  const chunk = new TextDecoder().decode(first.value ?? new Uint8Array());
  assert.match(chunk, /event: ready/, "the stream announces itself before any work starts");
  assert.match(chunk, new RegExp(session.id), "the ready frame names the session it belongs to");

  controller.abort();
  await reader.cancel().catch(() => undefined);
});
