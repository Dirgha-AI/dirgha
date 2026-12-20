/**
 * Priority, weighted fairness, per-workspace concurrency caps, capability
 * matching and starvation protection for the durable automation-run scheduler.
 * Uses a deterministic fake clock and the real SQLite store / HTTP app.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, mintTokenOrFail, registerUser, type AuthSession } from "./auth-helpers.ts";
import { newId } from "../src/lib/crypto.ts";
import {
  cancelAutomationRun,
  claimAutomationRun,
  claimFairAutomationRun,
  completeAutomationRun,
  createAutomation,
  createAutomationRun,
  listAutomationRunEvents,
} from "../src/automations/store.ts";
import {
  PRIORITY_HIGH,
  PRIORITY_LOW,
  PRIORITY_NORMAL,
  STARVATION_STREAK_LIMIT,
  effectivePriority,
  schedulerSettings,
  updateSchedulerSettings,
} from "../src/automations/scheduler.ts";
import { DurableRunner, HttpRunnerApi } from "../src/runner/worker.ts";
import { MockExecutor } from "../src/runner/executors.ts";
import { parseArgs } from "../src/runner/cli.ts";

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "scheduler@example.com");
  const workspace = await createWorkspace(server, owner, "Scheduler");
  return { server, owner, workspaceId: workspace.id };
}

async function createAutomationViaApi(
  fx: Fixture,
  body: Record<string, unknown> = { name: "Scheduled", prompt: "Do work", triggerType: "interval", schedule: "60" },
): Promise<string> {
  const created = await api<{ automation: { id: string } }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations`,
    { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.automation.id;
}

async function queueRunViaApi(
  fx: Fixture,
  automationId: string,
  body?: Record<string, unknown>,
): Promise<{ id: string; workspaceId: string; priority: number; requiredCapabilities: string[] }> {
  const queued = await api<{ run: { id: string; workspaceId: string; priority: number; requiredCapabilities: string[] } }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations/${automationId}/run`,
    { ...(body ? { body } : {}), cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  return queued.body.run;
}

function queueStoreRun(
  fx: Fixture,
  workspaceId: string,
  automationId: string,
  createdAt: string,
  options: { priority?: number; requiredCapabilities?: string[] } = {},
): string {
  const id = newId("arun");
  createAutomationRun(fx.server.repo, {
    id,
    automationId,
    workspaceId,
    status: "queued",
    trigger: "manual",
    runId: null,
    createdAt,
    ...options,
  });
  return id;
}

describe("weighted fair scheduling", () => {
  it("gives three backlogged tenants slots in proportion to weights within ±5%", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const repo = fx.server.repo;

    const tenants: Array<{ workspaceId: string; automationId: string; weight: number }> = [];
    for (const weight of [1, 2, 3]) {
      const workspace = await createWorkspace(fx.server, fx.owner, `Tenant ${weight}`);
      const automation = createAutomation(repo, {
        id: newId("auto"),
        workspaceId: workspace.id,
        name: `Tenant ${weight} routine`,
        prompt: "work",
        triggerType: "interval",
        schedule: "60",
        timezone: null,
        hookTokenHash: null,
        createdBy: fx.owner.user.id,
        createdAt: "2030-01-01T00:00:00.000Z",
        nextRunAt: null,
      });
      updateSchedulerSettings(repo, workspace.id, { weight, nowIso: "2030-01-01T00:00:00.000Z" });
      tenants.push({ workspaceId: workspace.id, automationId: automation.id, weight });
    }

    const t0 = Date.parse("2030-01-01T00:00:00.000Z");
    for (const tenant of tenants) {
      for (let index = 0; index < 160; index += 1) {
        queueStoreRun(fx, tenant.workspaceId, tenant.automationId, new Date(t0).toISOString(), {
          priority: PRIORITY_NORMAL,
        });
      }
    }

    const workspaceIds = tenants.map((tenant) => tenant.workspaceId);
    const counts = new Map<string, number>(workspaceIds.map((id) => [id, 0]));
    const totalSlots = 300;
    let nowMs = t0;

    for (let slot = 0; slot < totalSlots; slot += 1) {
      const nowIso = new Date(nowMs).toISOString();
      const claimed = claimFairAutomationRun(repo, workspaceIds, {
        owner: "fair-sim",
        leaseMs: 60_000,
        nowIso,
      });
      assert.ok(claimed, `slot ${slot} must claim a run`);
      counts.set(claimed.run.workspaceId, (counts.get(claimed.run.workspaceId) ?? 0) + 1);
      completeAutomationRun(repo, claimed.run.workspaceId, claimed.run.id, {
        leaseToken: claimed.leaseToken,
        status: "succeeded",
        nowIso,
      });
      nowMs += 1_000;
    }

    const totalWeight = tenants.reduce((sum, tenant) => sum + tenant.weight, 0);
    for (const tenant of tenants) {
      const expected = (totalSlots * tenant.weight) / totalWeight;
      const actual = counts.get(tenant.workspaceId) ?? 0;
      const tolerance = expected * 0.05;
      assert.ok(
        Math.abs(actual - expected) <= tolerance,
        `weight ${tenant.weight}: expected ${expected} ± ${tolerance}, got ${actual}`,
      );
      assert.ok(actual > 0, `weight ${tenant.weight} must not be starved`);
    }

    // Scheduler settings stay intact after runtime updates.
    assert.equal(schedulerSettings(repo, tenants[2]!.workspaceId).weight, 3);
  });
});

describe("priority and cancellation", () => {
  it("claims high-priority queued work before low priority, workspace and cross-workspace", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const automationId = await createAutomationViaApi(fx);
    const low = await queueRunViaApi(fx, automationId, { priority: PRIORITY_LOW });
    const normal = await queueRunViaApi(fx, automationId, { priority: PRIORITY_NORMAL });
    const high = await queueRunViaApi(fx, automationId, { priority: PRIORITY_HIGH });
    assert.equal(low.priority, PRIORITY_LOW);
    assert.equal(high.priority, PRIORITY_HIGH);

    const claimPath = `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`;
    const first = await api<{ run: { id: string } | null }>(fx.server.baseUrl, "POST", claimPath, {
      body: { owner: "priority-worker" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.run?.id, high.id, "high priority is claimed first");

    const second = await api<{ run: { id: string } | null }>(fx.server.baseUrl, "POST", claimPath, {
      body: { owner: "priority-worker" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(second.body.run?.id, normal.id, "normal priority precedes low");

    // Cross-workspace fair claim also respects priority across tenants.
    const other = await createWorkspace(fx.server, fx.owner, "Other tenant");
    const otherAutomation = createAutomation(fx.server.repo, {
      id: newId("auto"),
      workspaceId: other.id,
      name: "Other",
      prompt: "work",
      triggerType: "interval",
      schedule: "60",
      timezone: null,
      hookTokenHash: null,
      createdBy: fx.owner.user.id,
      createdAt: new Date().toISOString(),
      nextRunAt: null,
    });
    const lowOther = queueStoreRun(fx, fx.workspaceId, automationId, new Date().toISOString(), {
      priority: PRIORITY_LOW,
    });
    const highOther = queueStoreRun(fx, other.id, otherAutomation.id, new Date().toISOString(), {
      priority: PRIORITY_HIGH,
    });

    const global = await api<{ run: { id: string; workspaceId: string } | null }>(
      fx.server.baseUrl,
      "POST",
      "/api/v1/automation-runs/claim",
      { body: { owner: "global-worker" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(global.status, 200, JSON.stringify(global.body));
    assert.equal(global.body.run?.id, highOther, "global claim picks the highest priority run");
    assert.equal(global.body.run?.workspaceId, other.id);

    const globalNext = await api<{ run: { id: string } | null }>(
      fx.server.baseUrl,
      "POST",
      "/api/v1/automation-runs/claim",
      { body: { owner: "global-worker" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    // The original low run and the other low run are both eligible; either is fine,
    // but neither may be the already-claimed high run.
    assert.ok(globalNext.body.run);
    assert.notEqual(globalNext.body.run?.id, highOther);
    assert.ok([low.id, lowOther].includes(globalNext.body.run?.id as string));
  });

  it("cancels queued low-priority work and skips it on claim", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const automationId = await createAutomationViaApi(fx);
    const low = await queueRunViaApi(fx, automationId, { priority: PRIORITY_LOW });
    const high = await queueRunViaApi(fx, automationId, { priority: PRIORITY_HIGH });

    const cancelled = await api<{ run: { status: string; error: string | null } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${low.id}/cancel`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.run.status, "cancelled");
    assert.equal(cancelled.body.run.error, "cancelled");

    const events = listAutomationRunEvents(fx.server.repo, fx.workspaceId, low.id);
    assert.deepEqual(events.map((event) => event.kind), ["cancelled"]);

    const claimed = await api<{ run: { id: string } | null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
      { body: { owner: "cancel-worker" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(claimed.body.run?.id, high.id);
    const none = await api<{ run: null }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
      { body: { owner: "cancel-worker" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(none.body.run, null, "cancelled low-priority work is never claimed");
  });
});

describe("capability matching", () => {
  it("matches runner-declared capabilities to required job capabilities over HTTP", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const gpuAutomation = await createAutomationViaApi(fx, {
      name: "GPU routine",
      prompt: "Use a GPU",
      triggerType: "interval",
      schedule: "60",
      requiredCapabilities: ["gpu", "python"],
    });
    const plainAutomation = await createAutomationViaApi(fx);
    const gpuRun = await queueRunViaApi(fx, gpuAutomation);
    const plainRun = await queueRunViaApi(fx, plainAutomation);
    assert.deepEqual(gpuRun.requiredCapabilities, ["gpu", "python"]);
    assert.deepEqual(plainRun.requiredCapabilities, []);

    const cpuRunner = await api<{ runner: { id: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/runners/register`,
      {
        body: { name: "cpu-runner", capabilities: ["cpu"] },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(cpuRunner.status, 201);
    const gpuRunner = await api<{ runner: { id: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/runners/register`,
      {
        body: { name: "gpu-runner", capabilities: ["gpu", "python", "cpu"] },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(gpuRunner.status, 201);

    const claimPath = `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`;
    const cpuClaim = await api<{ run: { id: string } | null }>(fx.server.baseUrl, "POST", claimPath, {
      body: { owner: "cpu-runner", runnerId: cpuRunner.body.runner.id },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(cpuClaim.status, 200, JSON.stringify(cpuClaim.body));
    assert.equal(cpuClaim.body.run?.id, plainRun.id, "a cpu runner cannot claim a gpu job");

    const gpuClaim = await api<{ run: { id: string } | null }>(fx.server.baseUrl, "POST", claimPath, {
      body: { owner: "gpu-runner", capabilities: ["gpu", "python"] },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(gpuClaim.status, 200, JSON.stringify(gpuClaim.body));
    assert.equal(gpuClaim.body.run?.id, gpuRun.id, "declared capabilities match the required set");

    const unmatched = await api<{ run: null }>(fx.server.baseUrl, "POST", claimPath, {
      body: { owner: "cpu-runner", capabilities: ["cpu"] },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(unmatched.body.run, null);
  });

  it("worker declares configured capabilities and only claims matching work", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const automationId = await createAutomationViaApi(fx, {
      name: "Capability routine",
      prompt: "work",
      triggerType: "interval",
      schedule: "60",
      requiredCapabilities: ["gpu"],
    });
    const queued = await queueRunViaApi(fx, automationId);
    const token = (await mintTokenOrFail(fx.server, fx.owner, fx.workspaceId, "runner-token", "approver")).token;
    const apiClient = new HttpRunnerApi({ baseUrl: fx.server.baseUrl, workspaceId: fx.workspaceId, token });
    const executor = new MockExecutor(async () => ({ status: "succeeded", output: "ok" }));

    const cpuRunner = new DurableRunner(
      apiClient,
      executor,
      {
        baseUrl: fx.server.baseUrl,
        workspaceId: fx.workspaceId,
        owner: "worker-cpu",
        autoRegister: true,
        capabilities: ["cpu"],
      },
    );
    assert.deepEqual(await cpuRunner.runOnce(), { outcome: "idle" }, "cpu worker must not claim gpu work");

    const gpuRunner = new DurableRunner(
      apiClient,
      executor,
      {
        baseUrl: fx.server.baseUrl,
        workspaceId: fx.workspaceId,
        owner: "worker-gpu",
        autoRegister: true,
        capabilities: ["gpu", "python"],
      },
    );
    const outcome = await gpuRunner.runOnce();
    assert.equal(outcome.outcome, "succeeded");
    assert.equal(outcome.runId, queued.id);

    const parsedFlag = parseArgs(["--workspace", "ws_1", "--capabilities", "gpu,python"], {});
    assert.deepEqual(parsedFlag.capabilities, ["gpu", "python"]);
    const parsedEnv = parseArgs(["--workspace", "ws_1"], { DIRGHA_RUNNER_CAPABILITIES: '["gpu"]' });
    assert.deepEqual(parsedEnv.capabilities, ["gpu"]);
  });
});

describe("per-workspace concurrency caps and settings", () => {
  it("enforces the configured cap and exposes scheduler settings over HTTP", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const base = fx.server.baseUrl;
    const automationId = await createAutomationViaApi(fx);
    const firstQueued = await queueRunViaApi(fx, automationId);
    const secondQueued = await queueRunViaApi(fx, automationId);

    const schedulerPath = `/api/v1/workspaces/${fx.workspaceId}/scheduler`;
    const initial = await api<{ settings: { weight: number; maxConcurrentRuns: number } }>(
      base,
      "GET",
      schedulerPath,
      { cookie: fx.owner.cookie },
    );
    assert.equal(initial.status, 200);
    assert.equal(initial.body.settings.weight, 1);
    assert.equal(initial.body.settings.maxConcurrentRuns, 0, "default cap is unlimited");

    const updated = await api<{ settings: { weight: number; maxConcurrentRuns: number } }>(base, "PUT", schedulerPath, {
      body: { weight: 2, maxConcurrentRuns: 1 },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.settings.weight, 2);
    assert.equal(updated.body.settings.maxConcurrentRuns, 1);

    const bad = await api(base, "PUT", schedulerPath, {
      body: { weight: 0 },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(bad.status, 400);

    const claimPath = `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`;
    const first = await api<{ run: { id: string } | null; leaseToken?: string }>(base, "POST", claimPath, {
      body: { owner: "cap-worker" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(first.body.run?.id, firstQueued.id);

    const blocked = await api<{ run: null }>(base, "POST", claimPath, {
      body: { owner: "cap-worker" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(blocked.body.run, null, "cap 1 blocks a second concurrent claim");

    const completed = await api(
      base,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${firstQueued.id}/complete`,
      {
        body: { leaseToken: first.body.leaseToken, status: "succeeded" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(completed.status, 200, JSON.stringify(completed.body));

    const second = await api<{ run: { id: string } | null }>(base, "POST", claimPath, {
      body: { owner: "cap-worker" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(second.body.run?.id, secondQueued.id, "completing a run frees a slot");

    // Global claim skips a capped workspace and picks another tenant's work.
    const other = await createWorkspace(fx.server, fx.owner, "Other capped");
    const otherAutomation = createAutomation(fx.server.repo, {
      id: newId("auto"),
      workspaceId: other.id,
      name: "Other",
      prompt: "work",
      triggerType: "interval",
      schedule: "60",
      timezone: null,
      hookTokenHash: null,
      createdBy: fx.owner.user.id,
      createdAt: new Date().toISOString(),
      nextRunAt: null,
    });
    const otherRun = queueStoreRun(fx, other.id, otherAutomation.id, new Date().toISOString());
    // Second run in fx.workspaceId is currently running, so cap=1 is full.
    const global = await api<{ run: { id: string; workspaceId: string } | null }>(
      base,
      "POST",
      "/api/v1/automation-runs/claim",
      { body: { owner: "global-cap" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(global.status, 200, JSON.stringify(global.body));
    assert.equal(global.body.run?.id, otherRun);
    assert.equal(global.body.run?.workspaceId, other.id);
  });
});

describe("starvation protection", () => {
  it("promotes a waiting low-priority run after a bounded high-priority streak", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const repo = fx.server.repo;
    const automationId = await createAutomationViaApi(fx);
    const t0 = Date.parse("2030-01-01T00:00:00.000Z");
    const low = queueStoreRun(fx, fx.workspaceId, automationId, new Date(t0).toISOString(), {
      priority: PRIORITY_LOW,
    });
    const highIds: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      highIds.push(
        queueStoreRun(fx, fx.workspaceId, automationId, new Date(t0 + 1_000).toISOString(), {
          priority: PRIORITY_HIGH,
        }),
      );
    }

    let nowMs = t0 + 2_000;
    const claimedOrder: string[] = [];
    for (let slot = 0; slot < STARVATION_STREAK_LIMIT + 1; slot += 1) {
      const nowIso = new Date(nowMs).toISOString();
      const claimed = claimAutomationRun(repo, fx.workspaceId, {
        owner: "starve-worker",
        leaseMs: 60_000,
        nowIso,
      });
      assert.ok(claimed, `slot ${slot} must claim a run`);
      claimedOrder.push(claimed.run.id);
      completeAutomationRun(repo, fx.workspaceId, claimed.run.id, {
        leaseToken: claimed.leaseToken,
        status: "succeeded",
        nowIso,
      });
      nowMs += 1_000;
    }

    for (let index = 0; index < STARVATION_STREAK_LIMIT; index += 1) {
      assert.ok(highIds.includes(claimedOrder[index] as string), `slot ${index} should be high priority`);
    }
    assert.equal(
      claimedOrder[STARVATION_STREAK_LIMIT],
      low,
      "the waiting low-priority run wins a slot once the streak limit is reached",
    );
  });

  it("ages a waiting low-priority run one level per interval up to max", () => {
    const t0 = "2030-01-01T00:00:00.000Z";
    const base = Date.parse(t0);
    assert.equal(effectivePriority(PRIORITY_LOW, t0, base), PRIORITY_LOW);
    assert.equal(effectivePriority(PRIORITY_LOW, t0, base + 60_000), 1);
    assert.equal(effectivePriority(PRIORITY_LOW, t0, base + 180_000), 3);
    assert.equal(effectivePriority(PRIORITY_LOW, t0, base + 600_000), 3);
  });

  it("cancelAutomationRun marks a running run cancelled without faking preemption", async (t) => {
    const fx = await fixture();
    t.after(() => fx.server.close());
    const automationId = await createAutomationViaApi(fx);
    const queued = await queueRunViaApi(fx, automationId);
    const nowIso = new Date().toISOString();
    const claimed = claimAutomationRun(fx.server.repo, fx.workspaceId, {
      owner: "running-worker",
      leaseMs: 60_000,
      nowIso,
    });
    assert.ok(claimed);
    assert.equal(claimed.run.id, queued.id);
    const cancelled = cancelAutomationRun(fx.server.repo, fx.workspaceId, queued.id, { nowIso });
    assert.equal(cancelled.run.status, "cancelled");
  });
});
