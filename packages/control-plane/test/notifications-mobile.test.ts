/**
 * AV15: cloud follow-up notifications + mobile-friendly approval round-trip.
 *
 * Covers notification outbox/journal events on run completion and approval
 * needed/decided, redaction of secret-bearing inputs, the minimal pending list,
 * the follow-up status endpoint, CSRF/Origin enforcement, workspace auth and
 * idempotent decisions (Idempotency-Key and same-decision replay).
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { NotificationService, MockNotificationSender } from "../src/notifications/service.ts";
import { listNotifications } from "../src/notifications/store.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  mintTokenOrFail,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const SECRET_API_KEY = "sk-live-super-secret-1234567890";
const SECRET_TOKEN = "drg_supersecrettoken1234567890";
const SECRET_BEARER = "Bearer abcdefghijklmnopqrstuvwxyz";

interface ApprovalDto {
  id: string;
  status: string;
  decisionSignature: string | null;
  decidedBy: string | null;
}

interface NotificationRow {
  id: string;
  workspaceId: string;
  userId: string | null;
  kind: string;
  status: string;
  adapter: string | null;
  payloadJson: string;
  eventId: string | null;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  approver: AuthSession;
  viewer: AuthSession;
  outsider: AuthSession;
  approverToken: string;
  workspaceId: string;
  otherWorkspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner-av15@example.test");
  const workspace = await createWorkspace(server, owner, "AV15 Workspace");
  const approver = await registerUser(server, "approver-av15@example.test");
  await addMemberOrFail(server, owner, workspace.id, approver.user.email, "approver");
  const viewer = await registerUser(server, "viewer-av15@example.test");
  await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
  const outsider = await registerUser(server, "outsider-av15@example.test");
  const otherWorkspace = await createWorkspace(server, outsider, "Other AV15 Workspace");
  const approverToken = (await mintTokenOrFail(server, owner, workspace.id, "av15-approver", "approver")).token;
  return {
    server,
    owner,
    approver,
    viewer,
    outsider,
    approverToken,
    workspaceId: workspace.id,
    otherWorkspaceId: otherWorkspace.id,
  };
}

function approvalBody(workspaceId: string, input: unknown, extra: Record<string, unknown> = {}) {
  return {
    workspaceId,
    tool: "shell",
    action: "exec",
    target: "build-host-01",
    input,
    hostDigest: sha256Hex(canonicalizeJcs(input)),
    ...extra,
  };
}

function allStoredText(server: TestServer, workspaceId: string): string {
  const events = server.repo.listEvents(workspaceId, 500).map((event) => event.payloadJson).join("\n");
  const outbox = listNotifications(server.repo, workspaceId, 200)
    .map((row) => row.payloadJson)
    .join("\n");
  return `${events}\n${outbox}`;
}

describe("AV15 notifications and mobile follow-up", () => {
  let fx: Fixture;

  before(async () => {
    fx = await fixture();
  });

  after(async () => {
    await fx.server.close();
  });

  it("emits a redacted notification event when an automation run completes", async () => {
    const created = await api<{ automation: { id: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automations`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { name: "Nightly", prompt: "Do work", triggerType: "interval", schedule: "60" },
      },
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const automationId = created.body.automation.id;

    const queued = await api<{ run: { id: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automationId}/run`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(queued.status, 202, JSON.stringify(queued.body));
    const runId = queued.body.run.id;

    const claimed = await api<{ run: { id: string } | null; leaseToken?: string }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
      { body: { owner: "av15-worker", leaseMs: 60_000 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
    assert.equal(claimed.body.run?.id, runId);
    const leaseToken = claimed.body.leaseToken as string;

    const completed = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/complete`,
      { body: { leaseToken, status: "succeeded" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(completed.status, 200, JSON.stringify(completed.body));

    const outbox = listNotifications(fx.server.repo, fx.workspaceId, 200).filter(
      (row) => row.kind === "run.completed",
    );
    assert.equal(outbox.length, 1);
    const payload = JSON.parse(outbox[0]?.payloadJson as string) as {
      title: string;
      deepLink: string;
      data: { runId: string; automationId: string; status: string };
    };
    assert.equal(payload.data.runId, runId);
    assert.equal(payload.data.automationId, automationId);
    assert.equal(payload.data.status, "succeeded");
    assert.match(payload.deepLink, new RegExp(`/automations/${automationId}`));
    assert.ok(outbox[0]?.eventId);

    const event = fx.server.repo
      .listEvents(fx.workspaceId, 500)
      .find((row) => row.type === "notification.run.completed");
    assert.ok(event, "run completion notification is in the event journal");
    const eventPayload = JSON.parse(event.payloadJson) as { notificationId: string; data: { runId: string } };
    assert.equal(eventPayload.notificationId, outbox[0]?.id);
    assert.equal(eventPayload.data.runId, runId);

    // A retryable failure is queued again and is not a completion notification.
    const queued2 = await api<{ run: { id: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automationId}/run`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    const claimed2 = await api<{ run: { id: string } | null; leaseToken?: string }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
      { body: { owner: "av15-worker", leaseMs: 60_000 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(claimed2.body.run?.id, queued2.body.run.id);
    const retried = await api<{ run: { status: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${queued2.body.run.id}/complete`,
      {
        body: {
          leaseToken: claimed2.body.leaseToken,
          status: "failed",
          retryable: true,
          errorClass: "transient",
        },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.run.status, "queued");
    assert.equal(
      listNotifications(fx.server.repo, fx.workspaceId, 200).filter((row) => row.kind === "run.completed").length,
      1,
    );
  });

  it("emits approval-needed events with redaction and a minimal deep-linkable pending list", async () => {
    const input = {
      command: "deploy",
      apiKey: SECRET_API_KEY,
      token: SECRET_TOKEN,
      header: SECRET_BEARER,
      nested: { password: "hunter2-super-secret" },
    };
    const created = await api<{ approval: ApprovalDto }>(
      fx.server.baseUrl,
      "POST",
      "/api/v1/approvals",
      {
        cookie: fx.approver.cookie,
        csrf: fx.approver.csrfToken,
        body: approvalBody(fx.workspaceId, input),
      },
    );
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const approvalId = created.body.approval.id;

    const outbox = listNotifications(fx.server.repo, fx.workspaceId, 200).filter(
      (row) => row.kind === "approval.requested",
    );
    assert.ok(outbox.some((row) => JSON.parse(row.payloadJson).data.approvalId === approvalId));
    const stored = allStoredText(fx.server, fx.workspaceId);
    assert.ok(!stored.includes(SECRET_API_KEY), "API key must be redacted from journal/outbox");
    assert.ok(!stored.includes(SECRET_TOKEN), "token must be redacted from journal/outbox");
    assert.ok(!stored.includes("abcdefghijklmnopqrstuvwxyz"), "Bearer value must be redacted");
    assert.ok(!stored.includes("hunter2-super-secret"), "nested password must be redacted");
    assert.match(stored, /\[redacted\]/);

    const pending = await api<{ approvals: Array<Record<string, unknown>>; count: number; serverTime: string }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/approvals/pending?workspaceId=${fx.workspaceId}`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(pending.status, 200, JSON.stringify(pending.body));
    const row = pending.body.approvals.find((entry) => entry.id === approvalId);
    assert.ok(row, "pending list contains the approval");
    assert.deepEqual(
      Object.keys(row as Record<string, unknown>).sort(),
      [
        "action",
        "appLink",
        "assigneeRole",
        "assigneeUserId",
        "deepLink",
        "expiresAt",
        "id",
        "requestedAt",
        "secondsRemaining",
        "status",
        "target",
        "tool",
        "workspaceId",
      ],
    );
    assert.equal(row?.status, "pending");
    assert.match(String(row?.deepLink), new RegExp(`/approvals/${approvalId}$`));
    assert.equal(row?.appLink, `dirgha://approvals/${approvalId}`);
    assert.ok(!("input" in (row as Record<string, unknown>)));
    assert.ok(!("hostDigest" in (row as Record<string, unknown>)));
    assert.ok(!("decisionSignature" in (row as Record<string, unknown>)));

    const followUp = await api<{
      pendingApprovals: Array<{ id: string }>;
      notifications: Array<{ kind: string; title: string; body: string }>;
      counts: { pendingApprovals: number; notifications: number };
    }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/follow-up?workspaceId=${fx.workspaceId}`,
      { cookie: fx.approver.cookie },
    );
    assert.equal(followUp.status, 200, JSON.stringify(followUp.body));
    assert.ok(followUp.body.pendingApprovals.some((entry) => entry.id === approvalId));
    assert.ok(followUp.body.notifications.some((entry) => entry.kind === "approval.requested"));
    assert.equal(followUp.body.counts.pendingApprovals, followUp.body.pendingApprovals.length);
    const followUpText = JSON.stringify(followUp.body);
    assert.ok(!followUpText.includes(SECRET_API_KEY));
    assert.ok(!followUpText.includes(SECRET_TOKEN));

    // A viewer can read follow-up status but gets no actionable pending decisions.
    const viewerFollowUp = await api<{ pendingApprovals: unknown[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/follow-up?workspaceId=${fx.workspaceId}`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(viewerFollowUp.status, 200);
    assert.deepEqual(viewerFollowUp.body.pendingApprovals, []);
  });

  it("enforces CSRF, Origin and workspace membership on approval decisions", async () => {
    const created = await api<{ approval: ApprovalDto }>(
      fx.server.baseUrl,
      "POST",
      "/api/v1/approvals",
      {
        cookie: fx.approver.cookie,
        csrf: fx.approver.csrfToken,
        body: approvalBody(fx.workspaceId, { command: "echo csrf" }),
      },
    );
    assert.equal(created.status, 201);
    const approvalId = created.body.approval.id;
    const decidePath = `/api/v1/approvals/${approvalId}/decide`;

    const anonymous = await api(fx.server.baseUrl, "POST", decidePath, { body: { decision: "approve" } });
    assert.equal(anonymous.status, 401);

    const noCsrf = await api(fx.server.baseUrl, "POST", decidePath, {
      cookie: fx.approver.cookie,
      body: { decision: "approve" },
    });
    assert.equal(noCsrf.status, 403);

    const badOrigin = await api(fx.server.baseUrl, "POST", decidePath, {
      cookie: fx.approver.cookie,
      csrf: fx.approver.csrfToken,
      headers: { origin: "https://evil.example" },
      body: { decision: "approve" },
    });
    assert.equal(badOrigin.status, 403);

    const viewer = await api(fx.server.baseUrl, "POST", decidePath, {
      cookie: fx.viewer.cookie,
      csrf: fx.viewer.csrfToken,
      body: { decision: "approve" },
    });
    assert.equal(viewer.status, 403);

    const outsider = await api(fx.server.baseUrl, "POST", decidePath, {
      cookie: fx.outsider.cookie,
      csrf: fx.outsider.csrfToken,
      body: { decision: "approve" },
    });
    assert.equal(outsider.status, 403);

    const outsiderPending = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/approvals/pending?workspaceId=${fx.workspaceId}`,
      { cookie: fx.outsider.cookie },
    );
    assert.equal(outsiderPending.status, 403);

    const outsiderFollowUp = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/follow-up?workspaceId=${fx.workspaceId}`,
      { cookie: fx.outsider.cookie },
    );
    assert.equal(outsiderFollowUp.status, 403);

    // Same-origin session call succeeds and emits the decision notification.
    const decided = await api<{ approval: ApprovalDto; applied: { applied: boolean } }>(
      fx.server.baseUrl,
      "POST",
      decidePath,
      {
        cookie: fx.approver.cookie,
        csrf: fx.approver.csrfToken,
        headers: { origin: new URL(fx.server.baseUrl).origin },
        body: { decision: "approve", note: "ok" },
      },
    );
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.approval.status, "approved");
    const decidedNotifications = listNotifications(fx.server.repo, fx.workspaceId, 200).filter(
      (row) => row.kind === "approval.decided" && JSON.parse(row.payloadJson).data.approvalId === approvalId,
    );
    assert.equal(decidedNotifications.length, 1);
    assert.ok(
      fx.server.repo.listEvents(fx.workspaceId, 500).some((event) => event.type === "notification.approval.decided"),
    );
  });

  it("returns the prior result for replayed Idempotency-Key and same-decision double submits", async () => {
    const created = await api<{ approval: ApprovalDto }>(
      fx.server.baseUrl,
      "POST",
      "/api/v1/approvals",
      {
        cookie: fx.approver.cookie,
        csrf: fx.approver.csrfToken,
        body: approvalBody(fx.workspaceId, { command: "echo idempotent" }),
      },
    );
    assert.equal(created.status, 201);
    const approvalId = created.body.approval.id;
    const path = `/api/v1/approvals/${approvalId}/decide`;

    const first = await api<{ approval: ApprovalDto; applied: { applied: boolean; error?: string } }>(
      fx.server.baseUrl,
      "POST",
      path,
      {
        cookie: fx.approver.cookie,
        csrf: fx.approver.csrfToken,
        headers: { "idempotency-key": "av15-decision-key-1" },
        body: { decision: "refuse", note: "no" },
      },
    );
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.approval.status, "refused");
    assert.equal(first.headers.get("idempotency-replayed"), null);

    const beforeReplay = {
      events: fx.server.repo.listEvents(fx.workspaceId, 500).length,
      outbox: listNotifications(fx.server.repo, fx.workspaceId, 200).length,
    };

    const replay = await api<{ approval: ApprovalDto; applied: { applied: boolean } }>(
      fx.server.baseUrl,
      "POST",
      path,
      {
        cookie: fx.approver.cookie,
        csrf: fx.approver.csrfToken,
        headers: { "idempotency-key": "av15-decision-key-1" },
        body: { decision: "refuse", note: "no" },
      },
    );
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.headers.get("idempotency-replayed"), "true");
    assert.deepEqual(replay.body, first.body);
    assert.equal(fx.server.repo.listEvents(fx.workspaceId, 500).length, beforeReplay.events);
    assert.equal(listNotifications(fx.server.repo, fx.workspaceId, 200).length, beforeReplay.outbox);

    // Same-decision double submit without a key also replays the prior result.
    const doubleSubmit = await api<{ approval: ApprovalDto; applied: { applied: boolean } }>(
      fx.server.baseUrl,
      "POST",
      path,
      {
        cookie: fx.approver.cookie,
        csrf: fx.approver.csrfToken,
        body: { decision: "refuse" },
      },
    );
    assert.equal(doubleSubmit.status, 200, JSON.stringify(doubleSubmit.body));
    assert.equal(doubleSubmit.headers.get("idempotency-replayed"), "true");
    assert.deepEqual(doubleSubmit.body, first.body);

    // A conflicting decision is still a 409.
    const conflicting = await api(fx.server.baseUrl, "POST", path, {
      cookie: fx.approver.cookie,
      csrf: fx.approver.csrfToken,
      body: { decision: "approve" },
    });
    assert.equal(conflicting.status, 409);

    // An Idempotency-Key is scoped and cannot be reused for a different approval.
    const second = await api<{ approval: ApprovalDto }>(
      fx.server.baseUrl,
      "POST",
      "/api/v1/approvals",
      {
        cookie: fx.approver.cookie,
        csrf: fx.approver.csrfToken,
        body: approvalBody(fx.workspaceId, { command: "echo other" }),
      },
    );
    const reuse = await api(fx.server.baseUrl, "POST", `/api/v1/approvals/${second.body.approval.id}/decide`, {
      cookie: fx.approver.cookie,
      csrf: fx.approver.csrfToken,
      headers: { "idempotency-key": "av15-decision-key-1" },
      body: { decision: "approve" },
    });
    assert.equal(reuse.status, 409);

    // Bearer callers are exempt from CSRF and can decide another workspace approval.
    const otherCreated = await api<{ approval: ApprovalDto }>(
      fx.server.baseUrl,
      "POST",
      "/api/v1/approvals",
      {
        cookie: fx.outsider.cookie,
        csrf: fx.outsider.csrfToken,
        body: approvalBody(fx.otherWorkspaceId, { command: "echo isolated" }),
      },
    );
    assert.equal(otherCreated.status, 201);
    const crossWorkspace = await api(fx.server.baseUrl, "POST", `/api/v1/approvals/${otherCreated.body.approval.id}/decide`, {
      token: fx.approverToken,
      body: { decision: "approve" },
    });
    assert.equal(crossWorkspace.status, 403);
    const ownTokenDecide = await api(fx.server.baseUrl, "POST", `/api/v1/approvals/${second.body.approval.id}/decide`, {
      token: fx.approverToken,
      body: { decision: "approve" },
    });
    assert.equal(ownTokenDecide.status, 200, JSON.stringify(ownTokenDecide.body));
  });

  it("delivers through the pluggable adapter and records the mock sender outcome", async () => {
    const sender = new MockNotificationSender();
    const now = new Date();
    const service = new NotificationService({
      repo: fx.server.repo,
      events: fx.server.events,
      sender,
      now: () => now,
    });
    const row = service.emit({
      workspaceId: fx.workspaceId,
      userId: fx.approver.user.id,
      kind: "turn.completed",
      title: "Turn done",
      body: `Done with ${SECRET_BEARER}`,
      deepLink: "/runs/trc_1",
      data: { traceId: "trc_1", apiKey: SECRET_API_KEY, nested: { token: SECRET_TOKEN } },
    });
    assert.equal(sender.messages.length, 1);
    const message = sender.messages[0];
    assert.equal(message?.kind, "turn.completed");
    assert.ok(!message?.body.includes("abcdefghijklmnopqrstuvwxyz"));
    assert.equal(message?.data.apiKey, "[redacted]");
    assert.equal((message?.data.nested as { token: string }).token, "[redacted]");
    assert.equal(row.status, "sent");
    assert.equal(row.adapter, "mock");
    assert.ok(row.deliveredAt);
    const stored = listNotifications(fx.server.repo, fx.workspaceId, 200).find((entry) => entry.id === row.id);
    assert.equal(stored?.status, "sent");
    assert.equal(stored?.adapter, "mock");
    assert.ok(!(stored?.payloadJson ?? "").includes(SECRET_API_KEY));
    assert.ok(fx.server.repo.listEvents(fx.workspaceId, 500).some((event) => event.type === "notification.turn.completed"));
  });

  it("scopes follow-up notifications per workspace and user", async () => {
    const other = await api<{ notifications: Array<{ workspaceId: string; data: { approvalId?: string } }> }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/follow-up?workspaceId=${fx.otherWorkspaceId}`,
      { cookie: fx.outsider.cookie },
    );
    assert.equal(other.status, 200);
    assert.ok(other.body.notifications.every((entry) => entry.workspaceId === fx.otherWorkspaceId));
    assert.ok(
      other.body.notifications.every(
        (entry) => entry.workspaceId === fx.otherWorkspaceId && !JSON.stringify(entry).includes(fx.workspaceId),
      ),
    );
    assert.ok(listNotifications(fx.server.repo, fx.otherWorkspaceId, 50).every((row) => row.workspaceId === fx.otherWorkspaceId));
    assert.ok(listNotifications(fx.server.repo, fx.workspaceId, 200).every((row) => row.workspaceId === fx.workspaceId));
  });
});
