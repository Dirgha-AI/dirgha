/**
 * Direct module tests for the shared-projects slice.
 *
 * The HTTP acceptance suite exercises the routes end to end without importing
 * these modules. This file imports the store, the event journal and the route
 * registration directly and checks the persistence, expiry, audit and DTO
 * contracts they own.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAutomation, createAutomationRun } from "../src/automations/store.ts";
import { newId } from "../src/lib/crypto.ts";
import { Router } from "../src/http/router.ts";
import { publishWorkspaceEvent } from "../src/shared-projects/events.ts";
import { registerSharedProjectRoutes } from "../src/shared-projects/routes.ts";
import {
  PRESENCE_DEFAULT_TTL_SECONDS,
  appendSharedAudit,
  createSharedComment,
  createSharedSteer,
  heartbeatPresence,
  listActivePresence,
  listActiveRunSnapshots,
  listSharedAudit,
  listSharedComments,
  listSharedSteers,
  markSharedSteerDelivered,
  removePresence,
  sharedCommentById,
  sharedCommentDto,
  sharedPresenceDto,
  sharedSteerById,
  sharedSteerDto,
  softDeleteSharedComment,
  updateSharedComment,
} from "../src/shared-projects/store.ts";
import { startTestServer } from "./support.ts";

const T0 = "2026-12-30T00:00:00.000Z";
const T1 = "2026-12-30T00:00:01.000Z";

async function fixture() {
  const server = await startTestServer();
  const user = server.repo.createUser({
    id: newId("usr"),
    email: "shared-modules@example.test",
    name: "Modules Tester",
    passwordHash: "not-used",
    createdAt: T0,
  });
  const workspace = server.repo.createWorkspace({
    id: newId("wsp"),
    name: "Shared modules",
    slug: `shared-modules-${newId("s").slice(-6)}`,
    createdBy: user.id,
    createdAt: T0,
  });
  const automation = createAutomation(server.repo, {
    id: newId("aut"),
    workspaceId: workspace.id,
    name: "Shared routine",
    prompt: "Inspect",
    triggerType: "webhook",
    schedule: null,
    timezone: null,
    hookTokenHash: null,
    createdBy: user.id,
    createdAt: T0,
    nextRunAt: null,
  });
  const run = createAutomationRun(server.repo, {
    id: newId("run"),
    automationId: automation.id,
    workspaceId: workspace.id,
    status: "running",
    trigger: "webhook",
    runId: null,
    createdAt: T0,
  });
  return { server, user, workspace, automation, run };
}

describe("shared-projects store module", () => {
  it("persists, orders, edits and soft-deletes comments", async () => {
    const { server, user, workspace, run } = await fixture();
    try {
      const first = createSharedComment(server.repo, {
        id: "spcmt-1",
        workspaceId: workspace.id,
        runId: run.id,
        targetKind: "run",
        stepId: null,
        replyTo: null,
        body: "first",
        authorUserId: user.id,
        createdAt: T0,
      });
      const second = createSharedComment(server.repo, {
        id: "spcmt-2",
        workspaceId: workspace.id,
        runId: run.id,
        targetKind: "step",
        stepId: "step-3",
        replyTo: first.id,
        body: "second",
        authorUserId: user.id,
        createdAt: T1,
      });
      assert.equal(sharedCommentById(server.repo, workspace.id, second.id)?.stepId, "step-3");
      assert.equal(sharedCommentById(server.repo, "other-workspace", second.id), undefined);
      assert.deepEqual(
        listSharedComments(server.repo, workspace.id, { order: "asc" }).map((row) => row.id),
        ["spcmt-1", "spcmt-2"],
      );
      assert.deepEqual(
        listSharedComments(server.repo, workspace.id, { runId: run.id, order: "desc", limit: 1 }).map(
          (row) => row.id,
        ),
        ["spcmt-2"],
      );
      assert.deepEqual(listSharedComments(server.repo, workspace.id, { runId: "other" }), []);

      const edited = updateSharedComment(server.repo, workspace.id, first.id, "edited", T1);
      assert.equal(edited?.body, "edited");
      assert.equal(edited?.editedAt, T1);

      const deleted = softDeleteSharedComment(server.repo, workspace.id, first.id, user.id, T1);
      assert.equal(deleted?.deletedAt, T1);
      assert.equal(deleted?.deletedBy, user.id);

      const dto = sharedCommentDto(server.repo, deleted!);
      assert.equal(dto.deleted, true);
      assert.equal(dto.body, "[deleted]");
      assert.equal(dto.authorEmail, user.email);
      assert.equal(dto.authorName, user.name);

      // Deleted rows are no longer editable (the body stays as before), and a missing id is undefined.
      const stillDeleted = updateSharedComment(server.repo, workspace.id, first.id, "nope", T1);
      assert.equal(stillDeleted?.body, "edited");
      assert.equal(sharedCommentDto(server.repo, stillDeleted!).body, "[deleted]");
      assert.equal(updateSharedComment(server.repo, workspace.id, "spcmt-missing", "nope", T1), undefined);
      assert.equal(softDeleteSharedComment(server.repo, workspace.id, "spcmt-missing", user.id, T1), undefined);
    } finally {
      await server.close();
    }
  });

  it("queues, lists and delivers steer messages only while queued", async () => {
    const { server, user, workspace, run } = await fixture();
    try {
      const queued = createSharedSteer(server.repo, {
        id: "spstr-1",
        workspaceId: workspace.id,
        runId: run.id,
        body: "steer left",
        authorUserId: user.id,
        createdAt: T0,
      });
      createSharedSteer(server.repo, {
        id: "spstr-2",
        workspaceId: workspace.id,
        runId: run.id,
        body: "steer second",
        authorUserId: user.id,
        createdAt: T1,
      });
      assert.equal(queued.status, "queued");
      assert.equal(sharedSteerById(server.repo, workspace.id, "spstr-1")?.body, "steer left");
      assert.equal(sharedSteerById(server.repo, "other-workspace", "spstr-1"), undefined);
      assert.deepEqual(
        listSharedSteers(server.repo, workspace.id, run.id).map((row) => row.id),
        ["spstr-1", "spstr-2"],
      );
      assert.deepEqual(
        listSharedSteers(server.repo, workspace.id, run.id, "queued").map((row) => row.id),
        ["spstr-1", "spstr-2"],
      );

      const delivered = markSharedSteerDelivered(server.repo, workspace.id, "spstr-1", user.id, T1);
      assert.equal(delivered?.status, "delivered");
      assert.equal(delivered?.deliveredBy, user.id);
      assert.equal(delivered?.deliveredAt, T1);
      assert.deepEqual(
        listSharedSteers(server.repo, workspace.id, run.id, "delivered").map((row) => row.id),
        ["spstr-1"],
      );
      // A delivered steer is not delivered a second time by a later caller.
      const redelivered = markSharedSteerDelivered(
        server.repo,
        workspace.id,
        "spstr-1",
        "usr-second",
        "2026-12-30T00:00:05.000Z",
      );
      assert.equal(redelivered?.deliveredAt, T1);
      assert.equal(redelivered?.deliveredBy, user.id);
      assert.equal(markSharedSteerDelivered(server.repo, workspace.id, "spstr-missing", user.id, T1), undefined);

      const dto = sharedSteerDto(server.repo, delivered!);
      assert.equal(dto.authorEmail, user.email);
      assert.equal(dto.authorName, user.name);
    } finally {
      await server.close();
    }
  });

  it("tracks presence with expiry on read, filters and removal", async () => {
    const { server, user, workspace, run } = await fixture();
    try {
      const now = new Date(T0);
      const first = heartbeatPresence(server.repo, {
        workspaceId: workspace.id,
        userId: user.id,
        surface: "desktop",
        targetKind: "project",
        targetId: "",
        nowIso: now.toISOString(),
        ttlSeconds: PRESENCE_DEFAULT_TTL_SECONDS,
      });
      assert.equal(first.joined, true);
      assert.equal(first.row.expiresAt, new Date(now.getTime() + 30_000).toISOString());

      const before = new Date(now.getTime() + 10_000).toISOString();
      assert.deepEqual(
        listActivePresence(server.repo, workspace.id, before).map((row) => row.userId),
        [user.id],
      );
      const repeat = heartbeatPresence(server.repo, {
        workspaceId: workspace.id,
        userId: user.id,
        surface: "desktop",
        targetKind: "project",
        targetId: "",
        nowIso: before,
        ttlSeconds: 30,
      });
      assert.equal(repeat.joined, false);

      const after = new Date(now.getTime() + 45_000).toISOString();
      assert.deepEqual(listActivePresence(server.repo, workspace.id, after), []);
      const rejoined = heartbeatPresence(server.repo, {
        workspaceId: workspace.id,
        userId: user.id,
        surface: "desktop",
        targetKind: "project",
        targetId: "",
        nowIso: after,
        ttlSeconds: 30,
      });
      assert.equal(rejoined.joined, true);

      heartbeatPresence(server.repo, {
        workspaceId: workspace.id,
        userId: user.id,
        surface: "web",
        targetKind: "run",
        targetId: run.id,
        nowIso: after,
        ttlSeconds: 30,
      });
      assert.deepEqual(
        listActivePresence(server.repo, workspace.id, after, { targetKind: "run", targetId: run.id }).map(
          (row) => row.surface,
        ),
        ["web"],
      );
      const dto = sharedPresenceDto(server.repo, {
        workspaceId: workspace.id,
        userId: user.id,
        surface: "web",
        targetKind: "run",
        targetId: run.id,
        lastSeenAt: after,
        expiresAt: "2031-01-01T00:00:00.000Z",
      });
      assert.equal(dto.targetId, run.id);
      assert.equal(dto.online, true);

      const removed = removePresence(server.repo, workspace.id, user.id, { surface: "desktop" });
      assert.equal(removed.length, 1);
      assert.deepEqual(removePresence(server.repo, workspace.id, user.id, { surface: "desktop" }), []);
      assert.deepEqual(
        listActivePresence(server.repo, workspace.id, after).map((row) => row.surface),
        ["web"],
      );
    } finally {
      await server.close();
    }
  });

  it("appends and lists the shared audit log newest first", async () => {
    const { server, user, workspace } = await fixture();
    try {
      const first = appendSharedAudit(server.repo, {
        workspaceId: workspace.id,
        actorUserId: user.id,
        actorEmail: user.email,
        action: "comment.created",
        targetKind: "comment",
        targetId: "spcmt-1",
        data: { runId: "run-1" },
        createdAt: T0,
      });
      appendSharedAudit(server.repo, {
        workspaceId: workspace.id,
        actorUserId: null,
        actorEmail: null,
        action: "presence.joined",
        targetKind: "presence",
        targetId: workspace.id,
        data: { surface: "web" },
        createdAt: T1,
      });
      assert.equal(first.data && (first.data as { runId: string }).runId, "run-1");
      const listed = listSharedAudit(server.repo, workspace.id);
      assert.deepEqual(
        listed.map((row) => row.action),
        ["presence.joined", "comment.created"],
      );
      assert.equal(listSharedAudit(server.repo, workspace.id, 1).length, 1);
      assert.equal(listSharedAudit(server.repo, "other-workspace").length, 0);
    } finally {
      await server.close();
    }
  });

  it("publishes workspace events to the journal and the SSE bus", async () => {
    const { server, workspace } = await fixture();
    try {
      const seen: unknown[] = [];
      const unsubscribe = server.events.subscribe(workspace.id, (event) => seen.push(event));
      const ctx = {
        repo: server.repo,
        events: server.events,
        now: () => new Date(T0),
      } as unknown as Parameters<typeof publishWorkspaceEvent>[0];
      const published = publishWorkspaceEvent(ctx, "comment.created", workspace.id, { id: "spcmt-1" });
      unsubscribe();
      assert.equal(published.createdAt, T0);
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0], published);
      assert.deepEqual(
        server.repo.listEvents(workspace.id).map((row) => row.type),
        ["comment.created"],
      );
    } finally {
      await server.close();
    }
  });

  it("maps active automation runs into the shared snapshot", async () => {
    const { server, workspace, automation, run } = await fixture();
    try {
      const snapshots = listActiveRunSnapshots(server.repo, workspace.id);
      assert.equal(snapshots.length, 1);
      assert.equal(snapshots[0]!.id, run.id);
      assert.equal(snapshots[0]!.automationId, automation.id);
      assert.equal(snapshots[0]!.automationName, automation.name);
      assert.equal(snapshots[0]!.run.status, "running");
      assert.deepEqual(listActiveRunSnapshots(server.repo, "other-workspace"), []);
    } finally {
      await server.close();
    }
  });

  it("registers the shared-project route surface", () => {
    const router = new Router();
    registerSharedProjectRoutes(router, {} as Parameters<typeof registerSharedProjectRoutes>[1]);
    const routes = router.list().map((route) => `${route.method} ${route.pattern}`);
    for (const expected of [
      "GET /api/v1/workspaces/:wid/shared-project",
      "GET /api/v1/workspaces/:wid/shared-project/comments",
      "POST /api/v1/workspaces/:wid/shared-project/comments",
      "PATCH /api/v1/workspaces/:wid/shared-project/comments/:cid",
      "DELETE /api/v1/workspaces/:wid/shared-project/comments/:cid",
      "GET /api/v1/workspaces/:wid/shared-project/runs/:rid/steer",
      "POST /api/v1/workspaces/:wid/shared-project/runs/:rid/steer",
      "POST /api/v1/workspaces/:wid/shared-project/steer/:sid/deliver",
      "GET /api/v1/workspaces/:wid/shared-project/presence",
      "POST /api/v1/workspaces/:wid/shared-project/presence",
      "DELETE /api/v1/workspaces/:wid/shared-project/presence",
      "GET /api/v1/workspaces/:wid/shared-project/audit",
    ]) {
      assert.ok(routes.includes(expected), `missing route ${expected}`);
    }
  });
});
