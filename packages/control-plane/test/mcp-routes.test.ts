/**
 * The MCP registry over HTTP: who may register a server, what a list hides, and
 * that a call always goes through the gate rather than straight to the server.
 */

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

const FAKE_SERVER = join(import.meta.dirname, "fixtures", "mcp-fake-server.mjs");
const MASTER_KEY = "9f".repeat(32);

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  viewer: AuthSession;
  workspaceId: string;
  serverId: string;
}

let fixture: Fixture;

async function call<T = unknown>(
  method: string,
  path: string,
  session: AuthSession,
  body?: unknown,
): Promise<{ status: number; body: T; text: string }> {
  const result = await api<T>(fixture.server.baseUrl, method, path, {
    body,
    cookie: session.cookie,
    csrf: method === "GET" ? undefined : session.csrfToken,
  });
  return { status: result.status, body: result.body, text: JSON.stringify(result.body ?? "") };
}

async function callRaw(method: string, path: string, session: AuthSession, body?: unknown): Promise<{ status: number; text: string }> {
  const result = await api<unknown>(fixture.server.baseUrl, method, path, {
    body,
    cookie: session.cookie,
    csrf: method === "GET" ? undefined : session.csrfToken,
  });
  return { status: result.status, text: JSON.stringify(result.body ?? "") };
}

before(async () => {
  const server = await startTestServer({ masterKey: MASTER_KEY });
  server.config.mcp.allowedServers = [{
    name: "notes",
    command: process.execPath,
    args: [FAKE_SERVER],
    envKeys: ["FAKE_MCP_MODE"],
  }];
  const owner = await registerUser(server, "mcp-owner@example.com");
  const viewer = await registerUser(server, "mcp-viewer@example.com");
  const workspace = await createWorkspace(server, owner, "MCP Registry");
  await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
  fixture = { server, owner, viewer, workspaceId: workspace.id, serverId: "" };
});

after(async () => {
  await fixture.server.close();
});

describe("mcp server registry", () => {
  it("registers a server and never returns its sealed environment values", async () => {
    const created = await callRaw("POST", "/api/v1/mcp/servers", fixture.owner, {
      workspaceId: fixture.workspaceId,
      name: "notes",
      command: process.execPath,
      args: [FAKE_SERVER],
      env: { FAKE_MCP_MODE: "normal" },
    });
    assert.equal(created.status, 201, created.text);
    assert.ok(!created.text.includes("normal"), "the environment value leaked into the response");
    const parsed = JSON.parse(created.text) as { server: { id: string; envKeys: string[] } };
    assert.deepEqual(parsed.server.envKeys, ["FAKE_MCP_MODE"]);
    fixture.serverId = parsed.server.id;

    const listed = await callRaw("GET", `/api/v1/mcp/servers?workspaceId=${fixture.workspaceId}`, fixture.owner);
    assert.equal(listed.status, 200);
    assert.ok(listed.text.includes("notes"));
    assert.ok(!listed.text.includes("normal"));
  });

  it("refuses a duplicate name with a typed conflict", async () => {
    const again = await callRaw("POST", "/api/v1/mcp/servers", fixture.owner, {
      workspaceId: fixture.workspaceId,
      name: "notes",
      command: process.execPath,
      args: [FAKE_SERVER],
    });
    assert.equal(again.status, 409, again.text);
    assert.match(again.text, /mcp_server_exists/);
  });

  it("lets a viewer read the registry but not change it", async () => {
    const listed = await call("GET", `/api/v1/mcp/servers?workspaceId=${fixture.workspaceId}`, fixture.viewer);
    assert.equal(listed.status, 200);
    const denied = await call("POST", "/api/v1/mcp/servers", fixture.viewer, {
      workspaceId: fixture.workspaceId,
      name: "sneaky",
      command: process.execPath,
    });
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
  });

  it("rejects a server definition the operator has not approved", async () => {
    const rejected = await call("POST", "/api/v1/mcp/servers", fixture.owner, {
      workspaceId: fixture.workspaceId,
      name: "shell",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
    });
    assert.equal(rejected.status, 403);
    assert.equal((rejected.body as { error: { code: string } }).error.code, "mcp_server_not_allowed");
  });

  it("rejects environment keys the operator has not approved", async () => {
    const rejected = await call("POST", "/api/v1/mcp/servers", fixture.owner, {
      workspaceId: fixture.workspaceId,
      name: "notes",
      command: process.execPath,
      args: [FAKE_SERVER],
      env: { DIRGHA_MASTER_KEY: "attempted-override" },
    });
    assert.equal(rejected.status, 400);
  });

  it("rejects a malformed name and an oversized environment", async () => {
    const badName = await call("POST", "/api/v1/mcp/servers", fixture.owner, {
      workspaceId: fixture.workspaceId,
      name: "Not Allowed",
      command: process.execPath,
    });
    assert.equal(badName.status, 400);
    const badEnv = await call("POST", "/api/v1/mcp/servers", fixture.owner, {
      workspaceId: fixture.workspaceId,
      name: "badenv",
      command: process.execPath,
      env: { "not a name": "value" },
    });
    assert.equal(badEnv.status, 400);
  });
});

describe("mcp probe and gated calls", () => {
  it("probes the server and reports each tool's risk class and default verdict", async () => {
    const probed = await call<{ tools: Array<{ name: string; riskClass: string; defaultVerdict: string }> }>(
      "POST",
      `/api/v1/mcp/servers/${fixture.serverId}/probe`,
      fixture.owner,
      { workspaceId: fixture.workspaceId },
    );
    assert.equal(probed.status, 200, JSON.stringify(probed.body));
    const byName = new Map(probed.body.tools.map((tool) => [tool.name, tool]));
    assert.equal(byName.get("read_file")?.riskClass, "read-only");
    assert.equal(byName.get("delete_everything")?.defaultVerdict, "REFUSE");
  });

  it("runs a read-only tool through the gate and returns its result", async () => {
    const called = await call<{ decision: { verdict: string; ruleId: string; result?: unknown } }>(
      "POST",
      `/api/v1/mcp/servers/${fixture.serverId}/tools/read_file/call`,
      fixture.owner,
      { workspaceId: fixture.workspaceId, args: { path: "notes/today.md" } },
    );
    assert.equal(called.status, 200, JSON.stringify(called.body));
    assert.equal(called.body.decision.verdict, "ALLOW");
    assert.ok(called.body.decision.result !== undefined, "an allowed call must carry the server's result");
  });

  it("refuses a destructive tool before the server is touched", async () => {
    const called = await call<{ decision: { verdict: string; ruleId: string; reason: string; result?: unknown } }>(
      "POST",
      `/api/v1/mcp/servers/${fixture.serverId}/tools/delete_everything/call`,
      fixture.owner,
      { workspaceId: fixture.workspaceId, args: {} },
    );
    assert.equal(called.status, 200, JSON.stringify(called.body));
    assert.equal(called.body.decision.verdict, "REFUSE");
    assert.equal(called.body.decision.result, undefined, "a refused tool must not return a result");
    assert.ok(called.body.decision.reason.length > 0);
  });

  it("refuses a tool the server never listed", async () => {
    const called = await call<{ decision: { verdict: string; ruleId: string } }>(
      "POST",
      `/api/v1/mcp/servers/${fixture.serverId}/tools/imaginary_tool/call`,
      fixture.owner,
      { workspaceId: fixture.workspaceId, args: {} },
    );
    assert.equal(called.body.decision.verdict, "REFUSE");
    assert.equal(called.body.decision.ruleId, "deny.mcp_unlisted_tool");
  });

  it("escalates write_file, executes once approved with approvalId, and rejects replay", async () => {
    const args = { path: "notes/approved.md", content: "approved write" };
    const first = await call<{ decision: { verdict: string; approvalId?: string; result?: unknown } }>(
      "POST",
      `/api/v1/mcp/servers/${fixture.serverId}/tools/write_file/call`,
      fixture.owner,
      { workspaceId: fixture.workspaceId, args },
    );
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.decision.verdict, "ESCALATE");
    assert.match(first.body.decision.approvalId ?? "", /^apr_/);
    assert.equal(first.body.decision.result, undefined);

    const approvalId = first.body.decision.approvalId as string;
    const approved = await call(
      "POST",
      `/api/v1/approvals/${approvalId}/decide`,
      fixture.owner,
      { decision: "approve", note: "verified write path" },
    );
    assert.equal(approved.status, 200, JSON.stringify(approved.body));

    const tampered = await call(
      "POST",
      `/api/v1/mcp/servers/${fixture.serverId}/tools/write_file/call`,
      fixture.owner,
      { workspaceId: fixture.workspaceId, args: { path: "notes/tampered.md", content: "x" }, approvalId },
    );
    assert.equal(tampered.status, 403, JSON.stringify(tampered.body));

    const ran = await call<{ decision: { verdict: string; approvalId?: string; result?: unknown } }>(
      "POST",
      `/api/v1/mcp/servers/${fixture.serverId}/tools/write_file/call`,
      fixture.owner,
      { workspaceId: fixture.workspaceId, args, approvalId },
    );
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.decision.verdict, "ALLOW");
    assert.equal(ran.body.decision.approvalId, approvalId);
    assert.ok(ran.body.decision.result !== undefined);

    const replay = await call(
      "POST",
      `/api/v1/mcp/servers/${fixture.serverId}/tools/write_file/call`,
      fixture.owner,
      { workspaceId: fixture.workspaceId, args, approvalId },
    );
    assert.equal(replay.status, 409, JSON.stringify(replay.body));
  });

  it("deletes the server and then reports it missing", async () => {
    const removed = await call("DELETE", `/api/v1/mcp/servers/${fixture.serverId}?workspaceId=${fixture.workspaceId}`, fixture.owner);
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    const probed = await call("POST", `/api/v1/mcp/servers/${fixture.serverId}/probe`, fixture.owner, {
      workspaceId: fixture.workspaceId,
    });
    assert.equal(probed.status, 404);
  });
});
