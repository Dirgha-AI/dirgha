/**
 * The gate: every MCP tool call routed through the policy engine.
 *
 * A read-only tool runs and is traced. A destructive tool is refused before the
 * server is touched, and the reason is recorded. An unclassifiable tool opens a
 * real approval and does not run. A server that dies mid-call produces a typed
 * error and a failure entry rather than a hang.
 */

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { AppContext } from "../src/http/context.ts";
import { Router } from "../src/http/router.ts";
import { McpStdioClient } from "../src/mcp/client.ts";
import { assessTool, callToolGated } from "../src/mcp/gate.ts";
import { McpError } from "../src/mcp/errors.ts";
import { startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

const FAKE_SERVER = join(import.meta.dirname, "fixtures", "mcp-fake-server.mjs");

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
  ctx: AppContext;
  client: McpStdioClient;
  tools: Awaited<ReturnType<McpStdioClient["listTools"]>>;
}

async function fixture(mode = "normal"): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "MCP");
  const client = new McpStdioClient({
    command: process.execPath,
    args: [FAKE_SERVER],
    env: { FAKE_MCP_MODE: mode },
    connectTimeoutMs: 20_000,
    requestTimeoutMs: 20_000,
  });
  await client.connect();
  const tools = await client.listTools();
  // The gate needs config, repo, events and a clock; it never routes a request,
  // so an empty router is honest here.
  const ctx: AppContext = {
    config: server.config,
    repo: server.repo,
    events: server.events,
    router: new Router(),
    now: () => new Date(),
  };
  return { server, owner, workspaceId: workspace.id, ctx, client, tools };
}

async function close(fx: Fixture): Promise<void> {
  await fx.client.shutdown();
  await fx.server.close();
}

const openFixtures: Array<() => Promise<void>> = [];
after(async () => {
  while (openFixtures.length > 0) await (openFixtures.pop() as () => Promise<void>)().catch(() => {});
});

async function open(mode = "normal"): Promise<Fixture> {
  const fx = await fixture(mode);
  openFixtures.push(() => close(fx));
  return fx;
}

describe("mcp: gate verdicts", () => {
  it("runs a read-only tool, returns its result and traces the allow", async () => {
    const fx = await open();
    const result = await callToolGated(fx.ctx, fx.client, fx.tools, {
      workspaceId: fx.workspaceId,
      tool: "list_notes",
      args: {},
      requestedBy: fx.owner.user.id,
    });

    assert.equal(result.verdict, "ALLOW");
    assert.equal(result.riskClass, "read-only");
    assert.match(result.traceId, /^trc_/);
    assert.ok(result.result, "the tool result is returned");

    const entry = entryOf(fx, result.traceId);
    assert.equal(entry.subject, "mcp.tool_call");
    assert.equal(entry.verdict, "ALLOW");

    await close(fx);
  });

  it("refuses a destructive tool without ever calling the server", async () => {
    const fx = await open();
    const result = await callToolGated(fx.ctx, fx.client, fx.tools, {
      workspaceId: fx.workspaceId,
      tool: "delete_everything",
      args: { target: "." },
      requestedBy: fx.owner.user.id,
    });

    assert.equal(result.verdict, "REFUSE");
    assert.equal(result.ruleId, "deny.mcp_destructive_shell");
    assert.match(result.reason, /delete_everything/);
    assert.equal(result.result, undefined, "a refused tool returns no result");

    const entry = entryOf(fx, result.traceId);
    assert.equal(entry.verdict, "REFUSE");
    assert.match(entry.reason ?? "", /never run unattended|refused, not approved/);

    await close(fx);
  });

  it("refuses a credential tool and a secret-file path", async () => {
    const fx = await open();
    const credentials = await callToolGated(fx.ctx, fx.client, fx.tools, {
      workspaceId: fx.workspaceId,
      tool: "read_secret",
      args: { name: "stripe" },
    });
    assert.equal(credentials.verdict, "REFUSE");
    assert.equal(credentials.ruleId, "deny.mcp_credential_access");

    const secretPath = await callToolGated(fx.ctx, fx.client, fx.tools, {
      workspaceId: fx.workspaceId,
      tool: "write_file",
      args: { path: ".env", content: "X=1" },
    });
    assert.equal(secretPath.verdict, "REFUSE", "the class only escalates; the file rule refuses");
    assert.equal(secretPath.ruleId, "deny.secret_file");

    await close(fx);
  });

  it("opens a real approval for an unclassifiable tool instead of running it", async () => {
    const fx = await open();
    const result = await callToolGated(fx.ctx, fx.client, fx.tools, {
      workspaceId: fx.workspaceId,
      tool: "zx9",
      args: { whatever: true },
      requestedBy: fx.owner.user.id,
    });

    assert.equal(result.verdict, "ESCALATE");
    assert.equal(result.riskClass, "unknown");
    assert.equal(result.result, undefined, "an escalated tool does not run");
    assert.match(result.approvalId ?? "", /^apr_/);

    const approval = fx.server.repo.approvalById(approvalIdOf(result.approvalId));
    assert.equal(approval?.status, "pending");
    assert.equal(approval?.target, "zx9");
    assert.equal(approval?.action, "tools/call");
    assert.equal(approval?.workspaceId, fx.workspaceId);
    assert.equal(approval?.ruleId, "escalate.mcp_unknown_tool");

    // The approval is decidable through the existing API, which is the point.
    const decided = await apiDecide(fx, result.approvalId as string);
    assert.equal(decided.status, 200, `decide returned ${decided.status}: ${JSON.stringify(decided.body)}`);

    await close(fx);
  });

  it("opens an approval for a write and executes it once approved, blocking tamper or replay", async () => {
    const fx = await open();
    const args = { path: "notes/today.md", content: "hello" };
    const escalated = await callToolGated(fx.ctx, fx.client, fx.tools, {
      workspaceId: fx.workspaceId,
      tool: "write_file",
      args,
      requestedBy: fx.owner.user.id,
    });
    assert.equal(escalated.verdict, "ESCALATE");
    assert.equal(escalated.riskClass, "write-local");
    assert.match(escalated.approvalId ?? "", /^apr_/);
    assert.equal(escalated.result, undefined);

    const approvalId = escalated.approvalId as string;

    // Cannot bypass while still pending
    await assert.rejects(
      callToolGated(fx.ctx, fx.client, fx.tools, {
        workspaceId: fx.workspaceId,
        tool: "write_file",
        args,
        approvalId,
        requestedBy: fx.owner.user.id,
      }),
      (err: unknown) => err instanceof Error && /pending/i.test(err.message),
    );

    const decided = await apiDecide(fx, approvalId);
    assert.equal(decided.status, 200);

    // Refused tools can never be bypassed with an approvalId
    const refusedAnyway = await callToolGated(fx.ctx, fx.client, fx.tools, {
      workspaceId: fx.workspaceId,
      tool: "delete_everything",
      args: { target: "." },
      approvalId,
      requestedBy: fx.owner.user.id,
    });
    assert.equal(refusedAnyway.verdict, "REFUSE");
    assert.equal(refusedAnyway.result, undefined);

    // Tampered arguments are rejected before consuming the approval
    await assert.rejects(
      callToolGated(fx.ctx, fx.client, fx.tools, {
        workspaceId: fx.workspaceId,
        tool: "write_file",
        args: { path: "notes/other.md", content: "evil" },
        approvalId,
        requestedBy: fx.owner.user.id,
      }),
      (err: unknown) => err instanceof Error && /does not match/i.test(err.message),
    );

    // Exact approved arguments succeed once
    const executed = await callToolGated(fx.ctx, fx.client, fx.tools, {
      workspaceId: fx.workspaceId,
      tool: "write_file",
      args,
      approvalId,
      requestedBy: fx.owner.user.id,
    });
    assert.equal(executed.verdict, "ALLOW");
    assert.equal(executed.approvalId, approvalId);
    assert.ok(executed.result !== undefined, "approved execution returns server result");

    // Replaying the consumed approval fails
    await assert.rejects(
      callToolGated(fx.ctx, fx.client, fx.tools, {
        workspaceId: fx.workspaceId,
        tool: "write_file",
        args,
        approvalId,
        requestedBy: fx.owner.user.id,
      }),
      (err: unknown) => err instanceof Error && /already been used/i.test(err.message),
    );

    await close(fx);
  });

  it("refuses a tool the server does not list", async () => {
    const fx = await open();
    const risk = assessTool(fx.tools, "not_a_tool", {});
    assert.equal(risk.verdict, "REFUSE");
    assert.equal(risk.ruleId, "deny.mcp_unlisted_tool");

    await close(fx);
  });
});

describe("mcp: gate under a broken server", () => {
  it("reports a server that dies mid-call as a typed error and traces the failure", async () => {
    const fx = await open("die_on_call");
    const started = Date.now();
    await assert.rejects(
      callToolGated(fx.ctx, fx.client, fx.tools, {
        workspaceId: fx.workspaceId,
        tool: "list_notes",
        args: {},
        requestedBy: fx.owner.user.id,
      }),
      (error: unknown) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, "mcp_server_exited");
        return true;
      },
    );
    assert.ok(Date.now() - started < 15_000, "the call failed on the exit, not on a timeout");

    const failure = allEntries(fx).find((entry) => entry.subject === "mcp.tool_call_failed");
    assert.ok(failure, "the failed call is recorded");
    assert.equal(failure?.verdict, "INFO");

    await close(fx);
  });
});

// ── helpers ────────────────────────────────────────────────────────────────

interface TraceEntryView {
  subject?: string;
  verdict?: string;
  reason?: string;
}

/** `appendSignedTrace` writes one signed bundle per entry. */
function entryOf(fx: Fixture, traceId: string): TraceEntryView {
  const row = fx.server.repo.traceById(traceId);
  assert.ok(row, "the trace bundle exists");
  return (JSON.parse(row.bundleJson) as { entries?: TraceEntryView[] }).entries?.[0] ?? {};
}

function allEntries(fx: Fixture): TraceEntryView[] {
  return fx.server.repo.listTraces(fx.workspaceId, 100).flatMap((row) => {
    try {
      return (JSON.parse(row.bundleJson) as { entries?: TraceEntryView[] }).entries ?? [];
    } catch {
      return [];
    }
  });
}

function approvalIdOf(id: string | undefined): string {
  assert.ok(id, "an approval id was returned");
  return id as string;
}

async function apiDecide(fx: Fixture, approvalId: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${fx.server.baseUrl}/api/v1/approvals/${approvalId}/decide`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: fx.owner.cookie,
      "x-dirgha-csrf": fx.owner.csrfToken,
    },
    body: JSON.stringify({ decision: "approve", note: "checked the tool" }),
  });
  const body = (await response.json().catch(() => ({}))) as unknown;
  return { status: response.status, body };
}
