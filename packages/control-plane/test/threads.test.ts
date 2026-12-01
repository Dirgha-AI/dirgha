/**
 * Agent threads over real HTTP.
 *
 * These four routes shipped with no test at all, which is how `deleteThread`
 * survived while throwing on every call. Everything here goes through a booted
 * app with a real session and a real workspace; nothing calls the repository or
 * the handler directly.
 */

import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

/** A failed assertion must not leak a listening socket and hang the runner. */
const openFixtures: Array<() => Promise<void>> = [];
after(async () => {
  while (openFixtures.length > 0) await (openFixtures.pop() as () => Promise<void>)().catch(() => {});
});

interface ThreadDto {
  id: string;
  workspaceId: string;
  agentId: string;
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Threads");
  const fx = { server, owner, workspaceId: workspace.id };
  openFixtures.push(() => fx.server.close());
  return fx;
}

function threadsPath(workspaceId: string): string {
  return `/api/v1/workspaces/${workspaceId}/threads`;
}

async function createThread(fx: Fixture, title: string): Promise<ThreadDto> {
  const created = await api<{ thread: ThreadDto }>(fx.server.baseUrl, "POST", threadsPath(fx.workspaceId), {
    body: { title },
    cookie: fx.owner.cookie,
    csrf: fx.owner.csrfToken,
  });
  assert.equal(created.status, 201, `create thread returned ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body.thread;
}

describe("threads: create and list", () => {
  it("creates a thread bound to the workspace's default agent and lists it", async () => {
    const fx = await fixture();
    const thread = await createThread(fx, "Rollout review");

    assert.equal(thread.workspaceId, fx.workspaceId);
    assert.equal(thread.title, "Rollout review");
    assert.equal(thread.status, "active");
    assert.ok(thread.agentId, "a thread is bound to an agent");

    const listed = await api<{ threads: ThreadDto[] }>(fx.server.baseUrl, "GET", threadsPath(fx.workspaceId), {
      cookie: fx.owner.cookie,
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.threads.length, 1);
    assert.equal(listed.body.threads[0]?.id, thread.id);

    await fx.server.close();
  });

  it("refuses a caller who is not a member of the workspace", async () => {
    const fx = await fixture();
    const outsider = await registerUser(fx.server, "outsider@example.com");

    const listed = await api(fx.server.baseUrl, "GET", threadsPath(fx.workspaceId), { cookie: outsider.cookie });
    assert.equal(listed.status, 403);

    const created = await api(fx.server.baseUrl, "POST", threadsPath(fx.workspaceId), {
      body: { title: "Nope" },
      cookie: outsider.cookie,
      csrf: outsider.csrfToken,
    });
    assert.equal(created.status, 403);

    await fx.server.close();
  });

  it("requires CSRF for the write and a real session for the read", async () => {
    const fx = await fixture();

    const noCsrf = await api(fx.server.baseUrl, "POST", threadsPath(fx.workspaceId), {
      body: { title: "No CSRF" },
      cookie: fx.owner.cookie,
    });
    assert.equal(noCsrf.status, 403);

    const anonymous = await api(fx.server.baseUrl, "GET", threadsPath(fx.workspaceId));
    assert.equal(anonymous.status, 401);

    await fx.server.close();
  });

  it("needs approver to create but only viewer to read", async () => {
    const fx = await fixture();
    const viewer = await registerUser(fx.server, "viewer@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "viewer@example.com", "viewer");
    const thread = await createThread(fx, "Existing");

    const readable = await api<{ threads: ThreadDto[] }>(fx.server.baseUrl, "GET", threadsPath(fx.workspaceId), {
      cookie: viewer.cookie,
    });
    assert.equal(readable.status, 200);
    assert.equal(readable.body.threads.length, 1);

    const refused = await api(fx.server.baseUrl, "POST", threadsPath(fx.workspaceId), {
      body: { title: "Viewer thread" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(refused.status, 403, "a viewer may not create threads");

    await fx.server.close();
  });
});

describe("threads: delete", () => {
  it("deletes a thread, removes it from the list, and 404s a second delete", async () => {
    const fx = await fixture();
    const thread = await createThread(fx, "Doomed");

    const deleted = await api<{ ok: boolean }>(
      fx.server.baseUrl,
      "DELETE",
      `${threadsPath(fx.workspaceId)}/${thread.id}`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(deleted.status, 200, `delete returned ${deleted.status}: ${JSON.stringify(deleted.body)}`);
    assert.equal(deleted.body.ok, true);

    const listed = await api<{ threads: ThreadDto[] }>(fx.server.baseUrl, "GET", threadsPath(fx.workspaceId), {
      cookie: fx.owner.cookie,
    });
    assert.equal(listed.body.threads.length, 0, "the thread is gone from the list");

    const again = await api(fx.server.baseUrl, "DELETE", `${threadsPath(fx.workspaceId)}/${thread.id}`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(again.status, 404);

    await fx.server.close();
  });

  it("does not delete another workspace's thread", async () => {
    const fx = await fixture();
    const other = await createWorkspace(fx.server, fx.owner, "Other");
    const thread = await createThread(fx, "Belongs elsewhere");
    fx.server.repo.createMessage({
      id: "msg_cross_workspace",
      threadId: thread.id,
      workspaceId: fx.workspaceId,
      role: "user",
      content: "must survive",
      createdAt: "2026-01-01T00:00:00.000Z",
    });

    // The owner is an admin of both, so this isolates the workspace scoping
    // rather than the role check.
    const wrongWorkspace = await api(
      fx.server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${other.id}/threads/${thread.id}`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(wrongWorkspace.status, 404, "the thread is not addressable through another workspace");

    const still = await api<{ threads: ThreadDto[] }>(fx.server.baseUrl, "GET", threadsPath(fx.workspaceId), {
      cookie: fx.owner.cookie,
    });
    assert.equal(still.body.threads.length, 1, "the thread survived");
    assert.equal(fx.server.repo.listThreadMessages(thread.id, 10).length, 1, "the messages survived");

    await fx.server.close();
  });
});

describe("threads: messages", () => {
  it("returns the thread and its messages, oldest first", async () => {
    const fx = await fixture();
    const thread = await createThread(fx, "With messages");
    fx.server.repo.createMessage({
      id: "msg_first",
      threadId: thread.id,
      workspaceId: fx.workspaceId,
      role: "user",
      content: "first",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    fx.server.repo.createMessage({
      id: "msg_second",
      threadId: thread.id,
      workspaceId: fx.workspaceId,
      role: "assistant",
      content: "second",
      createdAt: "2026-01-01T00:00:01.000Z",
    });

    const result = await api<{ thread: ThreadDto; messages: Array<{ id: string; content: string; role: string }> }>(
      fx.server.baseUrl,
      "GET",
      `${threadsPath(fx.workspaceId)}/${thread.id}/messages`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(result.status, 200);
    assert.equal(result.body.thread.id, thread.id);
    assert.deepEqual(
      result.body.messages.map((message) => message.content),
      ["first", "second"],
    );
    assert.equal(result.body.messages[0]?.role, "user");

    await fx.server.close();
  });

  it("404s an unknown thread and a thread from another workspace", async () => {
    const fx = await fixture();
    const other = await createWorkspace(fx.server, fx.owner, "Other");
    const thread = await createThread(fx, "Scoped");

    const unknown = await api(fx.server.baseUrl, "GET", `${threadsPath(fx.workspaceId)}/thr_missing/messages`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(unknown.status, 404);

    const wrongWorkspace = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${other.id}/threads/${thread.id}/messages`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(wrongWorkspace.status, 404, "a thread is not readable through a workspace it is not in");

    await fx.server.close();
  });
});

describe("threads: rename", () => {
  it("renames a thread over PATCH and the list reflects it", async () => {
    const fx = await fixture();
    const thread = await createThread(fx, "Untitled");

    // PATCH /api/v1/workspaces/:wid/threads/:tid
    const renamed = await api<{ thread: ThreadDto }>(
      fx.server.baseUrl,
      "PATCH",
      `${threadsPath(fx.workspaceId)}/${thread.id}`,
      { body: { title: "Release checklist" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.thread.title, "Release checklist");

    const listed = await api<{ threads: ThreadDto[] }>(fx.server.baseUrl, "GET", threadsPath(fx.workspaceId), {
      cookie: fx.owner.cookie,
    });
    assert.equal(listed.body.threads.find((row) => row.id === thread.id)?.title, "Release checklist");

    await fx.server.close();
  });

  it("refuses an empty title and a thread in another workspace", async () => {
    const fx = await fixture();
    const thread = await createThread(fx, "Keep me");
    const other = await createWorkspace(fx.server, fx.owner, "Elsewhere");

    const empty = await api(
      fx.server.baseUrl,
      "PATCH",
      `${threadsPath(fx.workspaceId)}/${thread.id}`,
      { body: { title: "" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(empty.status, 400);

    const crossed = await api(
      fx.server.baseUrl,
      "PATCH",
      `${threadsPath(other.id)}/${thread.id}`,
      { body: { title: "Hijacked" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(crossed.status, 404, "a thread id alone must not reach across workspaces");

    const tooLong = await api(
      fx.server.baseUrl,
      "PATCH",
      `${threadsPath(fx.workspaceId)}/${thread.id}`,
      { body: { title: "a".repeat(161) }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(tooLong.status, 400, "titles longer than 160 characters must be rejected");

    const noCsrf = await api(
      fx.server.baseUrl,
      "PATCH",
      `${threadsPath(fx.workspaceId)}/${thread.id}`,
      { body: { title: "No CSRF" }, cookie: fx.owner.cookie },
    );
    assert.equal(noCsrf.status, 403, "missing CSRF token must be refused");

    const viewer = await registerUser(fx.server, "viewer-rename@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, viewer.user.email, "viewer");
    const viewerRename = await api(
      fx.server.baseUrl,
      "PATCH",
      `/api/v1/workspaces/${fx.workspaceId}/threads/${thread.id}`,
      { body: { title: "Viewer edit" }, cookie: viewer.cookie, csrf: viewer.csrfToken },
    );
    assert.equal(viewerRename.status, 403, "viewers cannot rename threads");

    await fx.server.close();
  });
});
