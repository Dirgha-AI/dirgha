/**
 * Agents, durable memories and the run log over real HTTP.
 *
 * These routes had no test that called them, so the guard in
 * `route-coverage.test.ts` named them. Each test boots the app and drives it
 * with a real session and a real workspace.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

interface AgentDto {
  id: string;
  workspaceId: string;
  name: string;
  role: string;
  systemPrompt: string;
  model: string;
  status: string;
}

interface MemoryDto {
  id: string;
  content: string;
  category: string;
  scope: string;
  pinned: boolean;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Agents");
  return { server, owner, workspaceId: workspace.id };
}

describe("agents", () => {
  it("seeds the default agents on first read and lists them", async () => {
    const fx = await fixture();
    const listed = await api<{ agents: AgentDto[] }>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/agents`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(listed.status, 200);
    assert.ok(listed.body.agents.length >= 3, "the default agent set is seeded");
    assert.ok(listed.body.agents.every((agent) => agent.workspaceId === fx.workspaceId));

    await fx.server.close();
  });

  it("creates, patches and deletes an agent", async () => {
    const fx = await fixture();
    const created = await api<{ agent: AgentDto }>(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/agents`, {
      body: { name: "Release reviewer", role: "general", systemPrompt: "Be brief.", model: "stub-model" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(created.status, 201, `create returned ${created.status}: ${JSON.stringify(created.body)}`);
    const agent = created.body.agent;
    assert.equal(agent.name, "Release reviewer");
    assert.equal(agent.model, "stub-model");

    const patched = await api<{ agent: AgentDto }>(fx.server.baseUrl, "PATCH", `/api/v1/workspaces/${fx.workspaceId}/agents/${agent.id}`, {
      body: { name: "Release approver", status: "archived" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.agent.name, "Release approver");
    assert.equal(patched.body.agent.status, "archived");

    const deleted = await api<{ ok: boolean }>(fx.server.baseUrl, "DELETE", `/api/v1/workspaces/${fx.workspaceId}/agents/${agent.id}`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.ok, true);

    const gone = await api(fx.server.baseUrl, "PATCH", `/api/v1/workspaces/${fx.workspaceId}/agents/${agent.id}`, {
      body: { name: "x" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(gone.status, 404);

    await fx.server.close();
  });

  it("needs admin to write, refuses an unknown role and an empty prompt", async () => {
    const fx = await fixture();
    const approver = await registerUser(fx.server, "approver@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "approver@example.com", "approver");

    const asApprover = await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/agents`, {
      body: { name: "Nope", systemPrompt: "x" },
      cookie: approver.cookie,
      csrf: approver.csrfToken,
    });
    assert.equal(asApprover.status, 403);

    const badRole = await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/agents`, {
      body: { name: "Nope", role: "wizard", systemPrompt: "x" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(badRole.status, 400);

    const noPrompt = await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/agents`, {
      body: { name: "Nope" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(noPrompt.status, 400);

    await fx.server.close();
  });
});

describe("memories", () => {
  it("creates a memory once, deduplicates a repeat, and lists it", async () => {
    const fx = await fixture();
    const first = await api<{ memory: MemoryDto; created: boolean; traceId: string }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/memories`,
      {
        body: { content: "Deploys go out on Thursdays", category: "fact" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(first.status, 201, `create returned ${first.status}: ${JSON.stringify(first.body)}`);
    assert.equal(first.body.created, true);
    assert.match(first.body.traceId, /^trc_/);

    const repeat = await api<{ created: boolean }>(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/memories`, {
      body: { content: "Deploys go out on Thursdays", category: "fact" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(repeat.body.created, false, "the same content is not stored twice");

    const listed = await api<{ memories: MemoryDto[]; count: number }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/memories?q=thursdays`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 1);
    assert.match(listed.body.memories[0]?.content ?? "", /Thursdays/);

    await fx.server.close();
  });

  it("patches and deletes a memory, and 404s afterwards", async () => {
    const fx = await fixture();
    const created = await api<{ memory: MemoryDto }>(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/memories`, {
      body: { content: "Prefers pnpm", scope: "workspace" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    const memory = created.body.memory;

    const patched = await api<{ memory: MemoryDto }>(fx.server.baseUrl, "PATCH", `/api/v1/workspaces/${fx.workspaceId}/memories/${memory.id}`, {
      body: { content: "Prefers pnpm over npm", pinned: true },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.memory.content, "Prefers pnpm over npm");
    assert.equal(patched.body.memory.pinned, true);

    const deleted = await api<{ ok: boolean }>(fx.server.baseUrl, "DELETE", `/api/v1/workspaces/${fx.workspaceId}/memories/${memory.id}`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(deleted.status, 200);

    const gone = await api(fx.server.baseUrl, "PATCH", `/api/v1/workspaces/${fx.workspaceId}/memories/${memory.id}`, {
      body: { content: "x" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(gone.status, 404);

    await fx.server.close();
  });

  it("refuses the pinned pseudo-category and a viewer write", async () => {
    const fx = await fixture();
    const viewer = await registerUser(fx.server, "viewer@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "viewer@example.com", "viewer");

    const pinnedCategory = await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/memories`, {
      body: { content: "x", category: "pinned" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(pinnedCategory.status, 400);

    const asViewer = await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/memories`, {
      body: { content: "viewer memory" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(asViewer.status, 403);

    await fx.server.close();
  });
});

describe("run log", () => {
  it("returns an empty run list for a fresh workspace", async () => {
    const fx = await fixture();
    const runs = await api<{ runs: unknown[]; count: number }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/runs`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(runs.status, 200);
    assert.equal(runs.body.count, 0);
    assert.deepEqual(runs.body.runs, []);

    const outsider = await registerUser(fx.server, "outsider@example.com");
    const refused = await api(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/runs`, {
      cookie: outsider.cookie,
    });
    assert.equal(refused.status, 403);

    await fx.server.close();
  });
});
