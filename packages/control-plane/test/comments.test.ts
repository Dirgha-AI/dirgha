/**
 * Comments on a run and on one trace entry: threading, author and timestamp
 * from the resolved identity, resolution rules, and cascade on run delete.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { api, startTestServer } from "./support.ts";
import { addTeammate, buildSignedTrace, createRun, generateEd25519Keypair, seedTeam } from "./team-helpers.ts";
import type { AuthSession } from "./auth-helpers.ts";

interface CommentShape {
  id: string;
  runId: string;
  targetKind: string;
  targetId: string | null;
  replyTo: string | null;
  body: string;
  authorUserId: string;
  authorEmail: string;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

test("comments", async (t) => {
  const server = await startTestServer();
  const team = await seedTeam(server, "Comment workspace");
  const keys = generateEd25519Keypair();
  const created = await createRun(server, team, {
    title: "Commentable run",
    verdicts: [{ id: "build", status: "pass", detail: "ok" }],
    trace: buildSignedTrace(keys),
    publicKeyPem: keys.publicKeyPem,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const runId = (created.body.run as { id: string }).id;

  const viewer = await addTeammate(server, team, "viewer", "commenter");
  const approver = await addTeammate(server, team, "approver", "reviewer");

  t.after(async () => {
    await server.close();
  });

  const comment = (session: AuthSession, body: Record<string, unknown>) =>
    api<{ comment: CommentShape }>(server.baseUrl, "POST", `/api/v1/runs/${runId}/comments`, {
      body,
      cookie: session.cookie,
      csrf: session.csrfToken,
    });

  await t.test("records author and timestamp from the session, not the body", async () => {
    const createdComment = await comment(viewer, {
      targetKind: "run",
      body: "First pass — the rail is too wide.",
      authorUserId: "usr_somebody_else",
      createdAt: "1999-01-01T00:00:00.000Z",
    });
    assert.equal(createdComment.status, 201, JSON.stringify(createdComment.body));
    const row = createdComment.body.comment;
    assert.equal(row.authorUserId, viewer.user.id);
    assert.equal(row.authorEmail, viewer.user.email);
    assert.notEqual(row.createdAt, "1999-01-01T00:00:00.000Z");
    assert.match(row.createdAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(row.targetKind, "run");
    assert.equal(row.targetId, null);
  });

  await t.test("threads a reply and lists oldest first", async () => {
    const parent = await comment(approver, { targetKind: "run", body: "Agree — and the header wraps." });
    assert.equal(parent.status, 201);
    const reply = await comment(viewer, {
      targetKind: "run",
      body: "Fixed in the next commit.",
      replyTo: parent.body.comment.id,
    });
    assert.equal(reply.status, 201);
    assert.equal(reply.body.comment.replyTo, parent.body.comment.id);

    const listed = await api<{ comments: CommentShape[] }>(server.baseUrl, "GET", `/api/v1/runs/${runId}/comments`, {
      cookie: viewer.cookie,
    });
    assert.equal(listed.status, 200);
    const ids = listed.body.comments.map((row) => row.id);
    assert.ok(ids.indexOf(parent.body.comment.id) < ids.indexOf(reply.body.comment.id), "oldest first");
  });

  await t.test("targets a trace entry by seq and rejects one that does not exist", async () => {
    const onEntry = await comment(approver, {
      targetKind: "entry",
      targetId: "2",
      body: "This REFUSE is the real finding.",
    });
    assert.equal(onEntry.status, 201, JSON.stringify(onEntry.body));
    assert.equal(onEntry.body.comment.targetId, "2");

    const missing = await comment(approver, { targetKind: "entry", targetId: "99", body: "no such entry" });
    assert.equal(missing.status, 400);

    const noTarget = await comment(approver, { targetKind: "entry", body: "forgot the target" });
    assert.equal(noTarget.status, 400);
  });

  await t.test("rejects a reply that points at another run's comment", async () => {
    const other = await createRun(server, team, {
      title: "Other run",
      verdicts: [{ id: "x", status: "skip", detail: null }],
    });
    const otherRunId = (other.body.run as { id: string }).id;
    const foreign = await api<{ comment: CommentShape }>(server.baseUrl, "POST", `/api/v1/runs/${otherRunId}/comments`, {
      body: { targetKind: "run", body: "elsewhere" },
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(foreign.status, 201);

    const crossed = await comment(viewer, {
      targetKind: "run",
      body: "cross-run reply",
      replyTo: foreign.body.comment.id,
    });
    assert.equal(crossed.status, 400);
  });

  await t.test("resolves for the author, and otherwise only for an approver", async () => {
    const mine = await comment(viewer, { targetKind: "run", body: "resolve me" });
    const resolved = await api<{ comment: CommentShape }>(
      server.baseUrl,
      "POST",
      `/api/v1/comments/${mine.body.comment.id}/resolve`,
      { cookie: viewer.cookie, csrf: viewer.csrfToken },
    );
    assert.equal(resolved.status, 200);
    assert.ok(resolved.body.comment.resolvedAt);
    assert.equal(resolved.body.comment.resolvedBy, viewer.user.id);

    const again = await api<{ comment: CommentShape }>(
      server.baseUrl,
      "POST",
      `/api/v1/comments/${mine.body.comment.id}/resolve`,
      { cookie: viewer.cookie, csrf: viewer.csrfToken },
    );
    assert.equal(again.status, 200);
    assert.equal(again.body.comment.resolvedAt, resolved.body.comment.resolvedAt, "resolving twice is a no-op");

    const someoneElses = await comment(approver, { targetKind: "run", body: "their comment" });
    const viewerCannot = await api(server.baseUrl, "POST", `/api/v1/comments/${someoneElses.body.comment.id}/resolve`, {
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerCannot.status, 403, "a viewer may not resolve someone else's thread");

    const approverCan = await api(server.baseUrl, "POST", `/api/v1/comments/${someoneElses.body.comment.id}/resolve`, {
      cookie: approver.cookie,
      csrf: approver.csrfToken,
    });
    assert.equal(approverCan.status, 200);
  });

  await t.test("keeps comments scoped to members", async () => {
    const outsider = await addTeammate(server, await seedTeam(server, "Elsewhere"), "viewer", "outsider");
    const denied = await comment(outsider, { targetKind: "run", body: "not my workspace" });
    assert.equal(denied.status, 403);
  });

  await t.test("deleting the run deletes its comments", async () => {
    const removed = await api(server.baseUrl, "DELETE", `/api/v1/runs/${runId}`, {
      cookie: team.owner.cookie,
      csrf: team.owner.csrfToken,
    });
    assert.equal(removed.status, 204);
    assert.equal(server.repo.listRunComments(runId).length, 0);
    const missing = await api(server.baseUrl, "GET", `/api/v1/runs/${runId}/comments`, { cookie: viewer.cookie });
    assert.equal(missing.status, 404);
  });
});
