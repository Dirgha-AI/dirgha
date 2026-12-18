/**
 * Workspace automations: schedule vectors, CRUD + RBAC, manual and webhook
 * runs, workspace isolation, and the due-run scheduler transition.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { addMemberOrFail, createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";
import { nextRunAt, validateSchedule } from "../src/automations/schedule.ts";
import {
  runDueAutomations,
  startAutomationScheduler,
  stopAutomationScheduler,
} from "../src/automations/store.ts";
import type { AppContext } from "../src/http/context.ts";
import { Router } from "../src/http/router.ts";

interface AutomationDto {
  id: string;
  workspaceId: string;
  name: string;
  prompt: string;
  triggerType: string;
  schedule: string | null;
  timezone: string | null;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
}

interface AutomationRunDto {
  id: string;
  automationId: string;
  workspaceId: string;
  status: string;
  trigger: string;
  runId: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Automations");
  return { server, owner, workspaceId: workspace.id };
}

function appContext(server: TestServer, now: Date): AppContext {
  return {
    config: server.config,
    repo: server.repo,
    events: server.events,
    router: new Router(),
    now: () => now,
  };
}

async function createAutomationViaApi(
  fx: Fixture,
  body: Record<string, unknown>,
): Promise<{ automation: AutomationDto; hookToken?: string }> {
  const created = await api<{ automation: AutomationDto; hookToken?: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations`,
    { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(created.status, 201, `create returned ${created.status}: ${JSON.stringify(created.body)}`);
  return created.body;
}

describe("schedule parser", () => {
  it("accepts interval minutes in 5..10080 and rejects everything else", () => {
    for (const good of ["5", "60", "1440", "10080"]) {
      assert.doesNotThrow(() => validateSchedule("interval", good), `expected ${good} to be valid`);
    }
    for (const bad of ["4", "10081", "0", "-5", "5.5", "abc", "", undefined]) {
      assert.throws(() => validateSchedule("interval", bad as string), `expected ${String(bad)} to be rejected`);
    }
  });

  it("accepts standard cron forms and rejects malformed or out-of-range fields", () => {
    for (const good of ["* * * * *", "*/15 0-6 1,15 * 1-5", "0 9 * * 1", "5-10/2 * * * *", "59 23 31 12 6"]) {
      assert.doesNotThrow(() => validateSchedule("cron", good), `expected ${good} to be valid`);
    }
    for (const bad of [
      "* * * *",
      "* * * * * *",
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * * 13 *",
      "* * * * 7",
      "*/0 * * * *",
      "5/10 * * * *",
      "1-0 * * * *",
      "abc * * * *",
    ]) {
      assert.throws(() => validateSchedule("cron", bad), `expected ${bad} to be rejected`);
    }
  });

  it("computes the next run for intervals, cron and webhooks", () => {
    const from = new Date(2026, 0, 5, 10, 7, 30);
    assert.deepEqual(nextRunAt("interval", "15", from), new Date(from.getTime() + 15 * 60_000));
    assert.equal(nextRunAt("webhook", null, from), null);

    assert.deepEqual(nextRunAt("cron", "*/15 * * * *", from), new Date(2026, 0, 5, 10, 15));
    assert.deepEqual(nextRunAt("cron", "0 9 * * *", new Date(2026, 0, 5, 10, 0)), new Date(2026, 0, 6, 9, 0));
    // February 31 never exists: the bounded search gives up rather than spins.
    assert.equal(nextRunAt("cron", "0 0 31 2 *", from), null);
  });
});

describe("automations CRUD", () => {
  it("creates, lists, reads, patches and deletes an automation", async () => {
    const fx = await fixture();
    const { automation } = await createAutomationViaApi(fx, {
      name: "Nightly triage",
      prompt: "Triage new issues",
      triggerType: "interval",
      schedule: "60",
      timezone: "Asia/Kolkata",
    });
    assert.equal(automation.triggerType, "interval");
    assert.equal(automation.enabled, true);
    assert.equal(automation.timezone, "Asia/Kolkata");
    assert.ok(automation.nextRunAt, "an enabled interval automation has a next run");

    const listed = await api<{ automations: AutomationDto[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/automations`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.automations.length, 1);
    assert.equal(listed.body.automations[0]?.id, automation.id);

    const detail = await api<{ automation: AutomationDto; runs: AutomationRunDto[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.runs, []);

    const paused = await api<{ automation: AutomationDto }>(
      fx.server.baseUrl,
      "PATCH",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
      { body: { enabled: false }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(paused.status, 200);
    assert.equal(paused.body.automation.enabled, false);
    assert.equal(paused.body.automation.nextRunAt, null);

    const resumed = await api<{ automation: AutomationDto }>(
      fx.server.baseUrl,
      "PATCH",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
      { body: { enabled: true, schedule: "5" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(resumed.body.automation.schedule, "5");
    assert.ok(resumed.body.automation.nextRunAt);

    const deleted = await api(
      fx.server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(deleted.status, 204);

    const gone = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(gone.status, 404);

    await fx.server.close();
  });

  it("validates input, refuses viewers, and requires CSRF", async () => {
    const fx = await fixture();
    const viewer = await registerUser(fx.server, "viewer@example.com");
    await addMemberOrFail(fx.server, fx.owner, fx.workspaceId, viewer.user.email, "viewer");

    const badCron = await api<{ error: { message: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automations`,
      {
        body: { name: "Bad", prompt: "x", triggerType: "cron", schedule: "61 * * * *" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(badCron.status, 400);
    assert.match(badCron.body.error.message, /minute/i);

    const shortInterval = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automations`,
      {
        body: { name: "Too often", prompt: "x", triggerType: "interval", schedule: "4" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(shortInterval.status, 400);

    const missingName = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automations`,
      { body: { prompt: "x", triggerType: "webhook" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(missingName.status, 400);

    const viewerCreate = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automations`,
      {
        body: { name: "Viewer", prompt: "x", triggerType: "webhook" },
        cookie: viewer.cookie,
        csrf: viewer.csrfToken,
      },
    );
    assert.equal(viewerCreate.status, 403);

    const viewerList = await api(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/automations`,
      { cookie: viewer.cookie },
    );
    assert.equal(viewerList.status, 200);

    const noCsrf = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automations`,
      {
        body: { name: "No CSRF", prompt: "x", triggerType: "webhook" },
        cookie: fx.owner.cookie,
      },
    );
    assert.equal(noCsrf.status, 403);

    await fx.server.close();
  });

  it("caps a workspace at 200 automations", async () => {
    const fx = await fixture();
    const insert = fx.server.repo.db.prepare(
      `INSERT INTO automations
         (id, workspace_id, name, prompt, trigger_type, schedule, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'interval', '60', 1, ?, ?, ?)`,
    );
    const at = new Date().toISOString();
    fx.server.repo.transaction(() => {
      for (let index = 0; index < 200; index += 1) {
        insert.run(`auto_seed_${index}`, fx.workspaceId, `Seed ${index}`, "Seed prompt", fx.owner.user.id, at, at);
      }
    });

    const refused = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automations`,
      {
        body: { name: "One too many", prompt: "x", triggerType: "webhook" },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(refused.status, 400);

    await fx.server.close();
  });
});

describe("automation runs", () => {
  it("queues a manual run and lists it from both run endpoints", async () => {
    const fx = await fixture();
    const { automation } = await createAutomationViaApi(fx, {
      name: "Manual",
      prompt: "Do the thing",
      triggerType: "interval",
      schedule: "60",
    });

    const queued = await api<{ run: AutomationRunDto }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}/run`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(queued.status, 202);
    assert.equal(queued.body.run.status, "queued");
    assert.equal(queued.body.run.trigger, "manual");
    assert.equal(typeof queued.body.run.runId, "string");

    const runs = await api<{ runs: AutomationRunDto[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}/runs`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(runs.status, 200);
    assert.equal(runs.body.runs.length, 1);
    assert.equal(runs.body.runs[0]?.id, queued.body.run.id);

    const detail = await api<{ runs: AutomationRunDto[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(detail.body.runs.length, 1);

    await fx.server.close();
  });

  it("authenticates the webhook token and hides it after creation", async () => {
    const fx = await fixture();
    const { automation, hookToken } = await createAutomationViaApi(fx, {
      name: "Webhook",
      prompt: "On hook",
      triggerType: "webhook",
    });
    assert.equal(typeof hookToken, "string");

    const detail = await api<{ automation: AutomationDto & { hookToken?: string; hookTokenHash?: string } }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(detail.body.automation.hookToken, undefined);
    assert.equal(detail.body.automation.hookTokenHash, undefined);

    const accepted = await api<{ run: AutomationRunDto }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/automations/${automation.id}/hook`,
      { headers: { "x-dirgha-hook-token": hookToken as string } },
    );
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body.run.trigger, "webhook");
    assert.equal(accepted.body.run.status, "queued");

    const wrong = await api(fx.server.baseUrl, "POST", `/api/v1/automations/${automation.id}/hook`, {
      headers: { "x-dirgha-hook-token": "not-the-token" },
    });
    assert.equal(wrong.status, 401);

    const missing = await api(fx.server.baseUrl, "POST", `/api/v1/automations/${automation.id}/hook`);
    assert.equal(missing.status, 401);

    const unknown = await api(fx.server.baseUrl, "POST", "/api/v1/automations/auto_missing/hook", {
      headers: { "x-dirgha-hook-token": hookToken as string },
    });
    assert.equal(unknown.status, 404);

    const interval = await createAutomationViaApi(fx, {
      name: "No hook",
      prompt: "x",
      triggerType: "interval",
      schedule: "60",
    });
    const notWebhook = await api(fx.server.baseUrl, "POST", `/api/v1/automations/${interval.automation.id}/hook`, {
      headers: { "x-dirgha-hook-token": hookToken as string },
    });
    assert.equal(notWebhook.status, 404);

    await fx.server.close();
  });

  it("runs a due automation exactly once and advances its clock", async () => {
    const fx = await fixture();
    const { automation } = await createAutomationViaApi(fx, {
      name: "Due",
      prompt: "x",
      triggerType: "interval",
      schedule: "5",
    });
    const now = new Date();
    fx.server.repo.db
      .prepare("UPDATE automations SET next_run_at = ? WHERE id = ?")
      .run(new Date(now.getTime() - 60_000).toISOString(), automation.id);

    const ctx = appContext(fx.server, now);
    assert.equal(runDueAutomations(ctx, now), 1);
    assert.equal(runDueAutomations(ctx, now), 0, "the same due time must not queue twice");

    const runs = fx.server.repo.db
      .prepare('SELECT COUNT(*) AS total, MIN("trigger") AS trigger FROM automation_runs WHERE automation_id = ?')
      .get(automation.id) as { total: number; trigger: string };
    assert.equal(runs.total, 1);
    assert.equal(runs.trigger, "schedule");

    const row = fx.server.repo.db
      .prepare("SELECT last_run_at, next_run_at FROM automations WHERE id = ?")
      .get(automation.id) as { last_run_at: string | null; next_run_at: string | null };
    assert.ok(row.last_run_at);
    assert.ok(row.next_run_at && row.next_run_at > now.toISOString());

    await fx.server.close();
  });

  it("starts the timer only when enabled and stops it idempotently", async () => {
    const fx = await fixture();
    const ctx = appContext(fx.server, new Date());
    const previous = process.env.DIRGHA_AUTOMATIONS_ENABLED;
    try {
      delete process.env.DIRGHA_AUTOMATIONS_ENABLED;
      assert.equal(startAutomationScheduler(ctx), null);

      process.env.DIRGHA_AUTOMATIONS_ENABLED = "1";
      const scheduler = startAutomationScheduler(ctx);
      assert.ok(scheduler);
      assert.equal(scheduler?.intervalMs, 60_000);
      scheduler?.stop();
      stopAutomationScheduler();
      stopAutomationScheduler();
    } finally {
      if (previous === undefined) delete process.env.DIRGHA_AUTOMATIONS_ENABLED;
      else process.env.DIRGHA_AUTOMATIONS_ENABLED = previous;
      stopAutomationScheduler();
      await fx.server.close();
    }
  });
});

describe("workspace isolation", () => {
  it("answers 404 for an automation in another workspace", async () => {
    const fx = await fixture();
    const { automation } = await createAutomationViaApi(fx, {
      name: "Private",
      prompt: "x",
      triggerType: "interval",
      schedule: "60",
    });
    const outsider = await registerUser(fx.server, "outsider@example.com");
    const other = await createWorkspace(fx.server, outsider, "Other");

    const calls: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "GET", path: `/api/v1/workspaces/${other.id}/automations/${automation.id}` },
      { method: "PATCH", path: `/api/v1/workspaces/${other.id}/automations/${automation.id}`, body: { name: "hijack" } },
      { method: "DELETE", path: `/api/v1/workspaces/${other.id}/automations/${automation.id}` },
      { method: "POST", path: `/api/v1/workspaces/${other.id}/automations/${automation.id}/run` },
      { method: "GET", path: `/api/v1/workspaces/${other.id}/automations/${automation.id}/runs` },
    ];
    for (const call of calls) {
      const result = await api(fx.server.baseUrl, call.method, call.path, {
        body: call.body,
        cookie: outsider.cookie,
        csrf: outsider.csrfToken,
      });
      assert.equal(result.status, 404, `${call.method} ${call.path} returned ${result.status}`);
    }

    const stillThere = await api<{ automation: AutomationDto }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/automations/${automation.id}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(stillThere.status, 200);
    assert.equal(stillThere.body.automation.name, "Private");

    await fx.server.close();
  });
});
