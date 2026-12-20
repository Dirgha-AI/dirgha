/**
 * Shared projects / multiplayer HTTP acceptance.
 *
 * Two real sessions against one booted control plane: client A mutates while
 * client B reads the same snapshot, comments, steer queue and SSE stream.
 * Covers permission matrix, threading and edit/delete rules, presence expiry,
 * run state sync and the append-only audit trail.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";

interface CommentDto {
  id: string;
  runId: string;
  targetKind: "run" | "step";
  stepId: string | null;
  replyTo: string | null;
  body: string;
  authorUserId: string;
  authorEmail: string;
  authorName: string;
  createdAt: string;
  updatedAt: string | null;
  editedAt: string | null;
  deleted: boolean;
  deletedAt: string | null;
  deletedBy: string | null;
}

interface SteerDto {
  id: string;
  runId: string;
  body: string;
  authorUserId: string;
  authorEmail: string;
  status: string;
  createdAt: string;
  deliveredAt: string | null;
  deliveredBy: string | null;
}

interface PresenceDto {
  userId: string;
  email: string;
  surface: string;
  targetKind: string;
  targetId: string | null;
  lastSeenAt: string;
  expiresAt: string;
  online: boolean;
}

interface SnapshotDto {
  project: { id: string; name: string; slug: string };
  caller: { userId: string; role: string };
  members: Array<{ userId: string; email: string; role: string }>;
  activeRuns: Array<{
    id: string;
    automationId: string;
    automationName: string | null;
    avatarId: string | null;
    avatarName: string | null;
    relayId: string | null;
    relayName: string | null;
    run: { id: string; status: string };
  }>;
  pendingApprovals: Array<{ id: string; status: string }>;
  recentComments: CommentDto[];
  presence: PresenceDto[];
  counts: {
    members: number;
    activeRuns: number;
    pendingApprovals: number;
    recentComments: number;
    presence: number;
  };
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  viewer: AuthSession;
  approver: AuthSession;
  admin: AuthSession;
  outsider: AuthSession;
  workspaceId: string;
  otherWorkspaceId: string;
  avatarId: string;
  automationId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "shared-owner@example.test", { name: "Owner" });
  const workspace = await createWorkspace(server, owner, "Shared Project");
  const viewer = await registerUser(server, "shared-viewer@example.test", { name: "Viewer" });
  const approver = await registerUser(server, "shared-member@example.test", { name: "Member" });
  const admin = await registerUser(server, "shared-admin@example.test", { name: "Admin" });
  await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
  await addMemberOrFail(server, owner, workspace.id, approver.user.email, "approver");
  await addMemberOrFail(server, owner, workspace.id, admin.user.email, "admin");

  const outsider = await registerUser(server, "shared-outsider@example.test", { name: "Outsider" });
  const otherWorkspace = await createWorkspace(server, outsider, "Elsewhere");

  const avatarRes = await api<{ avatar: { id: string } }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspace.id}/avatars`,
    {
      body: {
        name: "Shared Engineer",
        role: "Engineer",
        instructions: "Work in the shared project.",
        model: "test/shared-model",
      },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    },
  );
  assert.equal(avatarRes.status, 201, JSON.stringify(avatarRes.body));
  const avatarId = avatarRes.body.avatar.id;

  const automationRes = await api<{ automation: { id: string } }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspace.id}/automations`,
    {
      body: {
        name: "Shared routine",
        prompt: "Inspect the shared project.",
        triggerType: "webhook",
        avatarId,
      },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    },
  );
  assert.equal(automationRes.status, 201, JSON.stringify(automationRes.body));
  return {
    server,
    owner,
    viewer,
    approver,
    admin,
    outsider,
    workspaceId: workspace.id,
    otherWorkspaceId: otherWorkspace.id,
    avatarId,
    automationId: automationRes.body.automation.id,
  };
}

async function queueRun(fx: Fixture): Promise<string> {
  const res = await api<{ run: { id: string; status: string } }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations/${fx.automationId}/run`,
    { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(res.body.run.status, "queued");
  return res.body.run.id;
}

async function claimRun(fx: Fixture, runId: string): Promise<string> {
  const res = await api<{ run: { id: string; status: string } | null; leaseToken?: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
    {
      body: { owner: "shared-test-runner", leaseMs: 60_000 },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.run, "expected a queued run");
  assert.equal(res.body.run.id, runId);
  assert.equal(res.body.run.status, "running");
  assert.ok(res.body.leaseToken);
  return res.body.leaseToken as string;
}

async function completeRun(fx: Fixture, runId: string, leaseToken: string): Promise<void> {
  const res = await api<{ run: { status: string } }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/complete`,
    {
      body: { leaseToken, status: "succeeded" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.run.status, "succeeded");
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), Math.max(10, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

class SseReader {
  private readonly decoder = new TextDecoder();
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = "";
  private cursor = 0;

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.reader = reader;
  }

  async waitFor(marker: string, timeoutMs = 2_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (this.buffer.indexOf(marker, this.cursor) === -1 && Date.now() < deadline) {
      const chunk = await withTimeout(this.reader.read(), deadline - Date.now());
      if (!chunk || chunk.done) break;
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
    const index = this.buffer.indexOf(marker, this.cursor);
    if (index === -1) {
      throw new Error(`no SSE frame containing "${marker}" within ${timeoutMs}ms; got: ${this.buffer.slice(0, 600)}`);
    }
    this.cursor = index + marker.length;
    return this.buffer.slice(Math.max(0, index - 200), index + marker.length + 200);
  }
}

async function openEvents(
  server: TestServer,
  workspaceId: string,
  session: AuthSession,
  lastEventId?: string,
): Promise<{ reader: SseReader; close: () => Promise<void> }> {
  const controller = new AbortController();
  const headers: Record<string, string> = { cookie: session.cookie, accept: "text/event-stream" };
  if (lastEventId) headers["last-event-id"] = lastEventId;
  const response = await fetch(`${server.baseUrl}/api/v1/events?workspaceId=${workspaceId}`, {
    headers,
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const streamReader = (response.body as ReadableStream<Uint8Array>).getReader();
  return {
    reader: new SseReader(streamReader),
    async close() {
      await streamReader.cancel().catch(() => undefined);
      controller.abort();
    },
  };
}

describe("shared projects / multiplayer", () => {
  it("syncs comments, steer messages and run state from client A to client B over SSE", async () => {
    const fx = await fixture();
    const { server, workspaceId } = fx;
    const events = await openEvents(server, workspaceId, fx.viewer);
    try {
      const runId = await queueRun(fx);

      // Presence heartbeat publishes presence.updated.
      const heartbeat = await api<{ presence: PresenceDto; joined: boolean }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/presence`,
        {
          body: { surface: "desktop", targetKind: "project", ttlSeconds: 30 },
          cookie: fx.viewer.cookie,
          csrf: fx.viewer.csrfToken,
        },
      );
      assert.equal(heartbeat.status, 200, JSON.stringify(heartbeat.body));
      assert.equal(heartbeat.body.joined, true);
      assert.equal(heartbeat.body.presence.surface, "desktop");
      assert.match(await events.reader.waitFor('"surface":"desktop"'), /presence\.updated/);

      // Client A (member/approver) posts a comment; client B receives it.
      const commentRes = await api<{ comment: CommentDto }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments`,
        {
          body: { runId, targetKind: "run", body: "Please check the failing step first." },
          cookie: fx.approver.cookie,
          csrf: fx.approver.csrfToken,
        },
      );
      assert.equal(commentRes.status, 201, JSON.stringify(commentRes.body));
      const comment = commentRes.body.comment;
      assert.equal(comment.authorEmail, fx.approver.user.email);
      assert.equal(comment.targetKind, "run");
      assert.match(await events.reader.waitFor(`"id":"${comment.id}"`), /comment\.created/);

      const listed = await api<{ comments: CommentDto[] }>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments?runId=${runId}`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(listed.status, 200);
      assert.equal(listed.body.comments.length, 1);
      assert.equal(listed.body.comments[0]?.id, comment.id);

      // A step comment threads under the run comment.
      const stepRes = await api<{ comment: CommentDto }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments`,
        {
          body: {
            runId,
            targetKind: "step",
            stepId: "step-1",
            replyTo: comment.id,
            body: "Step 1 output looks truncated.",
          },
          cookie: fx.viewer.cookie,
          csrf: fx.viewer.csrfToken,
        },
      );
      assert.equal(stepRes.status, 201, JSON.stringify(stepRes.body));
      assert.equal(stepRes.body.comment.targetKind, "step");
      assert.equal(stepRes.body.comment.stepId, "step-1");
      assert.equal(stepRes.body.comment.replyTo, comment.id);
      await events.reader.waitFor(`"id":"${stepRes.body.comment.id}"`);

      // Run state sync: queued -> running -> succeeded.
      const leaseToken = await claimRun(fx, runId);
      await events.reader.waitFor('"status":"running"');
      const runningSnapshot = await api<SnapshotDto>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(runningSnapshot.status, 200);
      const active = runningSnapshot.body.activeRuns.find((item) => item.id === runId);
      assert.ok(active);
      assert.equal(active.run.status, "running");
      assert.equal(active.avatarId, fx.avatarId);
      assert.equal(active.avatarName, "Shared Engineer");
      assert.equal(active.automationName, "Shared routine");

      // Client A queues a steer message; B sees the SSE frame and the queue.
      const steerRes = await api<{ steer: SteerDto }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/runs/${runId}/steer`,
        {
          body: { body: "Focus on the boundary condition in step 1." },
          cookie: fx.approver.cookie,
          csrf: fx.approver.csrfToken,
        },
      );
      assert.equal(steerRes.status, 201, JSON.stringify(steerRes.body));
      const steer = steerRes.body.steer;
      assert.equal(steer.status, "queued");
      assert.match(await events.reader.waitFor(`"id":"${steer.id}"`), /steer\.queued/);

      const queued = await api<{ steers: SteerDto[]; count: number }>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project/runs/${runId}/steer?status=queued`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(queued.status, 200);
      assert.equal(queued.body.count, 1);
      assert.equal(queued.body.steers[0]?.id, steer.id);

      // The queued hook is also visible in the run's durable event journal.
      const runEvents = await api<{ events: Array<{ kind: string; data: { steerId?: string } }> }>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/automation-runs/${runId}/events`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(runEvents.status, 200);
      assert.ok(runEvents.body.events.some((event) => event.kind === "steer_queued" && event.data.steerId === steer.id));

      const delivered = await api<{ steer: SteerDto }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/steer/${steer.id}/deliver`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
      assert.equal(delivered.body.steer.status, "delivered");
      assert.equal(delivered.body.steer.deliveredBy, fx.owner.user.id);
      assert.match(await events.reader.waitFor(`"id":"${steer.id}"`), /steer\.delivered/);

      // Completing the run removes it from activeRuns and publishes run.updated.
      await completeRun(fx, runId, leaseToken);
      await events.reader.waitFor('"status":"succeeded"');
      const doneSnapshot = await api<SnapshotDto>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(doneSnapshot.status, 200);
      assert.equal(doneSnapshot.body.activeRuns.some((item) => item.id === runId), false);
    } finally {
      await events.close();
      await server.close();
    }
  });

  it("replays missed shared-project events with Last-Event-ID", async () => {
    const fx = await fixture();
    const { server, workspaceId } = fx;
    try {
      const runId = await queueRun(fx);
      const first = await api<{ comment: CommentDto }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments`,
        {
          body: { runId, body: "first" },
          cookie: fx.viewer.cookie,
          csrf: fx.viewer.csrfToken,
        },
      );
      assert.equal(first.status, 201);
      const firstEvent = server.repo
        .listEvents(workspaceId)
        .find((event) => event.type === "comment.created" && event.payloadJson.includes(first.body.comment.id));
      assert.ok(firstEvent);

      const second = await api<{ comment: CommentDto }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments`,
        {
          body: { runId, body: "second while B was offline" },
          cookie: fx.approver.cookie,
          csrf: fx.approver.csrfToken,
        },
      );
      assert.equal(second.status, 201);

      const events = await openEvents(server, workspaceId, fx.viewer, firstEvent.id);
      try {
        const frame = await events.reader.waitFor(`"id":"${second.body.comment.id}"`);
        assert.match(frame, /comment\.created/);
      } finally {
        await events.close();
      }
    } finally {
      await server.close();
    }
  });

  it("enforces the comment and steer permission matrix with edit/delete rules", async () => {
    const fx = await fixture();
    const { server, workspaceId } = fx;
    try {
      const runId = await queueRun(fx);
      const leaseToken = await claimRun(fx, runId);

      // Viewer may comment, but may not steer or read audit.
      const viewerComment = await api<{ comment: CommentDto }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments`,
        {
          body: { runId, body: "viewer note" },
          cookie: fx.viewer.cookie,
          csrf: fx.viewer.csrfToken,
        },
      );
      assert.equal(viewerComment.status, 201);
      const viewerSteer = await api(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/runs/${runId}/steer`,
        { body: { body: "viewer cannot steer" }, cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken },
      );
      assert.equal(viewerSteer.status, 403);
      const viewerAudit = await api(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project/audit`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(viewerAudit.status, 403);

      // Member (approver) may comment and steer.
      const memberComment = await api<{ comment: CommentDto }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments`,
        {
          body: { runId, body: "member note" },
          cookie: fx.approver.cookie,
          csrf: fx.approver.csrfToken,
        },
      );
      assert.equal(memberComment.status, 201);
      const memberSteer = await api(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/runs/${runId}/steer`,
        { body: { body: "member steer" }, cookie: fx.approver.cookie, csrf: fx.approver.csrfToken },
      );
      assert.equal(memberSteer.status, 201);

      // Author edits own comment; another member cannot edit it.
      const edited = await api<{ comment: CommentDto }>(
        server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments/${viewerComment.body.comment.id}`,
        { body: { body: "viewer note (edited)" }, cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken },
      );
      assert.equal(edited.status, 200, JSON.stringify(edited.body));
      assert.equal(edited.body.comment.body, "viewer note (edited)");
      assert.ok(edited.body.comment.editedAt);
      const foreignEdit = await api(
        server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments/${viewerComment.body.comment.id}`,
        { body: { body: "hijack" }, cookie: fx.approver.cookie, csrf: fx.approver.csrfToken },
      );
      assert.equal(foreignEdit.status, 403);

      // Author or admin may delete; a plain member cannot delete another's.
      const memberCannotDelete = await api(
        server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments/${viewerComment.body.comment.id}`,
        { cookie: fx.approver.cookie, csrf: fx.approver.csrfToken },
      );
      assert.equal(memberCannotDelete.status, 403);
      const adminDeletes = await api<{ comment: CommentDto }>(
        server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments/${viewerComment.body.comment.id}`,
        { cookie: fx.admin.cookie, csrf: fx.admin.csrfToken },
      );
      assert.equal(adminDeletes.status, 200, JSON.stringify(adminDeletes.body));
      assert.equal(adminDeletes.body.comment.deleted, true);
      assert.equal(adminDeletes.body.comment.body, "[deleted]");
      assert.equal(adminDeletes.body.comment.deletedBy, fx.admin.user.id);
      const editDeleted = await api(
        server.baseUrl,
        "PATCH",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments/${viewerComment.body.comment.id}`,
        { body: { body: "too late" }, cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken },
      );
      assert.equal(editDeleted.status, 409);

      // Admin can steer and read audit.
      const adminSteer = await api(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/runs/${runId}/steer`,
        { body: { body: "admin steer" }, cookie: fx.admin.cookie, csrf: fx.admin.csrfToken },
      );
      assert.equal(adminSteer.status, 201);
      const audit = await api<{
        entries: Array<{ action: string; actorUserId: string; targetKind: string; targetId: string | null }>;
        count: number;
      }>(server.baseUrl, "GET", `/api/v1/workspaces/${workspaceId}/shared-project/audit`, {
        cookie: fx.admin.cookie,
      });
      assert.equal(audit.status, 200);
      const actions = audit.body.entries.map((entry) => entry.action);
      for (const expected of ["comment.created", "comment.updated", "comment.deleted", "steer.queued"]) {
        assert.ok(actions.includes(expected), `audit missing ${expected}`);
      }
      assert.ok(audit.body.entries.some((entry) => entry.action === "comment.deleted" && entry.actorUserId === fx.admin.user.id));

      // The audit table is append-only at the database layer.
      assert.throws(
        () => server.repo.db.prepare("UPDATE shared_project_audit SET action = 'tampered'").run(),
        /append-only/,
      );
      assert.throws(() => server.repo.db.prepare("DELETE FROM shared_project_audit").run(), /append-only/);

      // Validation and workspace isolation.
      const missingStep = await api(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments`,
        {
          body: { runId, targetKind: "step", body: "no step id" },
          cookie: fx.viewer.cookie,
          csrf: fx.viewer.csrfToken,
        },
      );
      assert.equal(missingStep.status, 400);
      const badReply = await api(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments`,
        {
          body: { runId, replyTo: "spcmt_missing", body: "orphan" },
          cookie: fx.viewer.cookie,
          csrf: fx.viewer.csrfToken,
        },
      );
      assert.equal(badReply.status, 400);
      const outsiderSnapshot = await api(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project`,
        { cookie: fx.outsider.cookie },
      );
      assert.equal(outsiderSnapshot.status, 403);
      const crossRun = await api(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.otherWorkspaceId}/shared-project/comments`,
        {
          body: { runId, body: "wrong workspace" },
          cookie: fx.outsider.cookie,
          csrf: fx.outsider.csrfToken,
        },
      );
      assert.equal(crossRun.status, 404);

      // Steer is only accepted for an active run.
      await completeRun(fx, runId, leaseToken);
      const closedSteer = await api(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/runs/${runId}/steer`,
        { body: { body: "too late" }, cookie: fx.approver.cookie, csrf: fx.approver.csrfToken },
      );
      assert.equal(closedSteer.status, 409);
    } finally {
      await server.close();
    }
  });

  it("tracks presence per project/run and expires stale viewers", async () => {
    const fx = await fixture();
    const { server, workspaceId } = fx;
    try {
      const runId = await queueRun(fx);
      const shortLived = await api<{ presence: PresenceDto; joined: boolean }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/presence`,
        {
          body: { surface: "desktop", targetKind: "project", ttlSeconds: 1 },
          cookie: fx.viewer.cookie,
          csrf: fx.viewer.csrfToken,
        },
      );
      assert.equal(shortLived.status, 200, JSON.stringify(shortLived.body));
      assert.equal(shortLived.body.joined, true);
      assert.equal(shortLived.body.presence.targetId, null);

      const runPresence = await api<{ presence: PresenceDto; joined: boolean }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/presence`,
        {
          body: { surface: "web", targetKind: "run", targetId: runId, ttlSeconds: 60 },
          cookie: fx.approver.cookie,
          csrf: fx.approver.csrfToken,
        },
      );
      assert.equal(runPresence.status, 200);
      assert.equal(runPresence.body.presence.targetId, runId);

      const all = await api<{ viewers: PresenceDto[]; count: number }>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project/presence`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(all.status, 200);
      assert.equal(all.body.count, 2);

      const runOnly = await api<{ viewers: PresenceDto[]; count: number }>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project/presence?targetKind=run&targetId=${runId}`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(runOnly.status, 200);
      assert.equal(runOnly.body.count, 1);
      assert.equal(runOnly.body.viewers[0]?.userId, fx.approver.user.id);

      await new Promise((resolve) => setTimeout(resolve, 1_150));
      const afterExpiry = await api<{ viewers: PresenceDto[]; count: number }>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project/presence`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(afterExpiry.status, 200);
      assert.equal(afterExpiry.body.count, 1);
      assert.equal(afterExpiry.body.viewers[0]?.userId, fx.approver.user.id);

      const left = await api<{ removed: number }>(
        server.baseUrl,
        "DELETE",
        `/api/v1/workspaces/${workspaceId}/shared-project/presence`,
        {
          body: { surface: "web", targetKind: "run", targetId: runId },
          cookie: fx.approver.cookie,
          csrf: fx.approver.csrfToken,
        },
      );
      assert.equal(left.status, 200, JSON.stringify(left.body));
      assert.equal(left.body.removed, 1);
      const empty = await api<{ viewers: PresenceDto[]; count: number }>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project/presence`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(empty.body.count, 0);

      const audit = await api<{ entries: Array<{ action: string }> }>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project/audit`,
        { cookie: fx.admin.cookie },
      );
      const actions = audit.body.entries.map((entry) => entry.action);
      assert.ok(actions.includes("presence.joined"));
      assert.ok(actions.includes("presence.left"));
    } finally {
      await server.close();
    }
  });

  it("serves one shared project snapshot with roles, active runs, approvals and recent comments", async () => {
    const fx = await fixture();
    const { server, workspaceId } = fx;
    try {
      const runId = await queueRun(fx);
      const approvalInput = { target: "shared-project" };
      const approvalRes = await api<{ approval: { id: string; status: string } }>(
        server.baseUrl,
        "POST",
        "/api/v1/approvals",
        {
          body: {
            workspaceId,
            tool: "shell",
            action: "exec",
            target: "shared-host",
            input: approvalInput,
            hostDigest: sha256Hex(canonicalizeJcs(approvalInput)),
          },
          cookie: fx.owner.cookie,
          csrf: fx.owner.csrfToken,
        },
      );
      assert.equal(approvalRes.status, 201, JSON.stringify(approvalRes.body));

      const commentRes = await api<{ comment: CommentDto }>(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/comments`,
        {
          body: { runId, body: "Snapshot should include this." },
          cookie: fx.approver.cookie,
          csrf: fx.approver.csrfToken,
        },
      );
      assert.equal(commentRes.status, 201);
      await api(
        server.baseUrl,
        "POST",
        `/api/v1/workspaces/${workspaceId}/shared-project/presence`,
        {
          body: { surface: "web", targetKind: "run", targetId: runId },
          cookie: fx.viewer.cookie,
          csrf: fx.viewer.csrfToken,
        },
      );

      const snapshot = await api<SnapshotDto>(
        server.baseUrl,
        "GET",
        `/api/v1/workspaces/${workspaceId}/shared-project`,
        { cookie: fx.viewer.cookie },
      );
      assert.equal(snapshot.status, 200, JSON.stringify(snapshot.body));
      assert.equal(snapshot.body.project.id, workspaceId);
      assert.equal(snapshot.body.caller.role, "viewer");
      assert.deepEqual(
        snapshot.body.members.map((member) => member.role).sort(),
        ["admin", "approver", "owner", "viewer"],
      );
      assert.ok(snapshot.body.activeRuns.some((run) => run.id === runId && run.avatarId === fx.avatarId));
      assert.ok(snapshot.body.pendingApprovals.some((approval) => approval.id === approvalRes.body.approval.id));
      assert.ok(snapshot.body.recentComments.some((comment) => comment.id === commentRes.body.comment.id));
      assert.ok(snapshot.body.presence.some((viewer) => viewer.userId === fx.viewer.user.id));
      assert.equal(snapshot.body.counts.activeRuns, snapshot.body.activeRuns.length);
      assert.equal(snapshot.body.counts.pendingApprovals, snapshot.body.pendingApprovals.length);
      assert.equal(snapshot.body.counts.recentComments, snapshot.body.recentComments.length);
    } finally {
      await server.close();
    }
  });
});
