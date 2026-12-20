/**
 * AV2 multi-slot swarm relay over the real control plane:
 *
 * 1. A 3-lane swarm gets tiered targets/directions, isolated per-leg
 *    workspaces through the real DurableRunner, deterministic fan-in
 *    selection independent of completion order, and an append-only journal.
 * 2. Budget stop parks the swarm before exceeding the cap; an approved
 *    raise-budget resumes lanes exactly once.
 * 3. Approval-gated start, approval-gated apply, cancellation and fail-closed
 *    validation across workspaces/roles/CSRF.
 *
 * Every URL is a literal full route path so route-coverage.test.ts stays honest.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
import { DurableRunner, HttpRunnerApi } from "../src/runner/worker.ts";
import { MockExecutor } from "../src/runner/executors.ts";
import { applyApprovedRelayAction } from "../src/avatars/relay-apply.ts";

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
  bestLegId: string | null;
  bestSlotIndex: number | null;
  budgetCents: number;
  spentCents: number;
  legBudgetCents: number;
  maxLegs: number;
  legsUsed: number;
  status: string;
  mode: string;
  slotCount: number;
  maxConcurrentLegs: number;
  startedAt: string | null;
  appliedAt: string | null;
}

interface LegDto {
  id: string;
  relayId: string;
  legNumber: number;
  slotIndex: number;
  tier: string | null;
  runId: string | null;
  status: string;
  baseScore: number | null;
  baseArtifact: string | null;
  targetScore: number | null;
  resultScore: number | null;
  resultArtifact: string | null;
  resultSha256: string | null;
  verdict: string | null;
}

interface LaneDto {
  id: string;
  relayId: string;
  slotIndex: number;
  tier: string;
  direction: string;
  targetScore: number | null;
  status: string;
  legsUsed: number;
  bestScore: number | null;
  bestArtifact: string | null;
  bestSha256: string | null;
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
  slots: LaneDto[];
  lanes: LaneDto[];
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
  const owner = await registerUser(server, "owner-relay-swarm@example.com");
  const workspace = await createWorkspace(server, owner, "Relay Swarm WS");
  const viewer = await registerUser(server, "viewer-relay-swarm@example.com");
  await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
  const viewerToken = (await mintTokenOrFail(server, owner, workspace.id, "viewer-token", "viewer")).token;
  const runnerToken = (await mintTokenOrFail(server, owner, workspace.id, "runner-token", "approver")).token;
  const otherOwner = await registerUser(server, "other-relay-swarm@example.com");
  const otherWorkspace = await createWorkspace(server, otherOwner, "Other Relay Swarm WS");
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

function swarmBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Swarm numeric hill climb",
    goalPrompt: "Improve the numeric artifact to minimize its score.",
    evaluatorCmd: process.execPath,
    evaluatorArgs: [EVAL_NUMBER, "artifact.txt"],
    artifactPath: "artifact.txt",
    seedArtifact: "100",
    targetScore: 50,
    budgetCents: 300,
    legBudgetCents: 10,
    maxLegs: 3,
    mode: "swarm",
    slotCount: 3,
    ...overrides,
  };
}

async function createSwarm(
  fx: Fixture,
  overrides: Record<string, unknown> = {},
): Promise<{
  relay: RelayDto;
  leg: LegDto | null;
  slots: LaneDto[];
  approvalId?: string;
  approval?: ApprovalDto;
}> {
  const res = await api<{
    relay: RelayDto;
    leg: LegDto | null;
    slots: LaneDto[];
    approvalId?: string;
    approval?: ApprovalDto;
  }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/avatar-relays`,
    { body: swarmBody(overrides), cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(res.status, 201, `create swarm: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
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

async function claimRun(fx: Fixture, owner = "swarm-runner"): Promise<{ run: ClaimedRun; leaseToken: string }> {
  const res = await api<{ run: ClaimedRun | null; leaseToken?: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
    { body: { owner, leaseMs: 60_000 }, token: fx.runnerToken },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.run, "expected a queued swarm leg run");
  assert.ok(res.body.leaseToken, "expected a lease token");
  return { run: res.body.run as ClaimedRun, leaseToken: res.body.leaseToken as string };
}

async function submitArtifact(
  fx: Fixture,
  runId: string,
  leaseToken: string,
  content: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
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

function decide(
  fx: Fixture,
  approvalId: string,
  decision: "approve" | "refuse",
): Promise<{ status: number; body: any }> {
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

async function createAvatar(fx: Fixture): Promise<string> {
  const res = await api<{ avatar: { id: string } }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/avatars`,
    {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: {
        name: "Swarm Engineer",
        role: "Optimizer",
        instructions: "Improve the artifact in the clean lane workspace.",
        model: "test/swarm-model",
      },
    },
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.avatar.id;
}

async function createComputer(
  fx: Fixture,
  avatarId: string,
  rootPath: string,
): Promise<string> {
  const res = await api<{ computer: { id: string } }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/computers`,
    {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { label: "Swarm worktree", kind: "worktree", rootPath },
    },
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.computer.id;
}

describe("avatar relay AV2: multi-slot swarm", () => {
  it("runs 3 isolated lanes, selects the best artifact deterministically and journals fan-in events", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());

    const created = await createSwarm(fx);
    const relayId = created.relay.id;
    assert.equal(created.relay.mode, "swarm");
    assert.equal(created.relay.slotCount, 3);
    assert.equal(created.relay.maxConcurrentLegs, 3);
    assert.equal(created.relay.status, "active");
    assert.equal(created.relay.legsUsed, 3);
    assert.equal(created.relay.spentCents, 30);
    assert.deepEqual(
      created.slots.map((lane) => lane.slotIndex),
      [0, 1, 2],
    );
    assert.deepEqual(
      created.slots.map((lane) => lane.tier),
      ["tight", "medium", "bold"],
    );
    assert.deepEqual(
      created.slots.map((lane) => lane.targetScore),
      [50, 37.5, 25],
    );
    assert.deepEqual(
      created.slots.map((lane) => lane.direction),
      ["minimize", "minimize", "minimize"],
    );

    const detail0 = await getRelay(fx, relayId);
    assert.equal(detail0.legs.length, 3);
    assert.deepEqual(
      detail0.legs.map((leg) => leg.slotIndex),
      [0, 1, 2],
    );
    assert.deepEqual(
      detail0.legs.map((leg) => leg.tier),
      ["tight", "medium", "bold"],
    );
    assert.deepEqual(
      detail0.legs.map((leg) => leg.targetScore),
      [50, 37.5, 25],
    );
    assert.deepEqual(
      detail0.legs.map((leg) => leg.baseArtifact),
      ["100", "100", "100"],
    );
    assertEventSequence(detail0.events);
    assert.deepEqual(
      detail0.events.map((event) => event.kind),
      [
        "relay_created",
        "relay_slot_assigned",
        "relay_slot_assigned",
        "relay_slot_assigned",
        "relay_leg_enqueued",
        "relay_leg_enqueued",
        "relay_leg_enqueued",
      ],
    );
    const createdJson = JSON.stringify(detail0.events);
    assert.equal(createdJson.includes(EVAL_NUMBER), false, "events never contain evaluator config");
    assert.equal(createdJson.includes('"baseArtifact"'), false, "events never contain artifact bodies");

    // Lane and event inspection routes.
    const lanesRes = await api<{ lanes: LaneDto[]; slots: LaneDto[]; count: number }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relayId}/lanes`,
      { token: fx.viewerToken },
    );
    assert.equal(lanesRes.status, 200, JSON.stringify(lanesRes.body));
    assert.equal(lanesRes.body.count, 3);
    assert.equal(lanesRes.body.lanes[1]?.tier, "medium");
    const slotsRes = await api<{ slots: LaneDto[]; count: number }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relayId}/slots`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(slotsRes.status, 200);
    assert.equal(slotsRes.body.count, 3);
    const laneRes = await api<{ lane: LaneDto; legs: LegDto[]; count: number }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relayId}/lanes/1`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(laneRes.status, 200, JSON.stringify(laneRes.body));
    assert.equal(laneRes.body.lane.slotIndex, 1);
    assert.equal(laneRes.body.legs.length, 1);
    const eventsRes = await api<{ events: RelayEventDto[]; count: number }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relayId}/events`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(eventsRes.status, 200);
    assert.equal(eventsRes.body.count, detail0.events.length);
    const missingLane = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relayId}/lanes/9`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(missingLane.status, 404);

    // Real runner + MockExecutor: three lanes run in isolated clean workspaces
    // seeded only with the base artifact and scored host-side per lane.
    const relayRoot = mkdtempSync(join(tmpdir(), "dirgha-swarm-lanes-"));
    t.after(() => rmSync(relayRoot, { recursive: true, force: true }));
    const runnerToken = fx.runnerToken;
    const runnerApi = new HttpRunnerApi({ baseUrl: fx.server.baseUrl, workspaceId: fx.workspaceId, token: runnerToken });
    const seen: Array<{
      workspaceDir: string;
      slotIndex: number;
      tier: string | null | undefined;
      targetScore: number | null;
      legNumber: number;
      direction: string;
      baseContent: string;
    }> = [];
    const outputsBySlot: Record<number, string> = { 0: "90", 1: "80", 2: "80" };
    const executor = new MockExecutor(async (input) => {
      assert.ok(input.relay, "relay context present on lane leg");
      assert.ok(input.workspaceDir, "runner created a lane workspace");
      const workDir = input.workspaceDir as string;
      assert.deepEqual(readdirSync(workDir), ["artifact.txt"], "lane workspace holds only the base artifact");
      const baseContent = readFileSync(join(workDir, "artifact.txt"), "utf8");
      assert.equal(baseContent, input.relay.baseArtifact?.content);
      seen.push({
        workspaceDir: workDir,
        slotIndex: input.relay.slotIndex,
        tier: input.relay.tier,
        targetScore: input.relay.targetScore,
        legNumber: input.relay.legNumber,
        direction: input.relay.direction,
        baseContent,
      });
      const slot = input.relay.slotIndex;
      return {
        status: "succeeded",
        artifact: { content: outputsBySlot[slot] as string, filename: input.relay.artifactPath },
      };
    });
    const runner = new DurableRunner(runnerApi, executor, {
      baseUrl: fx.server.baseUrl,
      workspaceId: fx.workspaceId,
      owner: "swarm-lane-runner",
      leaseMs: 30_000,
      heartbeatIntervalMs: 5_000,
      pollIntervalMs: 5,
      autoRegister: false,
      relayWorkspaceRoot: relayRoot,
    });
    for (let i = 0; i < 3; i += 1) {
      const outcome = await runner.runOnce();
      assert.equal(outcome.outcome, "succeeded", JSON.stringify(outcome));
    }
    assert.equal(seen.length, 3);
    assert.deepEqual(
      seen.map((item) => item.slotIndex),
      [0, 1, 2],
    );
    assert.deepEqual(
      seen.map((item) => item.tier),
      ["tight", "medium", "bold"],
    );
    assert.deepEqual(
      seen.map((item) => item.baseContent),
      ["100", "100", "100"],
    );
    const dirs = seen.map((item) => item.workspaceDir);
    assert.equal(new Set(dirs).size, 3, "each lane leg gets its own workspace directory");
    for (const item of seen) {
      assert.equal(item.workspaceDir.includes(`-s${item.slotIndex}-`), true, "workspace is lane-scoped");
      assert.equal(existsSync(item.workspaceDir), false, "lane workspace cleaned after the leg");
    }

    const detail1 = await getRelay(fx, relayId);
    assert.equal(detail1.relay.status, "completed");
    assert.equal(detail1.relay.bestScore, 80);
    assert.equal(detail1.relay.bestArtifact, "80");
    assert.equal(detail1.relay.bestSha256, sha256Hex("80"));
    assert.equal(detail1.relay.bestSlotIndex, 1, "tie on score resolves to the lower lane index");
    assert.equal(detail1.relay.bestLegId, detail1.legs[1]?.id);
    assert.deepEqual(
      detail1.legs.map((leg) => leg.verdict),
      ["promoted", "promoted", "not_improved"],
    );
    assert.deepEqual(
      detail1.legs.map((leg) => leg.status),
      ["promoted", "promoted", "rejected"],
    );
    assert.equal(detail1.slots.every((lane) => lane.status === "completed"), true);
    assert.equal(detail1.slots[0]?.bestArtifact, "90");
    assert.equal(detail1.slots[1]?.bestArtifact, "80");
    assert.equal(detail1.slots[2]?.bestArtifact, "80");
    assertEventSequence(detail1.events);
    const fanIn = detail1.events.find((event) => event.kind === "relay_swarm_fanin");
    assert.ok(fanIn, "swarm completion journals a fan-in event");
    assert.equal(fanIn.data.reason, "max_legs");
    assert.equal(fanIn.data.winnerSlotIndex, 1);
    assert.equal(fanIn.data.winnerScore, 80);
    assert.equal(fanIn.data.winnerArtifactSha256, sha256Hex("80"));
    assert.equal(fanIn.data.candidateCount, 3);
    const completed = detail1.events.find((event) => event.kind === "relay_loop_completed");
    assert.equal(completed?.data.reason, "max_legs");
    assert.equal(completed?.data.winnerSlotIndex, 1);
    const eventsJson = JSON.stringify(detail1.events);
    assert.equal(eventsJson.includes(EVAL_NUMBER), false, "events never contain evaluator config");
    assert.equal(eventsJson.includes("----- BEGIN ARTIFACT"), false, "events never contain artifact bodies");

    // Runner checkpoints carry lane identity.
    const firstRunId = detail1.legs[0]?.runId as string;
    const runEvents = await api<{ events: Array<{ kind: string; data: Record<string, unknown> }> }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${firstRunId}/events`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(runEvents.status, 200);
    const laneCheckpoint = runEvents.body.events.find(
      (event) =>
        event.kind === "checkpoint" &&
        typeof event.data.state === "object" &&
        event.data.state !== null &&
        (event.data.state as Record<string, unknown>).phase === "relay_leg",
    );
    assert.equal((laneCheckpoint?.data.state as Record<string, unknown>).slotIndex, 0);

    // Determinism: a second identical swarm submitted in reverse order picks
    // the same lane/artifact even though arrival order differs.
    const reversed = await createSwarm(fx);
    const reversedLegs = (await getRelay(fx, reversed.relay.id)).legs;
    const bySlot = new Map(reversedLegs.map((leg) => [leg.slotIndex, leg]));
    const claimed = new Map<number, { runId: string; leaseToken: string }>();
    for (let i = 0; i < 3; i += 1) {
      const claim = await claimRun(fx, "swarm-reverse-runner");
      const leg = reversedLegs.find((candidate) => candidate.id === claim.run.relayLegId);
      assert.ok(leg);
      claimed.set(leg.slotIndex, { runId: claim.run.id, leaseToken: claim.leaseToken });
    }
    const reverseOrder = [2, 1, 0];
    const reverseOutputs: Record<number, string> = { 0: "90", 1: "80", 2: "80" };
    for (const slot of reverseOrder) {
      const item = claimed.get(slot);
      assert.ok(item);
      const res = await submitArtifact(fx, item.runId, item.leaseToken, reverseOutputs[slot] as string);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      await completeRun(fx, item.runId, item.leaseToken);
    }
    const reversedDetail = await getRelay(fx, reversed.relay.id);
    assert.equal(reversedDetail.relay.status, "completed");
    assert.equal(reversedDetail.relay.bestScore, 80);
    assert.equal(reversedDetail.relay.bestArtifact, "80");
    assert.equal(reversedDetail.relay.bestSlotIndex, 1);
    assert.equal(reversedDetail.relay.bestLegId, bySlot.get(1)?.id);
    const reversedFanIn = reversedDetail.events.find((event) => event.kind === "relay_swarm_fanin");
    assert.equal(reversedFanIn?.data.winnerSlotIndex, 1);
    assert.equal(reversedFanIn?.data.winnerArtifactSha256, sha256Hex("80"));
    assertEventSequence(reversedDetail.events);
  });

  it("stops on the shared budget and resumes lanes only after an approved raise-budget", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());

    const created = await createSwarm(fx, {
      name: "Swarm budget stop",
      targetScore: null,
      budgetCents: 20,
      legBudgetCents: 10,
      maxLegs: 6,
    });
    const relayId = created.relay.id;
    assert.equal(created.relay.status, "parked");
    assert.equal(created.relay.spentCents, 20);
    assert.equal(created.relay.legsUsed, 2);

    const before = await getRelay(fx, relayId);
    assert.equal(before.legs.length, 2);
    assert.deepEqual(
      before.legs.map((leg) => leg.slotIndex),
      [0, 1],
    );
    assert.equal(before.slots[2]?.status, "pending");
    assertEventSequence(before.events);
    const parked = before.events.find((event) => event.kind === "relay_budget_parked");
    assert.ok(parked, "budget stop journals relay_budget_parked");
    assert.equal(parked.data.spentCents, 20);
    assert.equal(parked.data.budgetCents, 20);

    // Score both in-flight lanes; no new leg is dispatched while parked.
    const claims: Array<{ runId: string; leaseToken: string }> = [];
    for (let i = 0; i < 2; i += 1) {
      const claim = await claimRun(fx, "swarm-budget-runner");
      claims.push({ runId: claim.run.id, leaseToken: claim.leaseToken });
    }
    const r1 = await submitArtifact(fx, claims[0]!.runId, claims[0]!.leaseToken, "95");
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.relayStatus, "parked");
    await completeRun(fx, claims[0]!.runId, claims[0]!.leaseToken);
    const r2 = await submitArtifact(fx, claims[1]!.runId, claims[1]!.leaseToken, "85");
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(r2.body.relayStatus, "parked");
    assert.equal(r2.body.nextLegId, null);
    await completeRun(fx, claims[1]!.runId, claims[1]!.leaseToken);

    const parkedAfter = await getRelay(fx, relayId);
    assert.equal(parkedAfter.relay.status, "parked");
    assert.equal(parkedAfter.relay.spentCents, 20);
    assert.equal(parkedAfter.legs.length, 2);
    assert.equal(parkedAfter.relay.bestScore, 85);
    const noRun = await api<{ run: ClaimedRun | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
      { body: { owner: "swarm-budget-runner", leaseMs: 60_000 }, token: fx.runnerToken },
    );
    assert.equal(noRun.body.run, null);

    // Raise-budget opens a pending approval and does not mutate yet.
    const raised = await api<{ status: string; approvalId: string; approval: ApprovalDto }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-relays/${relayId}/raise-budget`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { additionalCents: 30 } },
    );
    assert.equal(raised.status, 202, JSON.stringify(raised.body));
    assert.equal(raised.body.status, "pending_approval");
    assert.equal(raised.body.approval.tool, "avatar.relay");
    assert.equal(raised.body.approval.action, "raise_budget");
    assert.equal(raised.body.approval.target, relayId);
    assert.equal(raised.body.approval.ruleId, "avatar.relay.raise_budget");
    assert.deepEqual(raised.body.approval.input, { relayId, additionalCents: 30 });
    const stillParked = await getRelay(fx, relayId);
    assert.equal(stillParked.relay.status, "parked");
    assert.equal(stillParked.relay.budgetCents, 20);
    assert.equal(stillParked.legs.length, 2);
    assert.equal(stillParked.events.length, parkedAfter.events.length);

    const decided = await decide(fx, raised.body.approvalId, "approve");
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.applied.applied, true);
    assert.equal(decided.body.applied.action, "raise_budget");
    assert.equal(decided.body.applied.budgetCents, 50);

    const resumed = await getRelay(fx, relayId);
    assert.equal(resumed.relay.status, "active");
    assert.equal(resumed.relay.budgetCents, 50);
    assert.equal(resumed.relay.spentCents, 50);
    assert.equal(resumed.relay.legsUsed, 5);
    assert.equal(resumed.legs.length, 5);
    assert.deepEqual(
      resumed.legs.slice(2).map((leg) => leg.slotIndex),
      [0, 1, 2],
    );
    assertEventSequence(resumed.events);
    const raisedEvent = resumed.events.find((event) => event.kind === "budget_raised");
    assert.deepEqual(raisedEvent?.data, {
      approvalId: raised.body.approvalId,
      additionalCents: 30,
      budgetCents: 50,
    });
    const nextClaim = await claimRun(fx, "swarm-budget-runner");
    assert.ok(nextClaim.run.relayLegId);

    // Replaying the approval fails closed.
    const stored = fx.server.repo.approvalById(raised.body.approvalId);
    assert.ok(stored);
    const replay = applyApprovedRelayAction(fx.server.repo, stored, new Date().toISOString());
    assert.equal(replay.applied, false);
    assert.equal(replay.error, "already_applied");
    const afterReplay = await getRelay(fx, relayId);
    assert.equal(afterReplay.relay.budgetCents, 50);
    assert.equal(afterReplay.legs.length, 5);
  });

  it("gates start and apply on approvals, applies once, cancels lanes and validates scope", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const wid = fx.workspaceId;
    const avatarId = await createAvatar(fx);
    const root = mkdtempSync(join(tmpdir(), "dirgha-swarm-apply-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const computerId = await createComputer(fx, avatarId, root);

    const created = await createSwarm(fx, {
      name: "Swarm gated start",
      targetScore: null,
      budgetCents: 100,
      maxLegs: 6,
      avatarId,
      requireStartApproval: true,
    });
    const relayId = created.relay.id;
    assert.equal(created.relay.status, "awaiting_approval");
    assert.equal(created.relay.startedAt, null);
    assert.equal(created.slots.length, 3);
    assert.equal(created.slots.every((lane) => lane.status === "pending"), true);
    assert.ok(created.approvalId);
    assert.ok(created.approval);
    assert.equal(created.approval.tool, "avatar.relay");
    assert.equal(created.approval.action, "start");
    assert.equal(created.approval.target, relayId);
    assert.equal(created.approval.ruleId, "avatar.relay.start");
    assert.deepEqual(created.approval.input, { relayId: created.relay.id });

    const waiting = await getRelay(fx, relayId);
    assert.equal(waiting.relay.status, "awaiting_approval");
    assert.equal(waiting.legs.length, 0);
    assert.equal(waiting.relay.spentCents, 0);
    assertEventSequence(waiting.events);
    assert.equal(waiting.events.some((event) => event.kind === "relay_start_requested"), true);
    assert.equal(waiting.events.some((event) => event.kind === "relay_leg_enqueued"), false);
    const noClaim = await api<{ run: ClaimedRun | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/claim`,
      { body: { owner: "swarm-gated-runner", leaseMs: 60_000 }, token: fx.runnerToken },
    );
    assert.equal(noClaim.body.run, null);

    // Apply before start is refused (409).
    const applyBeforeStart = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/apply`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { computerId } },
    );
    assert.equal(applyBeforeStart.status, 409, JSON.stringify(applyBeforeStart.body));

    // Approve start -> active with 3 lane legs enqueued, once.
    const startDecided = await decide(fx, created.approvalId as string, "approve");
    assert.equal(startDecided.status, 200, JSON.stringify(startDecided.body));
    assert.equal(startDecided.body.applied.applied, true);
    assert.equal(startDecided.body.applied.action, "start");
    assert.equal(startDecided.body.applied.targetRelayId, relayId);
    assert.equal(startDecided.body.applied.relayStatus, "active");
    assert.equal(startDecided.body.applied.startedLegIds.length, 3);
    const active = await getRelay(fx, relayId);
    assert.equal(active.relay.status, "active");
    assert.equal(active.relay.startedAt !== null, true);
    assert.equal(active.legs.length, 3);
    assert.equal(active.relay.spentCents, 30);
    assertEventSequence(active.events);
    assert.equal(active.events.some((event) => event.kind === "relay_started"), true);
    const startReplay = await decide(fx, created.approvalId as string, "approve");
    assert.equal(startReplay.status, 409);
    const storedStart = fx.server.repo.approvalById(created.approvalId as string);
    assert.ok(storedStart);
    assert.equal(applyApprovedRelayAction(fx.server.repo, storedStart, new Date().toISOString()).error, "already_applied");

    // Refused start never opens lanes.
    const refused = await createSwarm(fx, {
      name: "Swarm refused start",
      targetScore: null,
      budgetCents: 100,
      maxLegs: 6,
      requireStartApproval: true,
    });
    const refusedDecision = await decide(fx, refused.approvalId as string, "refuse");
    assert.equal(refusedDecision.status, 200);
    assert.deepEqual(refusedDecision.body.applied, { applied: false, error: "not_approved" });
    const stillWaiting = await getRelay(fx, refused.relay.id);
    assert.equal(stillWaiting.relay.status, "awaiting_approval");
    assert.equal(stillWaiting.legs.length, 0);

    // Apply is approval-gated and writes once on approve.
    const applyRes = await api<{ status: string; approvalId: string; approval: ApprovalDto }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/apply`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body: { computerId } },
    );
    assert.equal(applyRes.status, 202, JSON.stringify(applyRes.body));
    assert.equal(applyRes.body.status, "pending_approval");
    assert.equal(applyRes.body.approval.tool, "avatar.relay");
    assert.equal(applyRes.body.approval.action, "apply");
    assert.equal(applyRes.body.approval.ruleId, "avatar.relay.apply");
    assert.deepEqual(applyRes.body.approval.input, {
      relayId,
      outputPath: "artifact.txt",
      computerId,
    });
    assert.equal(existsSync(join(root, "artifact.txt")), false, "pending apply writes nothing");
    const appliedDecision = await decide(fx, applyRes.body.approvalId, "approve");
    assert.equal(appliedDecision.status, 200, JSON.stringify(appliedDecision.body));
    assert.equal(appliedDecision.body.applied.applied, true);
    assert.equal(appliedDecision.body.applied.action, "apply");
    assert.equal(appliedDecision.body.applied.computerId, computerId);
    assert.equal(appliedDecision.body.applied.path, "artifact.txt");
    assert.equal(readFileSync(join(root, "artifact.txt"), "utf8"), "100");
    const applied = await getRelay(fx, relayId);
    assert.equal(applied.relay.appliedAt !== null, true);
    const appliedEvent = applied.events.find((event) => event.kind === "best_applied");
    assert.ok(appliedEvent);
    assert.equal(appliedEvent.data.approvalId, applyRes.body.approvalId);
    assert.equal(appliedEvent.data.computerId, computerId);
    assert.equal(appliedEvent.data.path, "artifact.txt");
    assert.equal(appliedEvent.data.artifactSha256, sha256Hex("100"));
    assert.equal(appliedEvent.data.score, 100);
    assert.equal(appliedEvent.data.actor, fx.owner.user.id);
    const storedApply = fx.server.repo.approvalById(applyRes.body.approvalId);
    assert.ok(storedApply);
    assert.equal(applyApprovedRelayAction(fx.server.repo, storedApply, new Date().toISOString()).error, "already_applied");
    const secondApplyDecision = await decide(fx, applyRes.body.approvalId, "approve");
    assert.equal(secondApplyDecision.status, 409);

    // Refused apply writes nothing; custom nested output path is honored on approve.
    const nestedApply = await api<{ approvalId: string }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/apply`,
      {
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
        body: { computerId, outputPath: "nested/result.txt" },
      },
    );
    assert.equal(nestedApply.status, 202, JSON.stringify(nestedApply.body));
    const refusedApply = await decide(fx, nestedApply.body.approvalId, "refuse");
    assert.equal(refusedApply.status, 200);
    assert.deepEqual(refusedApply.body.applied, { applied: false, error: "not_approved" });
    assert.equal(existsSync(join(root, "nested", "result.txt")), false);

    // Apply input, role, CSRF and cross-workspace validation.
    for (const body of [
      {},
      { computerId: "cmp_missing" },
      { computerId, outputPath: "../escape.txt" },
      { rootPath: "" },
    ]) {
      const bad = await api(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/apply`,
        { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body },
      );
      assert.equal(bad.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${bad.status}`);
    }
    const viewerApply = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/apply`,
      { cookie: fx.viewer.cookie, csrf: fx.viewer.csrfToken, body: { computerId } },
    );
    assert.equal(viewerApply.status, 403);
    const noCsrfApply = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/apply`,
      { cookie: fx.owner.cookie, body: { computerId } },
    );
    assert.equal(noCsrfApply.status, 403);
    const crossApply = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatar-relays/${relayId}/apply`,
      { cookie: fx.otherOwner.cookie, csrf: fx.otherOwner.csrfToken, body: { computerId } },
    );
    assert.equal(crossApply.status, 404);
    const crossLanes = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatar-relays/${relayId}/lanes`,
      { cookie: fx.otherOwner.cookie },
    );
    assert.equal(crossLanes.status, 404);
    const crossEvents = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatar-relays/${relayId}/events`,
      { cookie: fx.otherOwner.cookie },
    );
    assert.equal(crossEvents.status, 404);

    // Cancel stops all queued lanes, skips runs and journals the actor.
    const cancelled = await api<{ relay: RelayDto; cancelledLegIds: string[] }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/cancel`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.relay.status, "cancelled");
    assert.equal(cancelled.body.cancelledLegIds.length, 3);
    const afterCancel = await getRelay(fx, relayId);
    assert.equal(afterCancel.legs.every((leg) => leg.status === "cancelled"), true);
    assert.equal(afterCancel.slots.every((lane) => lane.status === "cancelled"), true);
    assertEventSequence(afterCancel.events);
    const cancelEvent = afterCancel.events.find((event) => event.kind === "relay_cancelled");
    assert.equal(cancelEvent?.data.actor, fx.owner.user.id);
    assert.equal((cancelEvent?.data.cancelledLegIds as string[]).length, 3);
    const runRows = fx.server.repo.db
      .prepare("SELECT status, error FROM automation_runs WHERE workspace_id = ? AND relay_leg_id IS NOT NULL")
      .all(wid) as Array<{ status: string; error: string | null }>;
    const cancelledRunRows = runRows.filter((row) => row.error === "relay_cancelled");
    assert.equal(cancelledRunRows.length >= 3, true);
    assert.equal(cancelledRunRows.every((row) => row.status === "skipped"), true);
    const eventCount = afterCancel.events.length;
    const cancelAgain = await api<{ cancelledLegIds: string[] }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-relays/${relayId}/cancel`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(cancelAgain.status, 200);
    assert.deepEqual(cancelAgain.body.cancelledLegIds, []);
    assert.equal((await getRelay(fx, relayId)).events.length, eventCount);
    const noRunAfterCancel = await api<{ run: ClaimedRun | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/claim`,
      { body: { owner: "swarm-gated-runner", leaseMs: 60_000 }, token: fx.runnerToken },
    );
    assert.equal(noRunAfterCancel.body.run, null);
  });
});
