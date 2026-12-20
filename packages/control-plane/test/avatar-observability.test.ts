/**
 * Swarm observability & spend (AV16): pure budget/latency/redaction math plus
 * HTTP snapshot and JSON/CSV export over a real fixture. The fixture pins the
 * cost ledger to exact totals (direct Avatar usage + relay leg charges), all
 * three stop reasons (budget, target_hit, max_legs), budget status math,
 * workspace scoping, RBAC and secret redaction.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  SWARM_OBSERVABILITY_SCHEMA_VERSION,
  aggregateBudgets,
  budgetStatus,
  redactDeep,
  redactString,
  stopReasonForRelay,
  summarizeLatency,
  summarizeSla,
  type SwarmObservabilityExport,
  type SwarmObservabilitySnapshot,
} from "../src/avatars/observability.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  mintTokenOrFail,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const EVAL_NUMBER = resolve(import.meta.dirname, "../../..", "bench/relay-swarm/eval-number.mjs");

interface AvatarDto {
  id: string;
  name: string;
  budgetCents: number;
  spentCents: number;
}

interface TeamDto {
  id: string;
  name: string;
}

interface RelayDto {
  id: string;
  status: string;
  spentCents: number;
  budgetCents: number;
  legsUsed: number;
  maxLegs: number;
  legBudgetCents: number;
}

interface RelayLegDto {
  id: string;
  runId: string | null;
  legNumber: number;
  status: string;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  viewer: AuthSession;
  admin: AuthSession;
  outsider: AuthSession;
  otherOwner: AuthSession;
  workspaceId: string;
  otherWorkspaceId: string;
  runnerToken: string;
  avatarA: AvatarDto;
  avatarB: AvatarDto;
  team: TeamDto;
  relayBudget: RelayDto;
  relayTarget: RelayDto;
  relayMaxLegs: RelayDto;
}

async function createAvatar(
  fx: { server: TestServer; workspaceId: string; owner: AuthSession },
  body: Record<string, unknown>,
): Promise<AvatarDto> {
  const res = await api<{ avatar: AvatarDto }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/avatars`,
    { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.avatar;
}

async function createRelay(
  fx: Fixture,
  overrides: Record<string, unknown>,
): Promise<{ relay: RelayDto; leg: RelayLegDto }> {
  const res = await api<{ relay: RelayDto; leg: RelayLegDto }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/avatar-relays`,
    {
      body: {
        name: "Relay fixture",
        goalPrompt: "Improve the numeric artifact to minimize its score.",
        direction: "minimize",
        evaluatorCmd: process.execPath,
        evaluatorArgs: [EVAL_NUMBER, "artifact.txt"],
        artifactPath: "artifact.txt",
        seedArtifact: "100",
        targetScore: 88,
        budgetCents: 30,
        legBudgetCents: 10,
        maxLegs: 5,
        ...overrides,
      },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.ok(res.body.leg, "relay creation enqueues leg 1");
  return res.body;
}

async function claimRun(fx: Fixture): Promise<{ runId: string; leaseToken: string }> {
  const res = await api<{ run: { id: string } | null; leaseToken?: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
    { body: { owner: "obs-fixture-runner", leaseMs: 60_000 }, token: fx.runnerToken },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.run, "expected a queued relay run");
  assert.ok(res.body.leaseToken, "expected a lease token");
  return { runId: res.body.run.id, leaseToken: res.body.leaseToken };
}

async function completeRun(fx: Fixture, runId: string, leaseToken: string): Promise<void> {
  const res = await api(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/complete`,
    { body: { leaseToken, status: "succeeded" }, token: fx.runnerToken },
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

async function runLeg(fx: Fixture, content: string): Promise<Record<string, unknown>> {
  const claimed = await claimRun(fx);
  const submitted = await api<Record<string, unknown>>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${claimed.runId}/relay-artifact`,
    { body: { leaseToken: claimed.leaseToken, content }, token: fx.runnerToken },
  );
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  await completeRun(fx, claimed.runId, claimed.leaseToken);
  return submitted.body;
}

async function seedFixture(): Promise<Fixture> {
  const server = await startTestServer();
  const suffix = randomUUID().slice(0, 8);
  const owner = await registerUser(server, `owner-obs-${suffix}@example.test`);
  const workspace = await createWorkspace(server, owner, "Observability WS");
  const viewer = await registerUser(server, `viewer-obs-${suffix}@example.test`);
  await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
  const admin = await registerUser(server, `admin-obs-${suffix}@example.test`);
  await addMemberOrFail(server, owner, workspace.id, admin.user.email, "admin");
  const outsider = await registerUser(server, `outsider-obs-${suffix}@example.test`);
  const otherOwner = await registerUser(server, `other-obs-${suffix}@example.test`);
  const otherWorkspace = await createWorkspace(server, otherOwner, "Other Observability WS");
  const runnerToken = (await mintTokenOrFail(server, owner, workspace.id, "obs-runner", "approver")).token;

  const base = { server, workspaceId: workspace.id, owner };
  const avatarA = await createAvatar(base, {
    name: "Budgeted Engineer",
    role: "engineer",
    instructions:
      "Work carefully with drg_live_avatar_secret_1234567890 and sk-live-avatar-secret-1234567890.",
    model: "test/obs-model",
    budgetCents: 100,
  });
  const avatarB = await createAvatar(base, {
    name: "Reviewer",
    role: "reviewer",
    instructions: "Review every artifact before release.",
    model: "test/obs-model",
    budgetCents: 50,
  });

  const teamRes = await api<{ team: TeamDto }>(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspace.id}/avatar-teams`,
    {
      body: { name: "Swarm Team", description: "Owns relay loops", leadAvatarId: avatarA.id },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    },
  );
  assert.equal(teamRes.status, 201, JSON.stringify(teamRes.body));
  const team = teamRes.body.team;
  const addB = await api(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspace.id}/avatar-teams/${team.id}/members`,
    { body: { avatarId: avatarB.id, memberRole: "specialist" }, cookie: owner.cookie, csrf: owner.csrfToken },
  );
  assert.equal(addB.status, 201, JSON.stringify(addB.body));

  // Direct Avatar usage: 25 + 5 = 30 cents. Over-budget charges are refused.
  const usageA = await api(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspace.id}/avatars/${avatarA.id}/usage`,
    { body: { cents: 25, note: "initial sweep" }, cookie: owner.cookie, csrf: owner.csrfToken },
  );
  assert.equal(usageA.status, 200, JSON.stringify(usageA.body));
  const overA = await api(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspace.id}/avatars/${avatarA.id}/usage`,
    { body: { cents: 80, note: "over budget" }, cookie: owner.cookie, csrf: owner.csrfToken },
  );
  assert.equal(overA.status, 409, "avatar budget stop refuses overspend");
  const usageB = await api(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspace.id}/avatars/${avatarB.id}/usage`,
    { body: { cents: 5 }, cookie: owner.cookie, csrf: owner.csrfToken },
  );
  assert.equal(usageB.status, 200, JSON.stringify(usageB.body));
  const overB = await api(
    server.baseUrl,
    "POST",
    `/api/v1/workspaces/${workspace.id}/avatars/${avatarB.id}/usage`,
    { body: { cents: 46 }, cookie: owner.cookie, csrf: owner.csrfToken },
  );
  assert.equal(overB.status, 409, "avatar budget stop refuses overspend");

  const fixture = {
    server,
    owner,
    viewer,
    admin,
    outsider,
    otherOwner,
    workspaceId: workspace.id,
    otherWorkspaceId: otherWorkspace.id,
    runnerToken,
    avatarA,
    avatarB,
    team,
  } as Fixture;

  // Swarm 1: budget stop. 100 -> 95 promotes, then 10 + 10 > 10 parks the loop.
  const budgetRelay = await createRelay(fixture, {
    name: "Budget stop drg_live_swarm_secret_1234567890",
    goalPrompt:
      "Improve the numeric artifact with token=sk-live-goal-secret-1234567890 to minimize its score.",
    budgetCents: 10,
    legBudgetCents: 10,
    maxLegs: 5,
    targetScore: 88,
    avatarId: avatarA.id,
  });
  const budgetOutcome = await runLeg(fixture, "95");
  assert.equal(budgetOutcome.relayStatus, "parked");

  // Swarm 2: target hit. 100 -> 85 crosses target 88.
  const targetRelay = await createRelay(fixture, {
    name: "Target hit swarm",
    budgetCents: 100,
    legBudgetCents: 10,
    maxLegs: 5,
    targetScore: 88,
    avatarId: avatarB.id,
  });
  const targetOutcome = await runLeg(fixture, "85");
  assert.equal(targetOutcome.relayStatus, "target_hit");

  // Swarm 3: max legs. maxLegs=1 and a rejected leg completes the loop.
  const maxLegsRelay = await createRelay(fixture, {
    name: "Max legs swarm",
    budgetCents: 0,
    legBudgetCents: 10,
    maxLegs: 1,
    targetScore: null,
    avatarId: avatarA.id,
  });
  const maxLegsOutcome = await runLeg(fixture, "110");
  assert.equal(maxLegsOutcome.relayStatus, "completed");

  fixture.relayBudget = budgetRelay.relay;
  fixture.relayTarget = targetRelay.relay;
  fixture.relayMaxLegs = maxLegsRelay.relay;

  // Inject audit probes containing credential-shaped values and sensitive keys.
  const db = server.repo.db;
  const nextRelaySeq = db
    .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM avatar_relay_events WHERE relay_id = ?")
    .get(fixture.relayBudget.id) as { next: number };
  db.prepare(
    `INSERT INTO avatar_relay_events (id, relay_id, workspace_id, seq, kind, data_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "revy_obs_audit_probe",
    fixture.relayBudget.id,
    fixture.workspaceId,
    nextRelaySeq.next,
    "audit_probe",
    JSON.stringify({
      token: "plain-token-value",
      leaseToken: "lease-secret-value",
      apiKey: "sk-live-probe-abcdef123456",
      password: "hunter2-secret",
      note: "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456",
      nested: { safe: "ok", rawSecret: "drg_live_event_abcdef123456" },
    }),
    "2026-12-19T00:00:05.000Z",
  );

  const legRow = db
    .prepare("SELECT id, run_id FROM avatar_relay_legs WHERE relay_id = ? ORDER BY leg_number ASC LIMIT 1")
    .get(fixture.relayBudget.id) as { id: string; run_id: string };
  const nextRunSeq = db
    .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM automation_run_events WHERE run_id = ?")
    .get(legRow.run_id) as { next: number };
  db.prepare(
    `INSERT INTO automation_run_events (id, run_id, workspace_id, seq, kind, data_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "arevt_obs_probe",
    legRow.run_id,
    fixture.workspaceId,
    nextRunSeq.next,
    "probe",
    JSON.stringify({
      state: {
        token: "run-secret-token-value",
        note: "Authorization: Bearer runBearerSecret123456",
        ok: true,
      },
    }),
    "2026-12-19T00:00:06.000Z",
  );

  return fixture;
}

describe("swarm observability math and redaction", () => {
  it("computes budget status and aggregate budget status", () => {
    assert.deepEqual(budgetStatus(100, 40), {
      capCents: 100,
      usedCents: 40,
      remainingCents: 60,
      uncapped: false,
      exceeded: false,
      utilization: 0.4,
    });
    assert.deepEqual(budgetStatus(100, 100), {
      capCents: 100,
      usedCents: 100,
      remainingCents: 0,
      uncapped: false,
      exceeded: true,
      utilization: 1,
    });
    assert.equal(budgetStatus(100, 120).remainingCents, 0);
    assert.equal(budgetStatus(100, 120).exceeded, true);
    assert.deepEqual(budgetStatus(0, 999), {
      capCents: 0,
      usedCents: 999,
      remainingCents: null,
      uncapped: true,
      exceeded: false,
      utilization: null,
    });

    const aggregate = aggregateBudgets([
      budgetStatus(100, 25),
      budgetStatus(50, 5),
      budgetStatus(10, 10),
      budgetStatus(0, 10),
    ]);
    assert.deepEqual(aggregate, {
      capCents: 160,
      usedCents: 50,
      remainingCents: 120,
      uncapped: false,
      exceeded: true,
      utilization: 50 / 160,
      components: 4,
      cappedComponents: 3,
      uncappedComponents: 1,
    });
  });

  it("summarizes latency and SLA honestly for empty and populated windows", () => {
    assert.deepEqual(summarizeLatency([]), {
      samples: 0,
      avgMs: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
    });
    assert.deepEqual(summarizeSla(summarizeLatency([])), {
      targetP95Ms: 300_000,
      p95Ms: null,
      samples: 0,
      status: "insufficient_data",
    });
    const latency = summarizeLatency([500, 100, 400, 200, 300]);
    assert.deepEqual(latency, {
      samples: 5,
      avgMs: 300,
      p50Ms: 300,
      p95Ms: 500,
      p99Ms: 500,
      maxMs: 500,
    });
    assert.equal(summarizeSla(latency, 500).status, "within");
    assert.equal(summarizeSla(latency, 499).status, "breach");
  });

  it("maps relay statuses to stop reasons", () => {
    assert.equal(stopReasonForRelay("active"), null);
    assert.equal(stopReasonForRelay("parked"), "budget");
    assert.equal(stopReasonForRelay("target_hit"), "target_hit");
    assert.equal(stopReasonForRelay("completed"), "max_legs");
    assert.equal(
      stopReasonForRelay("completed", [
        { kind: "relay_loop_completed", data: { reason: "target_hit" } },
      ]),
      "target_hit",
    );
    assert.equal(stopReasonForRelay("cancelled"), "cancelled");
    assert.equal(stopReasonForRelay("failed"), "failed");
  });

  it("redacts credential shapes and drops sensitive keys recursively", () => {
    const redacted = redactString(
      "drg_live_abc123 sk-live-secret123456 Bearer abcdefgh123456 token=supersecretvalue",
    );
    assert.equal(redacted.includes("drg_live_abc123"), false);
    assert.equal(redacted.includes("sk-live-secret123456"), false);
    assert.equal(redacted.includes("abcdefgh123456"), false);
    assert.equal(redacted.includes("supersecretvalue"), false);
    assert.match(redacted, /\[REDACTED\]/);

    assert.deepEqual(
      redactDeep({
        token: "x",
        leaseToken: "y",
        apiKey: "z",
        nested: { password: "p", safe: "ok sk-live-nested123456", count: 3 },
      }),
      { nested: { safe: "ok [REDACTED]", count: 3 } },
    );
  });
});

describe("swarm observability HTTP API", () => {
  let fx: Fixture;
  before(async () => {
    fx = await seedFixture();
  });
  after(async () => {
    await fx.server.close();
  });

  it("reconciles the cost ledger, budgets, stop reasons and SLA snapshot", async () => {

    const res = await api<SwarmObservabilitySnapshot>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-observability`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const snapshot = res.body;
    assert.equal(snapshot.schemaVersion, SWARM_OBSERVABILITY_SCHEMA_VERSION);
    assert.equal(snapshot.workspaceId, fx.workspaceId);
    assert.equal(typeof snapshot.generatedAt, "string");

    // Fixture totals: 30 cents direct Avatar usage + 30 cents relay leg charges.
    assert.equal(snapshot.totals.directAvatarSpentCents, 30);
    assert.equal(snapshot.totals.relaySpentCents, 30);
    assert.equal(snapshot.totals.ledgerCents, 60);
    assert.equal(snapshot.totals.costCents, 60);
    assert.equal(snapshot.reconciliation.balanced, true);
    assert.equal(snapshot.reconciliation.differenceCents, 0);
    assert.equal(snapshot.reconciliation.expectedCents, 60);
    assert.equal(snapshot.reconciliation.bySwarm.length, 3);
    for (const row of snapshot.reconciliation.bySwarm) {
      assert.equal(row.ledgerCents, 10, row.swarmId);
      assert.equal(row.reportedSpentCents, 10, row.swarmId);
      assert.equal(row.differenceCents, 0, row.swarmId);
      assert.equal(row.balanced, true, row.swarmId);
    }
    assert.deepEqual(
      snapshot.reconciliation.byAvatar.map((row) => ({
        avatarId: row.avatarId,
        ledgerCents: row.ledgerCents,
        expectedCents: row.expectedCents,
        differenceCents: row.differenceCents,
        balanced: row.balanced,
      })),
      [
        {
          avatarId: fx.avatarA.id,
          ledgerCents: 45,
          expectedCents: 45,
          differenceCents: 0,
          balanced: true,
        },
        {
          avatarId: fx.avatarB.id,
          ledgerCents: 15,
          expectedCents: 15,
          differenceCents: 0,
          balanced: true,
        },
      ].sort((a, b) => a.avatarId.localeCompare(b.avatarId)),
    );

    assert.deepEqual(snapshot.usage, {
      avatars: 2,
      teams: 1,
      swarms: 3,
      steps: 3,
      runs: 3,
      spendCents: 60,
    });
    assert.deepEqual(snapshot.stopReasons, {
      active: 0,
      budget: 1,
      target_hit: 1,
      max_legs: 1,
      cancelled: 0,
      failed: 0,
      total: 3,
    });
    assert.deepEqual(snapshot.budgets, {
      capCents: 260,
      usedCents: 60,
      remainingCents: 210,
      uncapped: false,
      exceeded: true,
      utilization: 60 / 260,
      components: 5,
      cappedComponents: 4,
      uncappedComponents: 1,
    });

    const budgetSwarm = snapshot.swarms.find((swarm) => swarm.id === fx.relayBudget.id);
    assert.ok(budgetSwarm);
    assert.equal(budgetSwarm.status, "parked");
    assert.equal(budgetSwarm.stopReason, "budget");
    assert.deepEqual(budgetSwarm.budget, {
      capCents: 10,
      usedCents: 10,
      remainingCents: 0,
      uncapped: false,
      exceeded: true,
      utilization: 1,
    });
    assert.equal(budgetSwarm.costCents, 10);
    assert.equal(budgetSwarm.spentCents, 10);
    assert.equal(budgetSwarm.legsUsed, 1);
    assert.equal(budgetSwarm.maxLegs, 5);
    assert.deepEqual(budgetSwarm.stepStatuses, { promoted: 1 });
    assert.deepEqual(budgetSwarm.usage, { steps: 1, runs: 1, spendCents: 10 });
    assert.equal(budgetSwarm.name.includes("drg_live_swarm_secret"), false);
    assert.match(budgetSwarm.name, /\[REDACTED\]/);

    const targetSwarm = snapshot.swarms.find((swarm) => swarm.id === fx.relayTarget.id);
    assert.ok(targetSwarm);
    assert.equal(targetSwarm.status, "target_hit");
    assert.equal(targetSwarm.stopReason, "target_hit");
    assert.equal(targetSwarm.budget.exceeded, false);
    assert.equal(targetSwarm.budget.remainingCents, 90);

    const maxLegsSwarm = snapshot.swarms.find((swarm) => swarm.id === fx.relayMaxLegs.id);
    assert.ok(maxLegsSwarm);
    assert.equal(maxLegsSwarm.status, "completed");
    assert.equal(maxLegsSwarm.stopReason, "max_legs");
    assert.equal(maxLegsSwarm.budget.uncapped, true);
    assert.equal(maxLegsSwarm.budget.remainingCents, null);
    assert.equal(maxLegsSwarm.budget.exceeded, false);
    assert.deepEqual(maxLegsSwarm.stepStatuses, { rejected: 1 });

    const avatarA = snapshot.avatars.find((avatar) => avatar.id === fx.avatarA.id);
    assert.ok(avatarA);
    assert.equal(avatarA.directSpentCents, 25);
    assert.equal(avatarA.relaySpentCents, 20);
    assert.equal(avatarA.costCents, 45);
    assert.deepEqual(avatarA.budget, {
      capCents: 100,
      usedCents: 25,
      remainingCents: 75,
      uncapped: false,
      exceeded: false,
      utilization: 0.25,
    });
    assert.deepEqual(avatarA.usage, {
      directSpentCents: 25,
      relaySpentCents: 20,
      spendCents: 45,
      swarms: 2,
      steps: 2,
    });
    const avatarB = snapshot.avatars.find((avatar) => avatar.id === fx.avatarB.id);
    assert.ok(avatarB);
    assert.equal(avatarB.costCents, 15);
    assert.equal(avatarB.budget.remainingCents, 45);

    assert.equal(snapshot.teams.length, 1);
    const team = snapshot.teams[0];
    assert.ok(team);
    assert.equal(team.id, fx.team.id);
    assert.deepEqual(team.memberAvatarIds, [fx.avatarA.id, fx.avatarB.id]);
    assert.equal(team.swarmIds.length, 3);
    assert.equal(team.costCents, 60);
    assert.equal(team.budget.capCents, 260);
    assert.equal(team.budget.usedCents, 60);
    assert.equal(team.budget.remainingCents, 210);
    assert.equal(team.budget.exceeded, true);
    assert.equal(team.reconciliation.balanced, true);
    assert.equal(team.reconciliation.differenceCents, 0);
    assert.deepEqual(team.stopReasons, snapshot.stopReasons);
    assert.deepEqual(team.usage, { avatars: 2, swarms: 3, steps: 3, spendCents: 60 });

    assert.equal(snapshot.latency.samples, 3);
    assert.equal(snapshot.sla.samples, 3);
    assert.equal(snapshot.sla.status, "within");
    assert.ok(snapshot.latency.p95Ms !== null && snapshot.latency.p95Ms >= 0);
    assert.equal(snapshot.steps.length, 3);
    assert.equal(snapshot.stepsTruncated, false);
    for (const step of snapshot.steps) {
      assert.equal(step.kind, "relay_step");
      assert.equal(step.costCents, 10);
      assert.equal(step.runStatus, "succeeded");
      assert.equal(step.attempt, 1);
      assert.ok(step.latencyMs !== null && step.latencyMs >= 0);
      assert.equal(step.finishedAt !== null, true);
    }

    // No secret material or private prompt/instruction text in the snapshot.
    const raw = JSON.stringify(snapshot);
    for (const marker of [
      "sk-live-avatar-secret",
      "drg_live_avatar_secret",
      "sk-live-goal-secret",
      "drg_live_swarm_secret",
      "sk-live-probe",
      "hunter2-secret",
      "lease-secret-value",
      "run-secret-token-value",
      "runBearerSecret123456",
      "plain-token-value",
    ]) {
      assert.equal(raw.includes(marker), false, `snapshot leaked ${marker}`);
    }
    assert.equal(raw.includes("Work carefully with"), false, "avatar instructions are not exported");
    assert.equal(raw.includes("Improve the numeric artifact with token="), false, "goal prompt is not exported");
  });

  it("exports a redacted JSON audit bundle with the full reconciled ledger", async () => {

    const res = await api<SwarmObservabilityExport>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-observability/export?format=json`,
      { cookie: fx.admin.cookie },
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="dirgha-swarm-observability.json"',
    );
    const doc = res.body;
    assert.equal(doc.schemaVersion, SWARM_OBSERVABILITY_SCHEMA_VERSION);
    assert.equal(doc.workspaceId, fx.workspaceId);
    assert.deepEqual(doc.redaction, { applied: true });
    assert.equal(doc.snapshot.totals.costCents, 60);
    assert.equal(doc.snapshot.reconciliation.balanced, true);
    assert.equal(doc.snapshot.reconciliation.differenceCents, 0);

    assert.equal(doc.ledger.length, 5);
    assert.equal(doc.ledger.filter((entry) => entry.kind === "relay_step").length, 3);
    assert.equal(doc.ledger.filter((entry) => entry.kind === "avatar_usage").length, 2);
    assert.equal(doc.ledger.reduce((sum, entry) => sum + entry.costCents, 0), 60);
    assert.equal(doc.ledger.reduce((sum, entry) => sum + entry.costCents, 0), doc.snapshot.reconciliation.expectedCents);

    assert.equal(doc.audit.truncated, false);
    assert.equal(doc.audit.eventCount, doc.audit.events.length);
    const relayProbe = doc.audit.events.find(
      (event) => event.source === "relay_event" && event.kind === "audit_probe",
    );
    assert.ok(relayProbe, "relay audit probe exported");
    const relayProbeData = relayProbe.data as Record<string, unknown>;
    assert.equal("token" in relayProbeData, false);
    assert.equal("leaseToken" in relayProbeData, false);
    assert.equal("apiKey" in relayProbeData, false);
    assert.equal("password" in relayProbeData, false);
    assert.deepEqual(relayProbeData.nested, { safe: "ok" });
    assert.equal(JSON.stringify(relayProbeData).includes("rawSecret"), false);
    assert.equal(String(relayProbeData.note).includes("Bearer [REDACTED]"), true);

    const runProbe = doc.audit.events.find(
      (event) => event.source === "automation_run_event" && event.kind === "probe",
    );
    assert.ok(runProbe, "automation run audit probe exported");
    const runState = (runProbe.data as { state: Record<string, unknown> }).state;
    assert.equal(runState.ok, true);
    assert.equal("token" in runState, false);
    assert.match(String(runState.note), /Bearer \[REDACTED\]/);

    const raw = JSON.stringify(doc);
    for (const marker of [
      "sk-live-avatar-secret",
      "drg_live_avatar_secret",
      "sk-live-goal-secret",
      "drg_live_swarm_secret",
      "plain-token-value",
      "lease-secret-value",
      "sk-live-probe",
      "hunter2-secret",
      "drg_live_event",
      "run-secret-token-value",
      "runBearerSecret123456",
      "eyJhbGciOiJIUzI1NiJ9",
      EVAL_NUMBER,
    ]) {
      assert.equal(raw.includes(marker), false, `export leaked ${marker}`);
    }
    for (const key of ['"leaseToken"', '"hookTokenHash"', '"leaseTokenHash"', '"evaluatorCmd"', '"evaluatorArgs"', '"goalPrompt"', '"instructions"']) {
      assert.equal(raw.includes(key), false, `export leaked field ${key}`);
    }
  });

  it("exports a redacted CSV cost ledger and rejects unknown formats", async () => {

    const res = await api<string>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-observability/export?format=csv`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(res.status, 200, String(res.body));
    assert.match(res.headers.get("content-type") ?? "", /^text\/csv; charset=utf-8/);
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="dirgha-swarm-observability.csv"',
    );
    const lines = String(res.body)
      .split(/\r\n/)
      .filter((line) => line.length > 0);
    assert.equal(lines.length, 6, "header plus five ledger rows");
    const header = (lines[0] as string).split(",");
    const costIndex = header.indexOf("costCents");
    const kindIndex = header.indexOf("kind");
    const nameIndex = header.indexOf("swarmName");
    assert.ok(costIndex >= 0 && kindIndex >= 0 && nameIndex >= 0);
    let costTotal = 0;
    const kinds = new Set<string>();
    for (const line of lines.slice(1)) {
      const cells = line.split(",");
      costTotal += Number(cells[costIndex]);
      kinds.add(cells[kindIndex] as string);
    }
    assert.equal(costTotal, 60);
    assert.deepEqual([...kinds].sort(), ["avatar_usage", "relay_step"]);

    const csv = String(res.body);
    for (const marker of [
      "sk-live-avatar-secret",
      "drg_live_avatar_secret",
      "sk-live-goal-secret",
      "drg_live_swarm_secret",
      "sk-live-probe",
      "hunter2-secret",
      "lease-secret-value",
      "run-secret-token-value",
      EVAL_NUMBER,
    ]) {
      assert.equal(csv.includes(marker), false, `CSV leaked ${marker}`);
    }
    assert.equal(csv.includes("Work carefully with"), false);
    assert.match(csv, /\[REDACTED\]/);

    const bad = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-observability/export?format=xml`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(bad.status, 400);
  });

  it("enforces RBAC, authentication and workspace scoping", async () => {

    const unauth = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-observability`,
    );
    assert.equal(unauth.status, 401);

    const viewerSnapshot = await api<SwarmObservabilitySnapshot>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-observability`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(viewerSnapshot.status, 200);
    assert.equal(viewerSnapshot.body.workspaceId, fx.workspaceId);

    const viewerExport = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-observability/export?format=json`,
      { cookie: fx.viewer.cookie },
    );
    assert.equal(viewerExport.status, 403);

    const outsiderSnapshot = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-observability`,
      { cookie: fx.outsider.cookie },
    );
    assert.equal(outsiderSnapshot.status, 403);
    const outsiderExport = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-observability/export?format=csv`,
      { cookie: fx.outsider.cookie },
    );
    assert.equal(outsiderExport.status, 403);

    const crossSnapshot = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-observability`,
      { cookie: fx.otherOwner.cookie },
    );
    assert.equal(crossSnapshot.status, 403);

    const otherSnapshot = await api<SwarmObservabilitySnapshot>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatar-observability`,
      { cookie: fx.otherOwner.cookie },
    );
    assert.equal(otherSnapshot.status, 200);
    assert.equal(otherSnapshot.body.workspaceId, fx.otherWorkspaceId);
    assert.equal(otherSnapshot.body.totals.costCents, 0);
    assert.equal(otherSnapshot.body.reconciliation.balanced, true);
    assert.deepEqual(otherSnapshot.body.swarms, []);
    assert.deepEqual(otherSnapshot.body.teams, []);
    assert.deepEqual(otherSnapshot.body.avatars, []);

    const otherExport = await api<SwarmObservabilityExport>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.otherWorkspaceId}/avatar-observability/export?format=json`,
      { cookie: fx.otherOwner.cookie },
    );
    assert.equal(otherExport.status, 200);
    assert.equal(otherExport.body.ledger.length, 0);
    assert.equal(otherExport.body.snapshot.totals.costCents, 0);
  });
});
