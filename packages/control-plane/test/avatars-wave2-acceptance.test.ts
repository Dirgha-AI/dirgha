/**
 * Avatars Wave 2 acceptance: the complete employee day over real HTTP.
 *
 * Template creation → team delegation → Avatar-bound routine → durable runner
 * registration + Avatar status + memory write-back → usage budget → human
 * approval applied to an Avatar → per-Avatar computer takeover → approval wait.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer } from "./support.ts";
import { createWorkspace, registerUser } from "./auth-helpers.ts";
import { DurableRunner, HttpRunnerApi } from "../src/runner/worker.ts";
import { MockExecutor } from "../src/runner/executors.ts";

interface AvatarDto {
  id: string;
  name: string;
  role: string;
  instructions: string;
  instructionsVersion: number;
  model: string;
  status: string;
  spentCents: number;
  budgetCents: number;
}

interface TemplateDto {
  id: string;
  name: string;
  role: string;
}

interface TeamDto {
  id: string;
}

interface AutomationDto {
  id: string;
  name: string;
  prompt: string;
  avatarId: string | null;
}

interface AutomationRunDto {
  id: string;
  status: string;
  attempt: number;
  error: string | null;
  nextAttemptAt: string | null;
  checkpointSeq: number;
}

interface AutomationRunEventDto {
  id: string;
  seq: number;
  kind: string;
  data: unknown;
}

interface MemoryDto {
  id: string;
  content: string;
  category: string;
}

interface RunnerDto {
  id: string;
  name: string;
  status: string;
  capabilities: string[];
  lastHeartbeatAt: string | null;
}

interface ComputerDto {
  id: string;
  label: string;
  kind: string;
  status: string;
  rootPath: string | null;
  takeoverBy: string | null;
  takeoverAt: string | null;
  lastSeenAt: string | null;
}

describe("Avatars Wave 2 acceptance", () => {
  it("runs a bound Avatar routine with registration, memory, approval apply, computers and waits", async (t) => {
    const server = await startTestServer();
    t.after(() => server.close());
    const owner = await registerUser(server, "owner-w2@example.com");
    const workspace = await createWorkspace(server, owner, "Avatar W2 Acceptance");
    const wid = workspace.id;
    const base = server.baseUrl;

    // ── Templates endpoint + create from template ─────────────────────────
    const templates = await api<{ templates: TemplateDto[] }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatar-templates`,
      { cookie: owner.cookie },
    );
    assert.equal(templates.status, 200);
    assert.ok(templates.body.templates.length >= 17);
    assert.ok(templates.body.templates.some((tpl) => tpl.id === "release-captain"));
    assert.ok(templates.body.templates.some((tpl) => tpl.id === "code-review-lead"));
    assert.ok(templates.body.templates.some((tpl) => tpl.id === "verification-engineer"));
    assert.ok(templates.body.templates.some((tpl) => tpl.id === "chief-of-staff"));

    const capRes = await api<{ avatar: AvatarDto }>(base, "POST", `/api/v1/workspaces/${wid}/avatars`, {
      body: { templateId: "release-captain", name: "Captain W2", model: "test/captain-w2" },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(capRes.status, 201, `captain create: ${capRes.status} ${JSON.stringify(capRes.body)}`);
    const captain = capRes.body.avatar;
    assert.equal(captain.instructionsVersion, 1);
    assert.match(captain.instructions, /approval/i);

    const engRes = await api<{ avatar: AvatarDto }>(base, "POST", `/api/v1/workspaces/${wid}/avatars`, {
      body: { templateId: "engineer", name: "Engineer W2", model: "test/engineer-w2", budgetCents: 50 },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(engRes.status, 201, `engineer create: ${engRes.status} ${JSON.stringify(engRes.body)}`);
    const engineer = engRes.body.avatar;
    assert.equal(engineer.budgetCents, 50);

    // ── Team + @mention delegation ───────────────────────────────────────
    const teamRes = await api<{ team: TeamDto }>(base, "POST", `/api/v1/workspaces/${wid}/avatar-teams`, {
      body: { name: "W2 Release Crew", leadAvatarId: captain.id },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(teamRes.status, 201);
    const team = teamRes.body.team;
    const member = await api(base, "POST", `/api/v1/workspaces/${wid}/avatar-teams/${team.id}/members`, {
      body: { avatarId: engineer.id },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(member.status, 201);
    const msg = await api<{ delegatedTasks: Array<{ id: string; avatarId: string }> }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}/messages`,
      {
        body: { content: "@Engineer W2 run the release gates" },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(msg.status, 201);
    assert.equal(msg.body.delegatedTasks.length, 1);
    assert.equal(msg.body.delegatedTasks[0]?.avatarId, engineer.id);

    // ── Automation bound to the Engineer Avatar ──────────────────────────
    const autoRes = await api<{ automation: AutomationDto }>(base, "POST", `/api/v1/workspaces/${wid}/automations`, {
      body: {
        name: "W2 release gate sweep",
        prompt: "Run every release gate and summarize status",
        triggerType: "webhook",
        avatarId: engineer.id,
      },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(autoRes.status, 201, `automation: ${autoRes.status} ${JSON.stringify(autoRes.body)}`);
    assert.equal(autoRes.body.automation.avatarId, engineer.id);
    const automation = autoRes.body.automation;

    const tokenRes = await api<{ token: string }>(base, "POST", `/api/v1/tokens`, {
      body: { workspaceId: wid, name: "w2-runner-token", role: "approver" },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(tokenRes.status, 201);
    const token = tokenRes.body.token;

    const queued = await api<{ run: AutomationRunDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/automations/${automation.id}/run`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(queued.status, 202);
    const runId = queued.body.run.id;

    const runnerApi = new HttpRunnerApi({ baseUrl: base, workspaceId: wid, token });
    const seen: Array<{ avatarId: string | null; instructions: string | null; prompt: string }> = [];
    const executor = new MockExecutor(async (input) => {
      seen.push({
        avatarId: input.avatar?.id ?? null,
        instructions: input.avatar?.instructions ?? null,
        prompt: input.automation?.prompt ?? "",
      });
      if (input.automation?.prompt.includes("needs approval")) {
        return {
          status: "failed",
          error: "waiting for human approval",
          errorClass: "approval_required",
          retryable: true,
          retryAfterMs: 60_000,
        };
      }
      await input.onCheckpoint({ step: "release-gates", at: "2026-12-19T00:00:00.000Z" });
      return { status: "succeeded", output: "all release gates green on 2026-12-19" };
    });
    const runner = new DurableRunner(runnerApi, executor, {
      baseUrl: base,
      workspaceId: wid,
      owner: "w2-acceptance-runner",
      leaseMs: 30_000,
      heartbeatIntervalMs: 100,
      pollIntervalMs: 5,
    });

    const outcome = await runner.runOnce();
    assert.equal(outcome.outcome, "succeeded");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.avatarId, engineer.id);
    assert.match(seen[0]?.instructions ?? "", /engineer/i);
    assert.match(seen[0]?.prompt ?? "", /release gate/i);

    // Runner registration + heartbeat visible in the registry (now idle)
    const runners = await api<{ runners: RunnerDto[] }>(base, "GET", `/api/v1/workspaces/${wid}/runners`, {
      cookie: owner.cookie,
    });
    assert.equal(runners.status, 200);
    const registered = runners.body.runners.find((r) => r.name === "w2-acceptance-runner");
    assert.ok(registered, "runner auto-registered");
    assert.equal(registered?.status, "online");
    assert.equal(registered?.lastHeartbeatAt !== null, true);
    assert.ok(Array.isArray(registered?.capabilities));

    // Avatar status back to idle and memory write-back recorded
    const engAfterRun = await api<{ avatar: AvatarDto }>(base, "GET", `/api/v1/workspaces/${wid}/avatars/${engineer.id}`, {
      cookie: owner.cookie,
    });
    assert.equal(engAfterRun.status, 200);
    assert.equal(engAfterRun.body.avatar.status, "idle");

    const memoriesRes = await api<{ memories: MemoryDto[]; count: number }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatars/${engineer.id}/memories`,
      { cookie: owner.cookie },
    );
    assert.equal(memoriesRes.status, 200);
    assert.ok(
      memoriesRes.body.memories.some(
        (m) => m.category === "fact" && m.content.includes("all release gates green on 2026-12-19"),
      ),
      "completed run output written back to Avatar memory",
    );

    // Event journal includes heartbeat, checkpoint and success
    const eventsRes = await api<{ run: AutomationRunDto; events: AutomationRunEventDto[] }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/automation-runs/${runId}/events`,
      { cookie: owner.cookie },
    );
    assert.equal(eventsRes.status, 200);
    assert.equal(eventsRes.body.run.status, "succeeded");
    const kinds = eventsRes.body.events.map((event) => event.kind);
    assert.ok(kinds.includes("claimed"));
    assert.ok(kinds.includes("heartbeat"));
    assert.ok(kinds.includes("checkpoint"));
    assert.ok(kinds.includes("succeeded"));

    // ── Usage metering and budget enforcement ─────────────────────────────
    const usage1 = await api<{ avatar: AvatarDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatars/${engineer.id}/usage`,
      { body: { cents: 25, note: "release sweep tokens" }, cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(usage1.status, 200, `usage1: ${usage1.status} ${JSON.stringify(usage1.body)}`);
    assert.equal(usage1.body.avatar.spentCents, 25);
    const usageTooMuch = await api(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatars/${engineer.id}/usage`,
      { body: { cents: 40, note: "over budget" }, cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(usageTooMuch.status, 409);
    const engAfterUsage = await api<{ avatar: AvatarDto }>(base, "GET", `/api/v1/workspaces/${wid}/avatars/${engineer.id}`, {
      cookie: owner.cookie,
    });
    assert.equal(engAfterUsage.body.avatar.spentCents, 25);

    // ── Captain approval applied after human approve ──────────────────────
    const actModel = await api<{ approvalId: string }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}/captain/act`,
      {
        body: {
          actorAvatarId: captain.id,
          tool: "set_child_model",
          targetAvatarId: engineer.id,
          payload: { model: "test/engineer-approved-model" },
        },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(actModel.status, 202);
    const decideModel = await api<{ applied?: { applied: boolean; tool?: string } }>(
      base,
      "POST",
      `/api/v1/approvals/${actModel.body.approvalId}/decide`,
      { body: { decision: "approve", note: "approved in acceptance" }, cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(decideModel.status, 200, `decide model: ${decideModel.status} ${JSON.stringify(decideModel.body)}`);
    assert.equal(decideModel.body.applied?.applied, true);
    const engAfterModel = await api<{ avatar: AvatarDto }>(base, "GET", `/api/v1/workspaces/${wid}/avatars/${engineer.id}`, {
      cookie: owner.cookie,
    });
    assert.equal(engAfterModel.body.avatar.model, "test/engineer-approved-model");

    const actInstructions = await api<{ approvalId: string }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}/captain/act`,
      {
        body: {
          actorAvatarId: captain.id,
          tool: "set_child_instructions",
          targetAvatarId: engineer.id,
          payload: {
            instructions: "Engineer W2: verify every gate and cite the exact command output.",
            changeNote: "acceptance instruction update",
          },
        },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(actInstructions.status, 202);
    const decideInstructions = await api<{ applied?: { applied: boolean } }>(
      base,
      "POST",
      `/api/v1/approvals/${actInstructions.body.approvalId}/decide`,
      { body: { decision: "approve" }, cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(decideInstructions.status, 200);
    assert.equal(decideInstructions.body.applied?.applied, true);
    const engAfterInstructions = await api<{
      avatar: AvatarDto;
      versions: Array<{ version: number; instructions: string }>;
    }>(base, "GET", `/api/v1/workspaces/${wid}/avatars/${engineer.id}`, { cookie: owner.cookie });
    assert.equal(engAfterInstructions.body.avatar.instructionsVersion, 2);
    assert.match(engAfterInstructions.body.avatar.instructions, /cite the exact command output/);
    assert.equal(engAfterInstructions.body.versions.length, 2);

    // ── Per-Avatar computer registry ─────────────────────────────────────
    const compCreate = await api<{ computer: ComputerDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatars/${engineer.id}/computers`,
      {
        body: { label: "Engineer laptop", kind: "local", rootPath: "/tmp/engineer-computer", capabilities: ["shell", "git"] },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(compCreate.status, 201, `computer create: ${compCreate.status} ${JSON.stringify(compCreate.body)}`);
    const computer = compCreate.body.computer;
    assert.equal(computer.status, "offline");
    const compList = await api<{ computers: ComputerDto[]; count: number }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatars/${engineer.id}/computers`,
      { cookie: owner.cookie },
    );
    assert.equal(compList.status, 200);
    assert.equal(compList.body.count, 1);
    const compHb = await api<{ computer: ComputerDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatars/${engineer.id}/computers/${computer.id}/heartbeat`,
      { body: { status: "online" }, cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(compHb.status, 200);
    assert.equal(compHb.body.computer.status, "online");
    assert.ok(compHb.body.computer.lastSeenAt);
    const compTakeover = await api<{ computer: ComputerDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatars/${engineer.id}/computers/${computer.id}/takeover`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(compTakeover.status, 200);
    assert.equal(compTakeover.body.computer.status, "takeover");
    assert.equal(compTakeover.body.computer.takeoverBy, owner.user.id);
    const compRelease = await api<{ computer: ComputerDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatars/${engineer.id}/computers/${computer.id}/release`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(compRelease.status, 200);
    assert.equal(compRelease.body.computer.status, "online");
    assert.equal(compRelease.body.computer.takeoverBy, null);
    const compDel = await api<{ ok: boolean }>(
      base,
      "DELETE",
      `/api/v1/workspaces/${wid}/avatars/${engineer.id}/computers/${computer.id}`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(compDel.status, 200);

    // ── Approval-required durable wait ───────────────────────────────────
    const waitAuto = await api<{ automation: AutomationDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/automations`,
      {
        body: {
          name: "W2 approval wait",
          prompt: "This routine needs approval before it can continue",
          triggerType: "webhook",
          avatarId: engineer.id,
        },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(waitAuto.status, 201);
    const waitQueued = await api<{ run: AutomationRunDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/automations/${waitAuto.body.automation.id}/run`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(waitQueued.status, 202);
    const waitOutcome = await runner.runOnce();
    assert.equal(waitOutcome.outcome, "waiting");
    const waitRuns = await api<{ runs: AutomationRunDto[] }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/automations/${waitAuto.body.automation.id}/runs`,
      { cookie: owner.cookie },
    );
    assert.equal(waitRuns.status, 200);
    const waitRun = waitRuns.body.runs[0];
    assert.equal(waitRun?.status, "waiting");
    assert.equal(waitRun?.attempt, 1, "waiting must not consume an attempt");
    assert.equal(waitRun?.nextAttemptAt, null);
    const waitEvents = await api<{ events: AutomationRunEventDto[] }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/automation-runs/${waitRun?.id}/events`,
      { cookie: owner.cookie },
    );
    assert.equal(waitEvents.status, 200);
    assert.ok(waitEvents.body.events.some((event) => event.kind === "checkpoint"));
    assert.ok(waitEvents.body.events.some((event) => event.kind === "waiting"));
  });
});
