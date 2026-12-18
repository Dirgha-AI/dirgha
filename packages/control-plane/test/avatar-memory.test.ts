/**
 * Avatar-scoped durable memory API over real HTTP.
 *
 * Each test boots the real app against a throwaway SQLite file, creates real
 * workspaces + sessions over HTTP, and seeds Avatar rows directly with SQL
 * (the Avatar CRUD slice is owned by another worker). Synthetic content only.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { newId } from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

interface MemoryDto {
  id: string;
  workspaceId: string;
  agentId: string | null;
  scope: string;
  category: string;
  content: string;
  sourceThreadId: string | null;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

interface MemoryListDto {
  memories: MemoryDto[];
  count: number;
}

interface MemoryWriteDto {
  memory: MemoryDto;
  created: boolean;
  traceId?: string;
}

interface TraceEntryView {
  subject?: string;
  verdict?: string;
  reason?: string;
  detail?: Record<string, unknown>;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
  avatarA: string;
  avatarB: string;
}

function seedAvatar(
  server: TestServer,
  workspaceId: string,
  opts: { name?: string; memoryScope?: "workspace" | "agent" } = {},
): string {
  const id = newId("avt");
  const now = new Date().toISOString();
  server.repo.db
    .prepare(
      `INSERT INTO avatars
         (id, workspace_id, name, role, instructions, instructions_version, model,
          thinking_level, status, avatar_color, policy_profile, memory_scope,
          budget_cents, spent_cents, capabilities_json, template_id, created_by,
          created_at, updated_at, last_active_at)
       VALUES (?, ?, ?, 'engineer', 'Keep answers short.', 1, 'stub-model',
               'medium', 'idle', 'terracotta', 'standard', ?, 0, 0, '[]', NULL, NULL,
               ?, ?, NULL)`,
    )
    .run(id, workspaceId, opts.name ?? "Memory Avatar", opts.memoryScope ?? "workspace", now, now);
  return id;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Avatars Memory");
  const avatarA = seedAvatar(server, workspace.id, { name: "Memory Avatar A", memoryScope: "agent" });
  const avatarB = seedAvatar(server, workspace.id, { name: "Memory Avatar B", memoryScope: "workspace" });
  return { server, owner, workspaceId: workspace.id, avatarA, avatarB };
}

function memoriesPath(workspaceId: string, avatarId: string, memoryId?: string): string {
  const base = `/api/v1/workspaces/${workspaceId}/avatars/${avatarId}/memories`;
  return memoryId ? `${base}/${memoryId}` : base;
}

function traceEntry(server: TestServer, traceId: string): TraceEntryView {
  const row = server.repo.traceById(traceId);
  assert.ok(row, "the signed trace row exists");
  const bundle = JSON.parse(row.bundleJson) as { entries?: TraceEntryView[] };
  return bundle.entries?.[0] ?? {};
}

describe("avatar durable memory", () => {
  it("creates and lists memories scoped to an avatar with a signed memory.write trace", async () => {
    const fx = await fixture();
    const path = memoriesPath(fx.workspaceId, fx.avatarA);

    const first = await api<MemoryWriteDto>(fx.server.baseUrl, "POST", path, {
      body: { content: "Release notes are drafted before the Thursday cut", category: "decision", pinned: true },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(first.status, 201, `create returned ${first.status}: ${JSON.stringify(first.body)}`);
    assert.equal(first.body.created, true);
    assert.match(first.body.traceId ?? "", /^trc_/);
    const memory = first.body.memory;
    assert.match(memory.id, /^mem_/);
    assert.equal(memory.workspaceId, fx.workspaceId);
    assert.equal(memory.agentId, fx.avatarA);
    assert.equal(memory.scope, "agent", "scope follows the avatar's memory_scope");
    assert.equal(memory.category, "decision");
    assert.equal(memory.content, "Release notes are drafted before the Thursday cut");
    assert.equal(memory.pinned, true);

    // The signed trace is real: persisted row is valid and carries avatar detail.
    const traceId = first.body.traceId as string;
    const traceRow = fx.server.repo.traceById(traceId);
    assert.ok(traceRow, "the trace is persisted");
    assert.equal(traceRow.workspaceId, fx.workspaceId);
    assert.equal(traceRow.valid, 1);
    const entry = traceEntry(fx.server, traceId);
    assert.equal(entry.subject, "memory.write");
    assert.equal(entry.verdict, "INFO");
    assert.equal(entry.detail?.memoryId, memory.id);
    assert.equal(entry.detail?.agentId, fx.avatarA);
    assert.equal(entry.detail?.scope, "agent");
    assert.equal(entry.detail?.category, "decision");
    assert.equal(entry.detail?.pinned, true);

    // The row in SQL is owned by the Avatar, not a workspace-level memory.
    const row = fx.server.repo.db
      .prepare("SELECT agent_id, scope FROM agent_memories WHERE id = ?")
      .get(memory.id) as { agent_id?: string; scope?: string } | undefined;
    assert.equal(row?.agent_id, fx.avatarA);
    assert.equal(row?.scope, "agent");

    const second = await api<MemoryWriteDto>(fx.server.baseUrl, "POST", path, {
      body: { content: "Use synthetic fixtures for every demo", category: "constraint" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(second.status, 201, `second create returned ${second.status}: ${JSON.stringify(second.body)}`);
    assert.equal(second.body.created, true);
    assert.equal(second.body.memory.pinned, false);
    assert.equal(second.body.memory.category, "constraint");
    assert.equal(second.body.memory.scope, "agent");

    const third = await api<MemoryWriteDto>(fx.server.baseUrl, "POST", path, {
      body: { content: "Deploys happen on Tuesdays" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(third.status, 201, `third create returned ${third.status}: ${JSON.stringify(third.body)}`);
    assert.equal(third.body.memory.category, "fact", "category defaults to fact");
    assert.equal(third.body.memory.scope, "agent");

    // Repeating the same content + category for the same Avatar is a no-op.
    const repeat = await api<MemoryWriteDto>(fx.server.baseUrl, "POST", path, {
      body: { content: "Release notes are drafted before the Thursday cut", category: "decision" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(repeat.status, 201);
    assert.equal(repeat.body.created, false);
    assert.equal(repeat.body.memory.id, memory.id);
    assert.equal(repeat.body.traceId, undefined, "a deduped write adds no second trace");

    const listed = await api<MemoryListDto>(fx.server.baseUrl, "GET", path, { cookie: fx.owner.cookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 3);
    assert.equal(listed.body.memories.length, 3);
    assert.equal(listed.body.memories[0]?.id, memory.id, "pinned memories sort first");
    assert.equal(listed.body.memories[0]?.pinned, true);
    assert.ok(listed.body.memories.every((item) => item.agentId === fx.avatarA));
    assert.ok(listed.body.memories.every((item) => item.scope === "agent"));

    await fx.server.close();
  });

  it("patches content, category and pinned then deletes, 404 afterwards", async () => {
    const fx = await fixture();
    const base = memoriesPath(fx.workspaceId, fx.avatarA);
    const created = await api<MemoryWriteDto>(fx.server.baseUrl, "POST", base, {
      body: { content: "Draft copy needs a second read", category: "fact" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(created.status, 201, `create returned ${created.status}: ${JSON.stringify(created.body)}`);
    const memoryId = created.body.memory.id;

    const patched = await api<{ memory: MemoryDto }>(
      fx.server.baseUrl,
      "PATCH",
      memoriesPath(fx.workspaceId, fx.avatarA, memoryId),
      {
        body: { content: "Draft copy needs two reviews", category: "preference", pinned: true },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(patched.status, 200, `patch returned ${patched.status}: ${JSON.stringify(patched.body)}`);
    assert.equal(patched.body.memory.id, memoryId);
    assert.equal(patched.body.memory.content, "Draft copy needs two reviews");
    assert.equal(patched.body.memory.category, "preference");
    assert.equal(patched.body.memory.pinned, true);
    assert.equal(patched.body.memory.scope, "agent");
    assert.equal(patched.body.memory.agentId, fx.avatarA);

    const unpinned = await api<{ memory: MemoryDto }>(
      fx.server.baseUrl,
      "PATCH",
      memoriesPath(fx.workspaceId, fx.avatarA, memoryId),
      {
        body: { pinned: false },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(unpinned.status, 200);
    assert.equal(unpinned.body.memory.pinned, false);
    assert.equal(unpinned.body.memory.content, "Draft copy needs two reviews");

    const deleted = await api<{ ok: boolean }>(
      fx.server.baseUrl,
      "DELETE",
      memoriesPath(fx.workspaceId, fx.avatarA, memoryId),
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.ok, true);

    const patchGone = await api(fx.server.baseUrl, "PATCH", memoriesPath(fx.workspaceId, fx.avatarA, memoryId), {
      body: { content: "x" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(patchGone.status, 404);

    const deleteGone = await api(fx.server.baseUrl, "DELETE", memoriesPath(fx.workspaceId, fx.avatarA, memoryId), {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(deleteGone.status, 404);

    const listed = await api<MemoryListDto>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.count, 0);
    const rows = fx.server.repo.db
      .prepare("SELECT COUNT(*) AS total FROM agent_memories WHERE id = ?")
      .get(memoryId) as { total: number };
    assert.equal(Number(rows.total), 0);

    await fx.server.close();
  });

  it("isolates memories between avatars and workspaces", async () => {
    const fx = await fixture();
    const pathA = memoriesPath(fx.workspaceId, fx.avatarA);
    const pathB = memoriesPath(fx.workspaceId, fx.avatarB);

    const createdA = await api<MemoryWriteDto>(fx.server.baseUrl, "POST", pathA, {
      body: { content: "Shared agenda lives in the team note", category: "fact" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(createdA.status, 201, `create A returned ${createdA.status}: ${JSON.stringify(createdA.body)}`);
    const memoryA = createdA.body.memory.id;

    // Avatar B cannot see, edit or delete Avatar A's memory.
    const listB = await api<MemoryListDto>(fx.server.baseUrl, "GET", pathB, { cookie: fx.owner.cookie });
    assert.equal(listB.status, 200);
    assert.equal(listB.body.count, 0);
    assert.deepEqual(listB.body.memories, []);

    const patchAsB = await api(fx.server.baseUrl, "PATCH", memoriesPath(fx.workspaceId, fx.avatarB, memoryA), {
      body: { content: "Hijacked" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(patchAsB.status, 404);

    const deleteAsB = await api(fx.server.baseUrl, "DELETE", memoriesPath(fx.workspaceId, fx.avatarB, memoryA), {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(deleteAsB.status, 404);

    const listA = await api<MemoryListDto>(fx.server.baseUrl, "GET", pathA, { cookie: fx.owner.cookie });
    assert.equal(listA.status, 200);
    assert.equal(listA.body.count, 1);
    assert.equal(listA.body.memories[0]?.id, memoryA);
    assert.equal(listA.body.memories[0]?.content, "Shared agenda lives in the team note");

    // The same text written to Avatar B creates B's own row and trace, never A's.
    const createdB = await api<MemoryWriteDto>(fx.server.baseUrl, "POST", pathB, {
      body: { content: "Shared agenda lives in the team note", category: "fact" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(createdB.status, 201, `create B returned ${createdB.status}: ${JSON.stringify(createdB.body)}`);
    assert.equal(createdB.body.created, true);
    assert.notEqual(createdB.body.memory.id, memoryA);
    assert.equal(createdB.body.memory.agentId, fx.avatarB);
    assert.equal(createdB.body.memory.scope, "workspace");
    assert.match(createdB.body.traceId ?? "", /^trc_/);
    const traceB = traceEntry(fx.server, createdB.body.traceId as string);
    assert.equal(traceB.subject, "memory.write");
    assert.equal(traceB.detail?.agentId, fx.avatarB);
    assert.equal(traceB.detail?.scope, "workspace");

    const repeatB = await api<MemoryWriteDto>(fx.server.baseUrl, "POST", pathB, {
      body: { content: "Shared agenda lives in the team note", category: "fact" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(repeatB.status, 201);
    assert.equal(repeatB.body.created, false);
    assert.equal(repeatB.body.memory.id, createdB.body.memory.id);

    // Another workspace cannot reach this workspace's avatars or memories.
    const other = await createWorkspace(fx.server, fx.owner, "Other Workspace");
    const avatarC = seedAvatar(fx.server, other.id, { name: "Other Avatar", memoryScope: "workspace" });
    const pathC = memoriesPath(other.id, avatarC);

    const listC = await api<MemoryListDto>(fx.server.baseUrl, "GET", pathC, { cookie: fx.owner.cookie });
    assert.equal(listC.status, 200);
    assert.equal(listC.body.count, 0);

    const avatarAInOther = await api(
      fx.server.baseUrl,
      "GET",
      memoriesPath(other.id, fx.avatarA),
      { cookie: fx.owner.cookie },
    );
    assert.equal(avatarAInOther.status, 404);

    const createAInOther = await api(fx.server.baseUrl, "POST", memoriesPath(other.id, fx.avatarA), {
      body: { content: "Cross-workspace write" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(createAInOther.status, 404);

    const crossPatch = await api(fx.server.baseUrl, "PATCH", memoriesPath(other.id, avatarC, memoryA), {
      body: { content: "Cross-workspace patch" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(crossPatch.status, 404);

    const crossDelete = await api(fx.server.baseUrl, "DELETE", memoriesPath(other.id, avatarC, memoryA), {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(crossDelete.status, 404);

    const crossPatchViaOwnAvatar = await api(
      fx.server.baseUrl,
      "PATCH",
      memoriesPath(other.id, fx.avatarA, memoryA),
      { body: { content: "Cross-workspace patch" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(crossPatchViaOwnAvatar.status, 404);

    const missingAvatar = await api(
      fx.server.baseUrl,
      "GET",
      memoriesPath(fx.workspaceId, "avt_missing"),
      { cookie: fx.owner.cookie },
    );
    assert.equal(missingAvatar.status, 404);

    const missingAvatarPost = await api(fx.server.baseUrl, "POST", memoriesPath(fx.workspaceId, "avt_missing"), {
      body: { content: "No avatar here" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(missingAvatarPost.status, 404);

    // Original Avatar A memory is untouched.
    const stillThere = await api<MemoryListDto>(fx.server.baseUrl, "GET", pathA, { cookie: fx.owner.cookie });
    assert.equal(stillThere.status, 200);
    assert.equal(stillThere.body.count, 1);
    assert.equal(stillThere.body.memories[0]?.content, "Shared agenda lives in the team note");

    await fx.server.close();
  });

  it("enforces workspace roles and CSRF on reads and writes", async () => {
    const fx = await fixture();
    const base = memoriesPath(fx.workspaceId, fx.avatarA);

    const setup = await api<MemoryWriteDto>(fx.server.baseUrl, "POST", base, {
      body: { content: "Owner writes this memory", category: "fact" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(setup.status, 201, `setup returned ${setup.status}: ${JSON.stringify(setup.body)}`);
    const setupId = setup.body.memory.id;

    const viewer = await registerUser(fx.server, "viewer@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "viewer@example.com", "viewer");
    const approver = await registerUser(fx.server, "approver@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, "approver@example.com", "approver");
    const outsider = await registerUser(fx.server, "outsider@example.com");

    // Viewer can read.
    const viewerRead = await api<MemoryListDto>(fx.server.baseUrl, "GET", base, { cookie: viewer.cookie });
    assert.equal(viewerRead.status, 200);
    assert.equal(viewerRead.body.count, 1);

    // Viewer cannot write, even with a valid CSRF pair.
    const viewerCreate = await api(fx.server.baseUrl, "POST", base, {
      body: { content: "Viewer memory" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerCreate.status, 403);
    const viewerPatch = await api(fx.server.baseUrl, "PATCH", memoriesPath(fx.workspaceId, fx.avatarA, setupId), {
      body: { content: "Viewer patch" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerPatch.status, 403);
    const viewerDelete = await api(fx.server.baseUrl, "DELETE", memoriesPath(fx.workspaceId, fx.avatarA, setupId), {
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerDelete.status, 403);

    // Approver can create, update and delete.
    const approverCreate = await api<MemoryWriteDto>(fx.server.baseUrl, "POST", base, {
      body: { content: "Approver writes this memory", category: "decision" },
      cookie: approver.cookie,
      csrf: approver.csrfToken,
    });
    assert.equal(approverCreate.status, 201, `approver create returned ${approverCreate.status}: ${JSON.stringify(approverCreate.body)}`);
    const approverMemoryId = approverCreate.body.memory.id;
    const approverPatch = await api<{ memory: MemoryDto }>(
      fx.server.baseUrl,
      "PATCH",
      memoriesPath(fx.workspaceId, fx.avatarA, approverMemoryId),
      { body: { content: "Approver edits this memory" }, cookie: approver.cookie, csrf: approver.csrfToken },
    );
    assert.equal(approverPatch.status, 200);
    assert.equal(approverPatch.body.memory.content, "Approver edits this memory");
    const approverDelete = await api<{ ok: boolean }>(
      fx.server.baseUrl,
      "DELETE",
      memoriesPath(fx.workspaceId, fx.avatarA, approverMemoryId),
      { cookie: approver.cookie, csrf: approver.csrfToken },
    );
    assert.equal(approverDelete.status, 200);
    assert.equal(approverDelete.body.ok, true);

    // CSRF is required for every cookie-authenticated write.
    const noCsrfCreate = await api(fx.server.baseUrl, "POST", base, {
      body: { content: "No csrf memory" },
      cookie: fx.owner.cookie,
    });
    assert.equal(noCsrfCreate.status, 403);
    const noCsrfPatch = await api(fx.server.baseUrl, "PATCH", memoriesPath(fx.workspaceId, fx.avatarA, setupId), {
      body: { content: "No csrf patch" },
      cookie: fx.owner.cookie,
    });
    assert.equal(noCsrfPatch.status, 403);
    const noCsrfDelete = await api(
      fx.server.baseUrl,
      "DELETE",
      memoriesPath(fx.workspaceId, fx.avatarA, setupId),
      { cookie: fx.owner.cookie },
    );
    assert.equal(noCsrfDelete.status, 403);

    // Non-members and unauthenticated callers are refused.
    const outsiderRead = await api(fx.server.baseUrl, "GET", base, { cookie: outsider.cookie });
    assert.equal(outsiderRead.status, 403);
    const outsiderCreate = await api(fx.server.baseUrl, "POST", base, {
      body: { content: "Outsider memory" },
      cookie: outsider.cookie,
      csrf: outsider.csrfToken,
    });
    assert.equal(outsiderCreate.status, 403);
    const anonymous = await api(fx.server.baseUrl, "GET", base);
    assert.equal(anonymous.status, 401);

    // The setup memory survived every rejected write.
    const finalList = await api<MemoryListDto>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(finalList.status, 200);
    assert.equal(finalList.body.count, 1);
    assert.equal(finalList.body.memories[0]?.id, setupId);
    assert.equal(finalList.body.memories[0]?.content, "Owner writes this memory");

    await fx.server.close();
  });

  it("rejects empty or oversized content, bad categories and pinned as a category", async () => {
    const fx = await fixture();
    const base = memoriesPath(fx.workspaceId, fx.avatarA);
    const post = (body: unknown) =>
      api(fx.server.baseUrl, "POST", base, { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken });

    assert.equal((await post({ content: "" })).status, 400);
    assert.equal((await post({ content: "   \n\t  " })).status, 400);
    assert.equal((await post({})).status, 400);
    assert.equal((await post({ content: "x".repeat(2001) })).status, 400);
    assert.equal((await post({ content: "Valid text", category: "wizard" })).status, 400);
    assert.equal((await post({ content: "Valid text", category: "pinned" })).status, 400);
    assert.equal((await post({ content: "Valid text", category: 7 })).status, 400);
    assert.equal((await post({ content: "Valid text", pinned: "yes" })).status, 400);

    const emptyList = await api<MemoryListDto>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(emptyList.status, 200);
    assert.equal(emptyList.body.count, 0, "rejected writes never touch the bank");

    const boundary = await post({ content: "a".repeat(2000) });
    assert.equal(boundary.status, 201, `2000 chars returned ${boundary.status}: ${JSON.stringify(boundary.body)}`);
    const memoryId = (boundary.body as MemoryWriteDto).memory.id;
    const memoryPath = memoriesPath(fx.workspaceId, fx.avatarA, memoryId);
    const patch = (body: unknown) =>
      api(fx.server.baseUrl, "PATCH", memoryPath, { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken });

    assert.equal((await patch({ category: "pinned" })).status, 400);
    assert.equal((await patch({ category: "nonsense" })).status, 400);
    assert.equal((await patch({ content: "   " })).status, 400);
    assert.equal((await patch({ content: "x".repeat(2001) })).status, 400);
    assert.equal((await patch({ pinned: "yes" })).status, 400);

    const finalList = await api<MemoryListDto>(fx.server.baseUrl, "GET", base, { cookie: fx.owner.cookie });
    assert.equal(finalList.status, 200);
    assert.equal(finalList.body.count, 1);
    assert.equal(finalList.body.memories[0]?.content.length, 2000);
    assert.equal(finalList.body.memories[0]?.category, "fact");

    await fx.server.close();
  });
});
