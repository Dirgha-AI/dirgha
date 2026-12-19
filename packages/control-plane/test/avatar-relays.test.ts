/**
 * Avatar relay HTTP API (P0 single-slot relay) over the real control plane:
 * creation with host-side seed evaluation, hidden backing automation, leg
 * arbitration and auto-advance, target hit, max-legs completion, budget park,
 * evaluator errors, lease validation, cancel, RBAC/CSRF, cross-workspace 404s
 * and validation edges. Every URL is a literal full route path so
 * route-coverage.test.ts stays honest.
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

const EVAL_NUMBER = resolve(import.meta.dirname, "../../..", "bench/relay-swarm/eval-number.mjs");

interface RelayDto {
  id: string;
  workspaceId: string;
  avatarId: string | null;
  name: string;
  goalPrompt: string;
  direction: "minimize" | "maximize";
  evaluatorCmd: string;
  evaluatorArgs: string[];
  artifactPath: string;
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
}

interface LegDto {
  id: string;
  relayId: string;
  legNumber: number;
  slotIndex: number;
  runId: string | null;
  status: string;
  baseScore: number | null;
  baseArtifact: string | null;
  baseSha256: string | null;
  targetScore: number | null;
  resultScore: number | null;
  resultArtifact: string | null;
  resultSha256: string | null;
  verdict: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

interface RelayEventDto {
  id: string;
  seq: number;
  kind: string;
  data: Record<string, unknown>;
}

interface RelayLegContext {
  runId: string;
  relayId: string;
  legId: string;
  legNumber: number;
  slotIndex: number;
  goalPrompt: string;
  direction: string;
  targetScore: number | null;
  baseScore: number | null;
  baseArtifact: { filename: string; content: string; sha256: string } | null;
  avatarId: string | null;
  artifactPath: string;
  instructions: string | null;
  model: string | null;
}

interface ArtifactOutcome {
  artifact: { sha256: string; bytes: number };
  score: number | null;
  ok: boolean;
  verdict: string;
  accepted: boolean;
  bestScore: number | null;
  relayStatus: string;
  nextLegId: string | null;
}

interface ClaimedRun {
  id: string;
  relayLegId: string | null;
  status: string;
  attempt: number;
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
  const owner = await registerUser(server, "owner-relays@example.com");
  const workspace = await createWorkspace(server, owner, "Relay WS");
  const viewer = await registerUser(server, "viewer-relays@example.com");
  await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
  const viewerToken = (await mintTokenOrFail(server, owner, workspace.id, "viewer-token", "viewer")).token;
  const runnerToken = (await mintTokenOrFail(server, owner, workspace.id, "runner-token", "approver")).token;
  const otherOwner = await registerUser(server, "other-relays@example.com");
  const otherWorkspace = await createWorkspace(server, otherOwner, "Other Relay WS");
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

async function createAvatar(fx: Fixture, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await api<{ avatar: { id: string } }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/avatars`,
    {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: {
        name: "Relay Engineer",
        role: "Optimizer",
        instructions: "Improve the artifact in the clean workspace.",
        model: "test/relay-model",
        ...overrides,
      },
    },
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.avatar.id;
}

function relayBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Numeric hill climb",
    goalPrompt: "Improve the numeric artifact to minimize its score.",
    evaluatorCmd: process.execPath,
    evaluatorArgs: [EVAL_NUMBER, "artifact.txt"],
    artifactPath: "artifact.txt",
    seedArtifact: "100",
    targetScore: 88,
    budgetCents: 30,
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
    { body: { owner: "relay-test-runner", leaseMs: 60_000 }, token: fx.runnerToken },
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
): Promise<{ status: number; body: ArtifactOutcome & { error?: { code: string; message: string } } }> {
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

interface RelayDetail {
  relay: RelayDto;
  legs: LegDto[];
  events: RelayEventDto[];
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

function assertEventSequence(events: RelayEventDto[]): void {
  assert.deepEqual(
    events.map((event) => event.seq),
    events.map((_, index) => index + 1),
    "events are numbered contiguously from 1",
  );
}

describe("avatar relays HTTP API", () => {
  it("creates a relay from a host-evaluated seed and auto-advances through promotion, rejection and budget park", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const wid = fx.workspaceId;
    const avatarId = await createAvatar(fx);

    const created = await createRelay(fx, { avatarId });
    const relay = created.relay;
    const leg1 = created.leg;
    assert.ok(leg1, "leg 1 enqueued");
    assert.equal(relay.status, "active");
    assert.equal(relay.bestScore, 100, "seed artifact scored host-side");
    assert.equal(relay.bestArtifact, "100");
    assert.equal(relay.bestSha256, sha256Hex("100"));
    assert.equal(relay.legsUsed, 1);
    assert.equal(relay.spentCents, 10);
    assert.equal(relay.maxLegs, 5);
    assert.equal(relay.avatarId, avatarId);
    assert.equal(relay.direction, "minimize");
    assert.equal(relay.artifactPath, "artifact.txt");
    assert.equal(leg1.legNumber, 1);
    assert.equal(leg1.baseScore, 100);
    assert.equal(leg1.baseArtifact, "100");
    assert.equal(leg1.targetScore, 88);
    assert.equal(leg1.status, "queued");
    assert.equal(leg1.slotIndex, 0);
    assert.ok(leg1.runId);

    // List route
    const list = await api<{ relays: RelayDto[]; count: number }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${wid}/avatar-relays`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(list.status, 200);
    assert.equal(list.body.count, 1);
    assert.equal(list.body.relays[0]?.id, relay.id);

    // Hidden backing automation: not listed, but present in the database.
    const automations = await api<{ automations: Array<{ id: string; name: string }> }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${wid}/automations`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(automations.status, 200);
    assert.equal(automations.body.automations.some((a) => a.name === `relay:${relay.id}`), false);
    const hidden = fx.server.repo.db
      .prepare("SELECT kind, name, avatar_id FROM automations WHERE workspace_id = ? AND kind = 'relay'")
      .all(wid) as Array<{ kind: string; name: string; avatar_id: string | null }>;
    assert.equal(hidden.length, 1);
    assert.equal(hidden[0]?.name, `relay:${relay.id}`);
    assert.equal(hidden[0]?.avatar_id, avatarId);

    const detail1 = await getRelay(fx, relay.id);
    assert.deepEqual(detail1.events.map((e) => e.kind), ["relay_created", "relay_leg_enqueued"]);
    assertEventSequence(detail1.events);
    assert.equal(detail1.events[0]?.data.seedScore, 100);

    // Claim leg 1 through the shared durable lease engine.
    const claimed1 = await claimRelayRun(fx);
    assert.equal(claimed1.run.id, leg1.runId);
    assert.equal(claimed1.run.relayLegId, leg1.id);

    // Runner leg brief: base artifact + goal + target + avatar snapshot only.
    const legView = await api<{ leg: RelayLegContext | null }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${wid}/automation-runs/${leg1.runId}/relay-leg`,
      { token: fx.runnerToken },
    );
    assert.equal(legView.status, 200);
    const brief = legView.body.leg;
    assert.ok(brief);
    assert.equal(brief.runId, leg1.runId);
    assert.equal(brief.relayId, relay.id);
    assert.equal(brief.legId, leg1.id);
    assert.equal(brief.legNumber, 1);
    assert.equal(brief.slotIndex, 0);
    assert.equal(brief.goalPrompt, "Improve the numeric artifact to minimize its score.");
    assert.equal(brief.direction, "minimize");
    assert.equal(brief.targetScore, 88);
    assert.equal(brief.baseScore, 100);
    assert.deepEqual(brief.baseArtifact, {
      filename: "artifact.txt",
      content: "100",
      sha256: sha256Hex("100"),
    });
    assert.equal(brief.avatarId, avatarId);
    assert.equal(brief.artifactPath, "artifact.txt");
    assert.equal(brief.instructions, "Improve the artifact in the clean workspace.");
    assert.equal(brief.model, "test/relay-model");
    assert.equal("evaluatorCmd" in brief, false, "evaluator command must never reach the leg");
    assert.equal("evaluatorArgs" in brief, false, "evaluator args must never reach the leg");
    assert.equal(JSON.stringify(legView.body).includes(EVAL_NUMBER), false);

    // Lease validation: wrong token is 409 and does not score the leg.
    const stale = await submitArtifact(fx, claimed1.run.id, "stale-lease-token", "95");
    assert.equal(stale.status, 409);

    // Leg 1: 95 beats 100 (minimize) -> promoted, next leg based on 95.
    const res1 = await submitArtifact(fx, claimed1.run.id, claimed1.leaseToken, "95");
    assert.equal(res1.status, 200, JSON.stringify(res1.body));
    assert.equal(res1.body.ok, true);
    assert.equal(res1.body.accepted, true);
    assert.equal(res1.body.verdict, "promoted");
    assert.equal(res1.body.score, 95);
    assert.equal(res1.body.bestScore, 95);
    assert.equal(res1.body.relayStatus, "active");
    assert.equal(res1.body.artifact.sha256, sha256Hex("95"));
    assert.equal(res1.body.artifact.bytes, 2);
    assert.ok(res1.body.nextLegId);
    await completeRun(fx, claimed1.run.id, claimed1.leaseToken);

    // Replaying the scored run is rejected.
    const replay = await submitArtifact(fx, claimed1.run.id, claimed1.leaseToken, "94");
    assert.equal(replay.status, 409);

    const detail2 = await getRelay(fx, relay.id);
    assert.equal(detail2.relay.bestScore, 95);
    assert.equal(detail2.relay.bestArtifact, "95");
    assert.equal(detail2.relay.bestSha256, sha256Hex("95"));
    assert.equal(detail2.legs.length, 2);
    assert.equal(detail2.legs[0]?.status, "promoted");
    assert.equal(detail2.legs[0]?.verdict, "promoted");
    assert.equal(detail2.legs[0]?.resultScore, 95);
    assert.equal(detail2.legs[0]?.resultArtifact, "95");
    assert.equal(detail2.legs[0]?.resultSha256, sha256Hex("95"));
    const nextLeg1 = detail2.legs[1];
    assert.ok(nextLeg1);
    assert.equal(nextLeg1.id, res1.body.nextLegId);
    assert.equal(nextLeg1.legNumber, 2);
    assert.equal(nextLeg1.baseScore, 95);
    assert.equal(nextLeg1.baseArtifact, "95");
    assert.equal(nextLeg1.baseSha256, sha256Hex("95"));
    assert.equal(nextLeg1.targetScore, 88);
    assert.equal(nextLeg1.status, "queued");
    assert.equal(detail2.relay.legsUsed, 2);
    assert.equal(detail2.relay.spentCents, 20);
    assertEventSequence(detail2.events);
    assert.deepEqual(
      detail2.events.map((e) => e.kind),
      [
        "relay_created",
        "relay_leg_enqueued",
        "relay_leg_scored",
        "relay_best_promoted",
        "relay_leg_enqueued",
      ],
    );
    const promotedEvent = detail2.events.find((e) => e.kind === "relay_best_promoted");
    assert.equal(promotedEvent?.data.previousScore, 100);
    assert.equal(promotedEvent?.data.score, 95);
    assert.equal(promotedEvent?.data.artifactSha256, sha256Hex("95"));
    const eventsJson = JSON.stringify(detail2.events);
    assert.equal(eventsJson.includes(claimed1.leaseToken), false, "events never contain the lease token");
    assert.equal(eventsJson.includes(EVAL_NUMBER), false, "events never contain the evaluator command");
    assert.equal(eventsJson.includes('"baseArtifact"'), false, "events never contain artifact bodies");

    // Leg 2: 97 is worse than best 95 -> rejected, next leg still based on 95.
    const claimed2 = await claimRelayRun(fx);
    assert.equal(claimed2.run.id, nextLeg1.runId);
    const brief2 = await api<{ leg: RelayLegContext | null }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${wid}/automation-runs/${claimed2.run.id}/relay-leg`,
      { token: fx.runnerToken },
    );
    assert.equal(brief2.body.leg?.baseArtifact?.content, "95");
    assert.equal(brief2.body.leg?.legNumber, 2);
    const res2 = await submitArtifact(fx, claimed2.run.id, claimed2.leaseToken, "97");
    assert.equal(res2.status, 200, JSON.stringify(res2.body));
    assert.equal(res2.body.accepted, false);
    assert.equal(res2.body.verdict, "not_improved");
    assert.equal(res2.body.score, 97);
    assert.equal(res2.body.bestScore, 95);
    assert.equal(res2.body.relayStatus, "active");
    assert.ok(res2.body.nextLegId);
    await completeRun(fx, claimed2.run.id, claimed2.leaseToken);

    const detail3 = await getRelay(fx, relay.id);
    assert.equal(detail3.legs[1]?.status, "rejected");
    assert.equal(detail3.legs[1]?.verdict, "not_improved");
    assert.equal(detail3.relay.bestScore, 95, "rejected leg never changes best");
    assert.equal(detail3.legs[2]?.baseArtifact, "95");
    assert.equal(detail3.legs[2]?.targetScore, 88);
    assert.equal(detail3.relay.spentCents, 30);
    const rejectedEvent = detail3.events.find((e) => e.kind === "relay_leg_rejected");
    assert.equal(rejectedEvent?.data.verdict, "not_improved");
    assert.equal(JSON.stringify(detail3.events).includes(claimed2.leaseToken), false);

    // Leg 3: non-numeric candidate -> evaluator_error, budget then parks the relay.
    const claimed3 = await claimRelayRun(fx);
    assert.equal(claimed3.run.id, detail3.legs[2]?.runId);
    const res3 = await submitArtifact(fx, claimed3.run.id, claimed3.leaseToken, "not-a-number");
    assert.equal(res3.status, 200, JSON.stringify(res3.body));
    assert.equal(res3.body.ok, false);
    assert.equal(res3.body.accepted, false);
    assert.equal(res3.body.verdict, "evaluator_error");
    assert.equal(res3.body.score, null);
    assert.equal(res3.body.bestScore, 95);
    assert.equal(res3.body.relayStatus, "parked");
    assert.equal(res3.body.nextLegId, null);
    assert.equal(res3.body.artifact.sha256, sha256Hex("not-a-number"));
    await completeRun(fx, claimed3.run.id, claimed3.leaseToken);

    const detail4 = await getRelay(fx, relay.id);
    assert.equal(detail4.relay.status, "parked");
    assert.equal(detail4.relay.legsUsed, 3);
    assert.equal(detail4.relay.spentCents, 30);
    assert.equal(detail4.legs.length, 3);
    assert.equal(detail4.legs[2]?.status, "failed");
    assert.equal(detail4.legs[2]?.verdict, "evaluator_error");
    assert.equal(detail4.legs[2]?.resultScore, null);
    assert.ok((detail4.legs[2]?.error ?? "").length > 0);
    const kinds = detail4.events.map((e) => e.kind);
    assert.ok(kinds.includes("relay_leg_failed"));
    assert.ok(kinds.includes("relay_budget_parked"));
    const parkedEvent = detail4.events.find((e) => e.kind === "relay_budget_parked");
    assert.equal(parkedEvent?.data.spentCents, 30);
    assert.equal(parkedEvent?.data.budgetCents, 30);
    assertEventSequence(detail4.events);
    assert.equal(JSON.stringify(detail4.events).includes(claimed3.leaseToken), false);

    // No run is queued once parked.
    const afterPark = await api<{ run: ClaimedRun | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/claim`,
      { body: { owner: "relay-test-runner", leaseMs: 60_000 }, token: fx.runnerToken },
    );
    assert.equal(afterPark.status, 200);
    assert.equal(afterPark.body.run, null);
  });

  it("stops on target hit and is direction-aware", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const wid = fx.workspaceId;

    // Minimize: 95 promotes, then 85 crosses target 88 -> target_hit, no leg 3.
    const min = await createRelay(fx, { budgetCents: 100 });
    const run1 = await claimRelayRun(fx);
    const r1 = await submitArtifact(fx, run1.run.id, run1.leaseToken, "95");
    assert.equal(r1.status, 200);
    assert.equal(r1.body.relayStatus, "active");
    await completeRun(fx, run1.run.id, run1.leaseToken);
    const run2 = await claimRelayRun(fx);
    const r2 = await submitArtifact(fx, run2.run.id, run2.leaseToken, "85");
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r2.body.accepted, true);
    assert.equal(r2.body.verdict, "promoted");
    assert.equal(r2.body.bestScore, 85);
    assert.equal(r2.body.relayStatus, "target_hit");
    assert.equal(r2.body.nextLegId, null);
    await completeRun(fx, run2.run.id, run2.leaseToken);
    const minDetail = await getRelay(fx, min.relay.id);
    assert.equal(minDetail.relay.status, "target_hit");
    assert.equal(minDetail.relay.bestScore, 85);
    assert.equal(minDetail.relay.bestArtifact, "85");
    assert.equal(minDetail.relay.legsUsed, 2);
    assert.equal(minDetail.legs.length, 2);
    const completed = minDetail.events.find((e) => e.kind === "relay_loop_completed");
    assert.equal(completed?.data.reason, "target_hit");
    assert.equal(completed?.data.bestScore, 85);
    assertEventSequence(minDetail.events);
    const noThird = await api<{ run: ClaimedRun | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/claim`,
      { body: { owner: "relay-test-runner", leaseMs: 60_000 }, token: fx.runnerToken },
    );
    assert.equal(noThird.body.run, null);

    // Maximize: higher is better; 5 rejected, 15 promoted, 25 crosses target 20.
    const max = await createRelay(fx, {
      name: "Maximize hill climb",
      direction: "maximize",
      seedArtifact: "10",
      targetScore: 20,
      budgetCents: 100,
      maxLegs: 5,
    });
    assert.equal(max.relay.bestScore, 10);
    assert.equal(max.relay.direction, "maximize");
    assert.equal(max.leg?.targetScore, 20);
    const m1 = await claimRelayRun(fx);
    const mr1 = await submitArtifact(fx, m1.run.id, m1.leaseToken, "5");
    assert.equal(mr1.status, 200);
    assert.equal(mr1.body.verdict, "not_improved");
    assert.equal(mr1.body.bestScore, 10);
    await completeRun(fx, m1.run.id, m1.leaseToken);
    const m2 = await claimRelayRun(fx);
    const mr2 = await submitArtifact(fx, m2.run.id, m2.leaseToken, "15");
    assert.equal(mr2.body.accepted, true);
    assert.equal(mr2.body.verdict, "promoted");
    assert.equal(mr2.body.bestScore, 15);
    assert.equal(mr2.body.relayStatus, "active");
    await completeRun(fx, m2.run.id, m2.leaseToken);
    const m3 = await claimRelayRun(fx);
    const mr3 = await submitArtifact(fx, m3.run.id, m3.leaseToken, "25");
    assert.equal(mr3.body.accepted, true);
    assert.equal(mr3.body.bestScore, 25);
    assert.equal(mr3.body.relayStatus, "target_hit");
    assert.equal(mr3.body.nextLegId, null);
    await completeRun(fx, m3.run.id, m3.leaseToken);
    const maxDetail = await getRelay(fx, max.relay.id);
    assert.equal(maxDetail.relay.status, "target_hit");
    assert.equal(maxDetail.relay.bestScore, 25);
    assert.equal(maxDetail.relay.legsUsed, 3);
    assert.deepEqual(
      maxDetail.legs.map((leg) => leg.verdict),
      ["not_improved", "promoted", "promoted"],
    );
  });

  it("completes at maxLegs when no target is set", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const created = await createRelay(fx, { targetScore: null, maxLegs: 2, budgetCents: 0 });
    assert.equal(created.relay.targetScore, null);
    assert.equal(created.leg?.targetScore, null);

    const run1 = await claimRelayRun(fx);
    const r1 = await submitArtifact(fx, run1.run.id, run1.leaseToken, "95");
    assert.equal(r1.body.accepted, true);
    assert.equal(r1.body.relayStatus, "active");
    assert.ok(r1.body.nextLegId);
    await completeRun(fx, run1.run.id, run1.leaseToken);

    const run2 = await claimRelayRun(fx);
    const r2 = await submitArtifact(fx, run2.run.id, run2.leaseToken, "97");
    assert.equal(r2.body.accepted, false);
    assert.equal(r2.body.verdict, "not_improved");
    assert.equal(r2.body.relayStatus, "completed");
    assert.equal(r2.body.nextLegId, null);
    await completeRun(fx, run2.run.id, run2.leaseToken);

    const detail = await getRelay(fx, created.relay.id);
    assert.equal(detail.relay.status, "completed");
    assert.equal(detail.relay.legsUsed, 2);
    assert.equal(detail.relay.bestScore, 95);
    assert.equal(detail.relay.bestArtifact, "95");
    assert.equal(detail.legs.length, 2);
    const done = detail.events.find((e) => e.kind === "relay_loop_completed");
    assert.equal(done?.data.reason, "max_legs");
    assert.equal(done?.data.legs, 2);
  });

  it("parks immediately at creation when the first leg exceeds budget", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const created = await createRelay(fx, { budgetCents: 5, legBudgetCents: 10 });
    assert.equal(created.relay.status, "parked");
    assert.equal(created.relay.legsUsed, 0);
    assert.equal(created.relay.spentCents, 0);
    assert.equal(created.leg, null);
    const detail = await getRelay(fx, created.relay.id);
    assert.deepEqual(detail.events.map((e) => e.kind), ["relay_created", "relay_budget_parked"]);
    const claim = await api<{ run: ClaimedRun | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
      { body: { owner: "relay-test-runner", leaseMs: 60_000 }, token: fx.runnerToken },
    );
    assert.equal(claim.body.run, null);
  });

  it("enforces RBAC, CSRF, cancel semantics and cross-workspace 404s", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const wid = fx.workspaceId;
    const created = await createRelay(fx, { budgetCents: 100 });
    const relayId = created.relay.id;
    const leg1 = created.leg;
    assert.ok(leg1);
    assert.ok(leg1.runId);

    // Viewer reads relay list/detail and the leg brief.
    const viewerList = await api<{ relays: RelayDto[]; count: number }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${wid}/avatar-relays`,
      { token: fx.viewerToken },
    );
    assert.equal(viewerList.status, 200);
    assert.equal(viewerList.body.count, 1);
    const viewerDetail = await api<RelayDetail>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}`,
      { token: fx.viewerToken },
    );
    assert.equal(viewerDetail.status, 200);
    assert.equal(viewerDetail.body.relay.id, relayId);
    const viewerLeg = await api<{ leg: RelayLegContext | null }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${wid}/automation-runs/${leg1.runId}/relay-leg`,
      { token: fx.viewerToken },
    );
    assert.equal(viewerLeg.status, 200);
    assert.equal(viewerLeg.body.leg?.legId, leg1.id);

    // Viewer cannot create, cancel or submit artifacts.
    const viewerCreate = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays`,
      { body: relayBody(), cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken },
    );
    assert.equal(viewerCreate.status, 403);
    const viewerCancel = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/cancel`,
      { cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken },
    );
    assert.equal(viewerCancel.status, 403);
    const viewerSubmit = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/${leg1.runId}/relay-artifact`,
      { body: { leaseToken: "x", content: "1" }, cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken },
    );
    assert.equal(viewerSubmit.status, 403);

    // Cookie writes require the CSRF header.
    const noCsrf = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays`,
      { body: relayBody(), cookie: fx.owner.cookie },
    );
    assert.equal(noCsrf.status, 403);

    // Cancel: cancels the queued leg, skips its queued run, records the event.
    const cancelled = await api<{ relay: RelayDto; cancelledLegIds: string[] }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/cancel`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.relay.status, "cancelled");
    assert.deepEqual(cancelled.body.cancelledLegIds, [leg1.id]);
    const runRow = fx.server.repo.db
      .prepare("SELECT status FROM automation_runs WHERE id = ?")
      .get(leg1.runId) as { status: string };
    assert.equal(runRow.status, "skipped");
    const afterCancel = await getRelay(fx, relayId);
    assert.equal(afterCancel.relay.status, "cancelled");
    assert.equal(afterCancel.legs[0]?.status, "cancelled");
    assert.equal(afterCancel.legs[0]?.finishedAt !== null, true);
    assert.equal(afterCancel.events.some((e) => e.kind === "relay_cancelled"), true);
    const eventCount = afterCancel.events.length;

    // Cancel is idempotent and adds no duplicate event.
    const cancelAgain = await api<{ relay: RelayDto; cancelledLegIds: string[] }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/cancel`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(cancelAgain.status, 200);
    assert.equal(cancelAgain.body.relay.status, "cancelled");
    assert.deepEqual(cancelAgain.body.cancelledLegIds, []);
    assert.equal((await getRelay(fx, relayId)).events.length, eventCount);

    const noRun = await api<{ run: ClaimedRun | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/claim`,
      { body: { owner: "relay-test-runner", leaseMs: 60_000 }, token: fx.runnerToken },
    );
    assert.equal(noRun.body.run, null);

    // Cross-workspace: other workspace path with this workspace's ids -> 404.
    const otherId = fx.otherWorkspaceId;
    const crossGet = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${otherId}/avatar-relays/${relayId}`,
      { cookie: fx.otherOwner.cookie },
    );
    assert.equal(crossGet.status, 404);
    const crossCancel = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${otherId}/avatar-relays/${relayId}/cancel`,
      { cookie: fx.otherOwner.cookie, csrf: fx.otherOwner.csrfToken },
    );
    assert.equal(crossCancel.status, 404);
    const crossLeg = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${otherId}/automation-runs/${leg1.runId}/relay-leg`,
      { cookie: fx.otherOwner.cookie },
    );
    assert.equal(crossLeg.status, 404);
    const crossArtifact = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${otherId}/automation-runs/${leg1.runId}/relay-artifact`,
      { body: { leaseToken: "x", content: "1" }, cookie: fx.otherOwner.cookie, csrf: fx.otherOwner.csrfToken },
    );
    assert.equal(crossArtifact.status, 404);
    const crossList = await api<{ relays: RelayDto[]; count: number }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${otherId}/avatar-relays`,
      { cookie: fx.otherOwner.cookie },
    );
    assert.equal(crossList.status, 200);
    assert.equal(crossList.body.count, 0);
  });

  it("validates creation inputs, seed evaluation failures and non-relay runs", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const wid = fx.workspaceId;

    const badSeed = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays`,
      { body: relayBody({ seedArtifact: "not-a-number" }), cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(badSeed.status, 400, JSON.stringify(badSeed.body));
    assert.match(JSON.stringify(badSeed.body), /failed host evaluation/i);

    for (const body of [
      relayBody({ artifactPath: "../escape.txt" }),
      relayBody({ artifactPath: "/abs/path.txt" }),
      relayBody({ goalPrompt: "" }),
      relayBody({ maxLegs: 0 }),
      relayBody({ direction: "sideways" }),
      relayBody({ avatarId: "avt_missing" }),
      relayBody({ evaluatorCmd: "" }),
      relayBody({ evaluatorArgs: "not-an-array" }),
      relayBody({ targetScore: "88" }),
    ]) {
      const res = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${wid}/avatar-relays`,
        { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)} got ${res.status}`);
    }

    // Unknown relay id -> 404.
    const missing = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${wid}/avatar-relays/rly_missing`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(missing.status, 404);

    // Non-relay run: relay-leg returns { leg: null }, artifact submit is 400.
    const automation = await api<{ automation: { id: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automations`,
      {
        body: { name: "Plain routine", prompt: "do the plain work", triggerType: "webhook" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(automation.status, 201);
    const plainRun = await api<{ run: ClaimedRun }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automations/${automation.body.automation.id}/run`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(plainRun.status, 202);
    assert.equal((plainRun.body.run as unknown as { relayLegId: string | null }).relayLegId, null);
    const plainLeg = await api<{ leg: RelayLegContext | null }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${wid}/automation-runs/${plainRun.body.run.id}/relay-leg`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(plainLeg.status, 200);
    assert.deepEqual(plainLeg.body, { leg: null });
    const plainClaim = await api<{ run: ClaimedRun; leaseToken: string }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/claim`,
      { body: { owner: "relay-test-runner", leaseMs: 60_000 }, token: fx.runnerToken },
    );
    assert.equal(plainClaim.body.run.id, plainRun.body.run.id);
    const plainArtifact = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/${plainRun.body.run.id}/relay-artifact`,
      { body: { leaseToken: plainClaim.body.leaseToken, content: "1" }, token: fx.runnerToken },
    );
    assert.equal(plainArtifact.status, 400);
    const missingRunLeg = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${wid}/automation-runs/arun_missing/relay-leg`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(missingRunLeg.status, 404);
    const missingRunArtifact = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/arun_missing/relay-artifact`,
      { body: { leaseToken: "x", content: "1" }, token: fx.runnerToken },
    );
    assert.equal(missingRunArtifact.status, 404);
  });
});
