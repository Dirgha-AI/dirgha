/**
 * Avatar relay P1 slice over the real control plane:
 *
 * 1. `POST /avatar-relays/:id/promote` switches the loop's best artifact and
 *    score to a scored runner-up leg and journals `relay_leg_promoted`, without
 *    changing status, budget or spent cents.
 * 2. `POST /avatar-relays/:id/raise-budget` only opens a pending `avatar.relay`
 *    approval; the relay mutates once, when that approval is approved, through
 *    the fail-closed applier wired into the approvals decision route.
 *
 * Every URL is a literal full route path so route-coverage.test.ts stays honest.
 */

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  mintTokenOrFail,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";
import { sha256Hex } from "../src/lib/crypto.ts";
import { applyApprovedRelayAction, RELAY_APPROVAL_TOOL } from "../src/avatars/relay-apply.ts";
import { RELAY_BUDGET_MAX_CENTS } from "../src/avatars/relay-store.ts";
import type { ApprovalRow } from "../src/types.ts";

const EVAL_NUMBER = resolve(import.meta.dirname, "../../..", "bench/relay-swarm/eval-number.mjs");

interface RelayDto {
  id: string;
  workspaceId: string;
  name: string;
  direction: "minimize" | "maximize";
  targetScore: number | null;
  bestScore: number | null;
  bestArtifact: string | null;
  bestSha256: string | null;
  budgetCents: number;
  spentCents: number;
  legBudgetCents: number;
  maxLegs: number;
  legsUsed: number;
  status: string;
  updatedAt: string;
}

interface LegDto {
  id: string;
  relayId: string;
  legNumber: number;
  runId: string | null;
  status: string;
  resultScore: number | null;
  resultArtifact: string | null;
  resultSha256: string | null;
  verdict: string | null;
}

interface RelayEventDto {
  id: string;
  seq: number;
  kind: string;
  data: Record<string, unknown>;
}

interface RelayDetail {
  relay: RelayDto;
  legs: LegDto[];
  events: RelayEventDto[];
}

interface ApprovalDto {
  id: string;
  workspaceId: string;
  tool: string;
  action: string;
  target: string;
  input: unknown;
  ruleId: string | null;
  status: string;
}

interface ClaimedRun {
  id: string;
  relayLegId: string | null;
  status: string;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  viewer: AuthSession;
  viewerToken: string;
  runnerToken: string;
  workspaceId: string;
  otherOwner: AuthSession;
  otherWorkspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner-relay-p1@example.com");
  const workspace = await createWorkspace(server, owner, "Relay P1 WS");
  const viewer = await registerUser(server, "viewer-relay-p1@example.com");
  await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
  const viewerToken = (await mintTokenOrFail(server, owner, workspace.id, "viewer-token", "viewer")).token;
  const runnerToken = (await mintTokenOrFail(server, owner, workspace.id, "runner-token", "approver")).token;
  const otherOwner = await registerUser(server, "other-relay-p1@example.com");
  const otherWorkspace = await createWorkspace(server, otherOwner, "Other Relay P1 WS");
  return {
    server,
    owner,
    viewer,
    viewerToken,
    runnerToken,
    workspaceId: workspace.id,
    otherOwner,
    otherWorkspaceId: otherWorkspace.id,
  };
}

function relayBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Relay P1 numeric hill climb",
    goalPrompt: "Improve the numeric artifact to minimize its score.",
    evaluatorCmd: process.execPath,
    evaluatorArgs: [EVAL_NUMBER, "artifact.txt"],
    artifactPath: "artifact.txt",
    seedArtifact: "100",
    targetScore: null,
    budgetCents: 100,
    legBudgetCents: 10,
    maxLegs: 5,
    ...overrides,
  };
}

async function createRelay(
  fx: Fixture,
  overrides: Record<string, unknown> = {},
): Promise<{ relay: RelayDto; leg: LegDto | null }> {
  const res = await api<{ relay: RelayDto; leg: LegDto | null }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/avatar-relays`,
    { body: relayBody(overrides), cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(res.status, 201, `create relay: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

async function claimRelayRun(fx: Fixture): Promise<{ run: ClaimedRun; leaseToken: string }> {
  const res = await api<{ run: ClaimedRun | null; leaseToken?: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
    { body: { owner: "relay-p1-runner", leaseMs: 60_000 }, token: fx.runnerToken },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.run, "expected a queued relay run");
  assert.ok(res.body.leaseToken, "expected a lease token");
  return { run: res.body.run as ClaimedRun, leaseToken: res.body.leaseToken as string };
}

async function submitArtifact(
  fx: Fixture,
  runId: string,
  leaseToken: string,
  content: string,
): Promise<{ status: number; body: { verdict?: string; accepted?: boolean; relayStatus?: string } }> {
  return api(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/relay-artifact`,
    { body: { leaseToken, content }, token: fx.runnerToken },
  );
}

async function completeRun(fx: Fixture, runId: string, leaseToken: string): Promise<void> {
  const res = await api(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/complete`,
    { body: { leaseToken, status: "succeeded" }, token: fx.runnerToken },
  );
  assert.equal(res.status, 200, `complete: ${res.status} ${JSON.stringify(res.body)}`);
}

async function getRelay(fx: Fixture, relayId: string): Promise<RelayDetail> {
  const res = await api<RelayDetail>(
    fx.server.baseUrl,
    "GET",
    `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relayId}`,
    { cookie: fx.owner.cookie },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

async function promote(
  fx: Fixture,
  relayId: string,
  body: Record<string, unknown>,
  opts: { cookie?: AuthSession; csrf?: boolean; workspaceId?: string } = {},
): Promise<{ status: number; body: any }> {
  const workspaceId = opts.workspaceId ?? fx.workspaceId;
  const cookie = opts.cookie ?? fx.owner;
  return api(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspaceId}/avatar-relays/${relayId}/promote`,
    { body, cookie: cookie.cookie, ...(opts.csrf === false ? {} : { csrf: cookie.csrfToken }) },
  );
}

async function raiseBudget(
  fx: Fixture,
  relayId: string,
  body: Record<string, unknown>,
  opts: { cookie?: AuthSession; csrf?: boolean; workspaceId?: string } = {},
): Promise<{ status: number; body: any }> {
  const workspaceId = opts.workspaceId ?? fx.workspaceId;
  const cookie = opts.cookie ?? fx.owner;
  return api(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspaceId}/avatar-relays/${relayId}/raise-budget`,
    { body, cookie: cookie.cookie, ...(opts.csrf === false ? {} : { csrf: cookie.csrfToken }) },
  );
}

function decide(fx: Fixture, approvalId: string, decision: "approve" | "refuse"): Promise<{ status: number; body: any }> {
  return api(
    fx.server.baseUrl,
    "POST",
    `/api/v1/approvals/${approvalId}/decide`,
    { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { decision } },
  );
}

function assertEventSequence(events: RelayEventDto[]): void {
  assert.deepEqual(
    events.map((event) => event.seq),
    events.map((_, index) => index + 1),
    "events are numbered contiguously from 1",
  );
}

describe("avatar relay P1: runner-up promotion", () => {
  it("promotes a scored runner-up leg, records the event and leaves status/budget untouched", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());

    const created = await createRelay(fx);
    const relayId = created.relay.id;

    // Leg 1: 95 promotes (best 95).
    const run1 = await claimRelayRun(fx);
    const r1 = await submitArtifact(fx, run1.run.id, run1.leaseToken, "95");
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.verdict, "promoted");
    await completeRun(fx, run1.run.id, run1.leaseToken);

    // Leg 2: 97 is worse than 95 -> rejected, but it is a scored runner-up.
    const run2 = await claimRelayRun(fx);
    const r2 = await submitArtifact(fx, run2.run.id, run2.leaseToken, "97");
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r2.body.verdict, "not_improved");
    assert.equal(r2.body.accepted, false);
    await completeRun(fx, run2.run.id, run2.leaseToken);

    // Leg 3: non-numeric -> evaluator_error, resultScore null (not promotable).
    const run3 = await claimRelayRun(fx);
    const r3 = await submitArtifact(fx, run3.run.id, run3.leaseToken, "not-a-number");
    assert.equal(r3.status, 200, JSON.stringify(r3.body));
    assert.equal(r3.body.verdict, "evaluator_error");
    await completeRun(fx, run3.run.id, run3.leaseToken);

    const before = await getRelay(fx, relayId);
    assert.equal(before.relay.bestScore, 95);
    assert.equal(before.relay.status, "active");
    assert.equal(before.relay.spentCents, 40);
    assert.equal(before.relay.legsUsed, 4);
    assert.deepEqual(
      before.legs.map((leg) => leg.status),
      ["promoted", "rejected", "failed", "queued"],
    );
    const [leg1, leg2, leg3, leg4] = before.legs;
    assert.ok(leg1 && leg2 && leg3 && leg4);
    assert.equal(leg2.resultScore, 97);
    assert.equal(leg2.resultArtifact, "97");
    assert.equal(leg3.resultScore, null);

    // Promote the rejected runner-up leg with a reason.
    const promoted = await promote(fx, relayId, { legId: leg2.id, reason: "  runner-up ceiling  " });
    assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
    assert.equal(promoted.body.promotedLegId, leg2.id);
    assert.equal(promoted.body.relay.id, relayId);
    assert.equal(promoted.body.relay.bestScore, 97);
    assert.equal(promoted.body.relay.bestArtifact, "97");
    assert.equal(promoted.body.relay.bestSha256, sha256Hex("97"));
    assert.equal(promoted.body.relay.status, "active", "promotion keeps status truthful");
    assert.equal(promoted.body.relay.spentCents, 40, "promotion never refills budget");
    assert.equal(promoted.body.relay.legsUsed, 4, "promotion never enqueues a leg");
    assert.equal(promoted.body.relay.budgetCents, 100);

    const after = await getRelay(fx, relayId);
    assert.equal(after.relay.bestScore, 97);
    assert.equal(after.relay.bestArtifact, "97");
    assert.equal(after.relay.bestSha256, sha256Hex("97"));
    assert.equal(after.relay.spentCents, 40);
    assertEventSequence(after.events);
    assert.equal(after.events.length, before.events.length + 1);
    const event = after.events[after.events.length - 1] as RelayEventDto;
    assert.equal(event.kind, "relay_leg_promoted");
    assert.deepEqual(event.data, {
      legId: leg2.id,
      legNumber: 2,
      score: 97,
      previousBestScore: 95,
      reason: "runner-up ceiling",
    });
    const eventJson = JSON.stringify(event);
    assert.equal(eventJson.includes(run2.leaseToken), false, "event never contains a lease token");
    assert.equal(eventJson.includes(EVAL_NUMBER), false, "event never contains evaluator config");
    assert.equal("resultArtifact" in event.data, false, "event never contains artifact bodies");

    // Optional reason: omitted -> null in the event.
    const promotedAgain = await promote(fx, relayId, { legId: leg1.id });
    assert.equal(promotedAgain.status, 200, JSON.stringify(promotedAgain.body));
    assert.equal(promotedAgain.body.relay.bestScore, 95);
    assert.equal(promotedAgain.body.relay.bestArtifact, "95");
    assert.equal(promotedAgain.body.relay.bestSha256, sha256Hex("95"));
    const afterAgain = await getRelay(fx, relayId);
    const secondEvent = afterAgain.events[afterAgain.events.length - 1] as RelayEventDto;
    assert.equal(secondEvent.kind, "relay_leg_promoted");
    assert.equal(secondEvent.data.reason, null);
    assert.equal(secondEvent.data.previousBestScore, 97);
    assertEventSequence(afterAgain.events);

    // Queued and failed legs are not promotable (409).
    const queued = await promote(fx, relayId, { legId: leg4.id });
    assert.equal(queued.status, 409, JSON.stringify(queued.body));
    const failed = await promote(fx, relayId, { legId: leg3.id });
    assert.equal(failed.status, 409, JSON.stringify(failed.body));

    // Leg from another relay in the same workspace is rejected (400).
    const otherRelay = await createRelay(fx, { name: "Other relay" });
    assert.ok(otherRelay.leg);
    const foreignLeg = await promote(fx, relayId, { legId: otherRelay.leg.id });
    assert.equal(foreignLeg.status, 400, JSON.stringify(foreignLeg.body));

    // Unknown leg, missing/empty legId and bad reason are 400.
    for (const body of [
      { legId: "rleg_missing" },
      { legId: "" },
      { legId: "   " },
      {},
      { legId: leg2.id, reason: "x".repeat(501) },
      { legId: leg2.id, reason: 123 },
    ]) {
      const bad = await promote(fx, relayId, body);
      assert.equal(bad.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${bad.status}`);
    }

    // Viewer cannot promote; cookie mutation without CSRF is 403.
    const viewerPromote = await promote(fx, relayId, { legId: leg2.id }, { cookie: fx.viewer });
    assert.equal(viewerPromote.status, 403);
    const noCsrf = await promote(fx, relayId, { legId: leg2.id }, { csrf: false });
    assert.equal(noCsrf.status, 403);

    // Cross-workspace relay id is 404; unknown relay id is 404.
    const cross = await promote(
      fx,
      relayId,
      { legId: leg2.id },
      { cookie: fx.otherOwner, workspaceId: fx.otherWorkspaceId },
    );
    assert.equal(cross.status, 404);
    const missingRelay = await promote(fx, "rly_missing", { legId: leg2.id });
    assert.equal(missingRelay.status, 404);

    // Cancelled relay refuses promotion (409).
    const cancelled = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relayId}/cancel`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(cancelled.status, 200);
    const onCancelled = await promote(fx, relayId, { legId: leg2.id });
    assert.equal(onCancelled.status, 409, JSON.stringify(onCancelled.body));
  });
});

describe("avatar relay P1: approval-gated raise budget", () => {
  it("opens a pending approval without mutating, then applies once on approve", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());

    // Budget 5 with legBudget 10 parks at creation with no leg.
    const created = await createRelay(fx, { budgetCents: 5, legBudgetCents: 10 });
    const relayId = created.relay.id;
    assert.equal(created.relay.status, "parked");
    assert.equal(created.leg, null);
    const before = await getRelay(fx, relayId);
    assert.equal(before.relay.budgetCents, 5);
    assert.equal(before.relay.spentCents, 0);

    const raised = await raiseBudget(fx, relayId, { additionalCents: 25 });
    assert.equal(raised.status, 202, JSON.stringify(raised.body));
    assert.equal(raised.body.status, "pending_approval");
    assert.ok(raised.body.approvalId);
    const approval = raised.body.approval as ApprovalDto;
    assert.equal(approval.id, raised.body.approvalId);
    assert.equal(approval.workspaceId, fx.workspaceId);
    assert.equal(approval.tool, "avatar.relay");
    assert.equal(approval.action, "raise_budget");
    assert.equal(approval.target, relayId);
    assert.deepEqual(approval.input, { relayId, additionalCents: 25 });
    assert.equal(approval.ruleId, "avatar.relay.raise_budget");
    assert.equal(approval.status, "pending");

    // Pending approval never mutates the relay.
    const pending = await getRelay(fx, relayId);
    assert.equal(pending.relay.status, "parked");
    assert.equal(pending.relay.budgetCents, 5);
    assert.deepEqual(pending.events.map((e) => e.kind), before.events.map((e) => e.kind));
    assert.equal(pending.events.some((e) => e.kind === "budget_raised"), false);

    const decided = await decide(fx, approval.id, "approve");
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.approval.id, approval.id);
    assert.equal(decided.body.approval.status, "approved");
    assert.equal(decided.body.applied.applied, true);
    assert.equal(decided.body.applied.tool, "avatar.relay");
    assert.equal(decided.body.applied.action, "raise_budget");
    assert.equal(decided.body.applied.targetRelayId, relayId);
    assert.equal(decided.body.applied.approvalId, approval.id);
    assert.equal(decided.body.applied.budgetCents, 30);

    const after = await getRelay(fx, relayId);
    assert.equal(after.relay.budgetCents, 30);
    assert.equal(after.relay.status, "active", "approved raise reactivates the parked loop");
    assert.equal(after.relay.spentCents, 0);
    assert.equal(after.relay.legsUsed, 0);
    assertEventSequence(after.events);
    const raisedEvent = after.events[after.events.length - 1] as RelayEventDto;
    assert.equal(raisedEvent.kind, "budget_raised");
    assert.deepEqual(raisedEvent.data, {
      approvalId: approval.id,
      additionalCents: 25,
      budgetCents: 30,
    });
    // P1 slice limitation: the applier does not auto-enqueue a leg, so no run is claimable.
    const claim = await api<{ run: ClaimedRun | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
      { body: { owner: "relay-p1-runner", leaseMs: 60_000 }, token: fx.runnerToken },
    );
    assert.equal(claim.status, 200);
    assert.equal(claim.body.run, null);

    // Second decision is rejected with 409 and never double-applies.
    const eventCount = after.events.length;
    const second = await decide(fx, approval.id, "approve");
    assert.equal(second.status, 409, JSON.stringify(second.body));
    const afterSecond = await getRelay(fx, relayId);
    assert.equal(afterSecond.relay.budgetCents, 30);
    assert.equal(afterSecond.events.length, eventCount);
    assert.equal(afterSecond.events.filter((e) => e.kind === "budget_raised").length, 1);

    // Replaying the applier directly against the stored approval fails closed.
    const stored = fx.server.repo.approvalById(approval.id);
    assert.ok(stored);
    const replay = applyApprovedRelayAction(fx.server.repo, stored, new Date().toISOString());
    assert.equal(replay.applied, false);
    assert.equal(replay.error, "already_applied");
    const afterReplay = await getRelay(fx, relayId);
    assert.equal(afterReplay.relay.budgetCents, 30);
    assert.equal(afterReplay.events.length, eventCount);

    // The loop is no longer parked: another raise-budget is a 409.
    const again = await raiseBudget(fx, relayId, { additionalCents: 10 });
    assert.equal(again.status, 409, JSON.stringify(again.body));
  });

  it("refused raise-budget approval never applies", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());

    const created = await createRelay(fx, { budgetCents: 5, legBudgetCents: 10 });
    const relayId = created.relay.id;
    const before = await getRelay(fx, relayId);

    const raised = await raiseBudget(fx, relayId, { additionalCents: 25 });
    assert.equal(raised.status, 202, JSON.stringify(raised.body));
    const approvalId = raised.body.approvalId as string;

    const refused = await decide(fx, approvalId, "refuse");
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
    assert.equal(refused.body.approval.status, "refused");
    assert.deepEqual(refused.body.applied, { applied: false, error: "not_approved" });

    const after = await getRelay(fx, relayId);
    assert.equal(after.relay.status, "parked");
    assert.equal(after.relay.budgetCents, 5);
    assert.equal(after.events.length, before.events.length);
    assert.equal(after.events.some((e) => e.kind === "budget_raised"), false);
  });

  it("validates raise-budget input, role, CSRF, state and cross-workspace scope", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());

    const parked = await createRelay(fx, { budgetCents: 5, legBudgetCents: 10 });
    const parkedId = parked.relay.id;

    for (const body of [
      { additionalCents: 0 },
      { additionalCents: -5 },
      { additionalCents: 1.5 },
      { additionalCents: "25" },
      { additionalCents: null },
      {},
      { additionalCents: RELAY_BUDGET_MAX_CENTS },
    ]) {
      const bad = await raiseBudget(fx, parkedId, body);
      assert.equal(bad.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${bad.status}`);
    }

    // Viewer cannot request a raise; cookie mutation without CSRF is 403.
    const viewerRaise = await raiseBudget(fx, parkedId, { additionalCents: 25 }, { cookie: fx.viewer });
    assert.equal(viewerRaise.status, 403);
    const noCsrf = await raiseBudget(fx, parkedId, { additionalCents: 25 }, { csrf: false });
    assert.equal(noCsrf.status, 403);

    // Active (non-parked) relay is rejected with 409 and opens no approval.
    const active = await createRelay(fx, { budgetCents: 100 });
    const approvalsBefore = fx.server.repo.listApprovals(fx.workspaceId).length;
    const notParked = await raiseBudget(fx, active.relay.id, { additionalCents: 25 });
    assert.equal(notParked.status, 409, JSON.stringify(notParked.body));
    assert.equal(fx.server.repo.listApprovals(fx.workspaceId).length, approvalsBefore);

    // Cross-workspace relay id and unknown relay id are 404.
    const cross = await raiseBudget(
      fx,
      parkedId,
      { additionalCents: 25 },
      { cookie: fx.otherOwner, workspaceId: fx.otherWorkspaceId },
    );
    assert.equal(cross.status, 404);
    const missing = await raiseBudget(fx, "rly_missing", { additionalCents: 25 });
    assert.equal(missing.status, 404);
  });

  it("applyApprovedRelayAction fails closed on malformed, mismatched or wrong-state approvals", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());

    const parked = await createRelay(fx, { budgetCents: 5, legBudgetCents: 10 });
    const parkedId = parked.relay.id;
    const active = await createRelay(fx, { budgetCents: 100 });
    const activeId = active.relay.id;
    const before = await getRelay(fx, parkedId);
    const nowIso = new Date().toISOString();

    const baseRow = (overrides: Partial<ApprovalRow>): ApprovalRow => ({
      id: "apr_relay_edge",
      workspaceId: fx.workspaceId,
      tool: RELAY_APPROVAL_TOOL,
      action: "raise_budget",
      target: parkedId,
      inputJson: JSON.stringify({ relayId: parkedId, additionalCents: 25 }),
      hostDigest: "0".repeat(64),
      ruleId: "avatar.relay.raise_budget",
      ttlSeconds: 45,
      requestedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:00:45.000Z",
      status: "approved",
      decidedAt: "2026-01-01T00:00:10.000Z",
      decidedBy: fx.owner.user.id,
      decisionNote: null,
      decisionSignature: "ed25519:test",
      decisionTicketJson: null,
      requestedBy: fx.owner.user.id,
      assigneeUserId: null,
      assigneeRole: null,
      notify: "none",
      notifyStatus: null,
      notifyReason: null,
      ...overrides,
    });
    const run = (overrides: Partial<ApprovalRow>) =>
      applyApprovedRelayAction(fx.server.repo, baseRow(overrides), nowIso);

    assert.deepEqual(run({ status: "refused" }), { applied: false, error: "not_approved" });
    assert.deepEqual(run({ status: "pending" }), { applied: false, error: "not_approved" });
    assert.deepEqual(run({ tool: "shell" }), { applied: false, error: "not_relay_action" });
    assert.deepEqual(run({ action: "reload" }), {
      applied: false,
      tool: "avatar.relay",
      action: "reload",
      error: "unknown_action",
    });
    assert.deepEqual(run({ inputJson: "not-json" }), {
      applied: false,
      tool: "avatar.relay",
      action: "raise_budget",
      error: "invalid_input",
    });
    for (const input of [
      {},
      { relayId: parkedId },
      { relayId: parkedId, additionalCents: 0 },
      { relayId: parkedId, additionalCents: -1 },
      { relayId: parkedId, additionalCents: 1.5 },
      { relayId: parkedId, additionalCents: "25" },
      { relayId: "", additionalCents: 25 },
    ]) {
      assert.deepEqual(run({ inputJson: JSON.stringify(input) }), {
        applied: false,
        tool: "avatar.relay",
        action: "raise_budget",
        error: "invalid_input",
      });
    }
    assert.deepEqual(
      run({ target: "rly_other", inputJson: JSON.stringify({ relayId: parkedId, additionalCents: 25 }) }),
      {
        applied: false,
        tool: "avatar.relay",
        action: "raise_budget",
        targetRelayId: parkedId,
        error: "action_mismatch",
      },
    );
    assert.deepEqual(
      run({
        target: "rly_missing",
        inputJson: JSON.stringify({ relayId: "rly_missing", additionalCents: 25 }),
      }),
      {
        applied: false,
        tool: "avatar.relay",
        action: "raise_budget",
        targetRelayId: "rly_missing",
        error: "target_not_found",
      },
    );
    assert.deepEqual(
      run({
        target: activeId,
        inputJson: JSON.stringify({ relayId: activeId, additionalCents: 25 }),
      }),
      {
        applied: false,
        tool: "avatar.relay",
        action: "raise_budget",
        targetRelayId: activeId,
        error: "not_parked",
      },
    );
    assert.deepEqual(
      run({ inputJson: JSON.stringify({ relayId: parkedId, additionalCents: RELAY_BUDGET_MAX_CENTS }) }),
      {
        applied: false,
        tool: "avatar.relay",
        action: "raise_budget",
        targetRelayId: parkedId,
        error: "budget_cap_exceeded",
      },
    );

    // None of the failing calls mutated the parked relay or appended events.
    const after = await getRelay(fx, parkedId);
    assert.equal(after.relay.status, "parked");
    assert.equal(after.relay.budgetCents, 5);
    assert.equal(after.events.length, before.events.length);
  });
});
