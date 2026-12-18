/**
 * Avatars Wave 1 acceptance: the full governed teammate loop over a real
 * control-plane HTTP server.
 *
 * Two Avatars are created from templates, put on a team, a group-chat @mention
 * creates a delegated task, a Captain mutation is held for human approval, the
 * Avatar writes scoped memory, and a queued automation run is executed end to
 * end by the durable runner through the fenced lease API. A crashed worker's
 * expired lease is reclaimed and the same run completes on attempt 2.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer } from "./support.ts";
import { createWorkspace, registerUser } from "./auth-helpers.ts";
import { buildAvatarFromTemplate } from "../src/avatars/templates.ts";
import { DurableRunner, HttpRunnerApi } from "../src/runner/worker.ts";
import { MockExecutor } from "../src/runner/executors.ts";

interface AvatarDto {
  id: string;
  name: string;
  role: string;
  model: string;
  status: string;
  instructionsVersion: number;
}

interface TeamDto {
  id: string;
  name: string;
  leadAvatarId: string | null;
}

interface TeamMemberDto {
  avatarId: string;
  memberRole: string;
}

interface MessageDto {
  id: string;
  content: string;
  mentions: Array<{ avatarId: string; name: string }>;
  taskId: string | null;
}

interface TaskDto {
  id: string;
  avatarId: string | null;
  status: string;
  title: string;
}

interface AutomationDto {
  id: string;
  name: string;
  prompt: string;
}

interface AutomationRunDto {
  id: string;
  automationId: string;
  status: string;
  attempt: number;
  checkpointSeq: number;
}

interface RunEventDto {
  id: string;
  seq: number;
  kind: string;
  data: unknown;
}

describe("Avatars Wave 1 acceptance", () => {
  it("runs a delegated Avatar routine through a durable runner and gates Captain changes", async (t) => {
    const server = await startTestServer();
    t.after(() => server.close());
    const owner = await registerUser(server, "owner@example.com");
    const workspace = await createWorkspace(server, owner, "Avatar Acceptance");
    const wid = workspace.id;
    const base = server.baseUrl;

    // ── Avatars from built-in templates ───────────────────────────────────
    const captainDraft = buildAvatarFromTemplate("release-captain", {
      name: "Captain",
      model: "test/captain-model",
    });
    if (!captainDraft.ok) throw new Error(`captain template failed: ${captainDraft.errors.join("; ")}`);
    const capRes = await api<{ avatar: AvatarDto }>(base, "POST", `/api/v1/workspaces/${wid}/avatars`, {
      body: captainDraft.avatar,
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(capRes.status, 201, `captain create: ${capRes.status} ${JSON.stringify(capRes.body)}`);
    const captain = capRes.body.avatar;

    const engineerDraft = buildAvatarFromTemplate("engineer", {
      name: "Engineer",
      model: "test/engineer-model",
    });
    if (!engineerDraft.ok) throw new Error(`engineer template failed: ${engineerDraft.errors.join("; ")}`);
    const engRes = await api<{ avatar: AvatarDto }>(base, "POST", `/api/v1/workspaces/${wid}/avatars`, {
      body: engineerDraft.avatar,
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(engRes.status, 201, `engineer create: ${engRes.status} ${JSON.stringify(engRes.body)}`);
    const engineer = engRes.body.avatar;

    // ── Team, member, group chat @mention → delegated task ────────────────
    const teamRes = await api<{ team: TeamDto }>(base, "POST", `/api/v1/workspaces/${wid}/avatar-teams`, {
      body: { name: "Release Crew", description: "Ships safely", leadAvatarId: captain.id },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(teamRes.status, 201, `team create: ${teamRes.status} ${JSON.stringify(teamRes.body)}`);
    const team = teamRes.body.team;

    const memberRes = await api<{ member: TeamMemberDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}/members`,
      { body: { avatarId: engineer.id }, cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(memberRes.status, 201, `member add: ${memberRes.status} ${JSON.stringify(memberRes.body)}`);

    const msgRes = await api<{ message: MessageDto; delegatedTasks: TaskDto[] }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}/messages`,
      {
        body: { content: "@Engineer verify the release gates before tagging" },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(msgRes.status, 201, `message: ${msgRes.status} ${JSON.stringify(msgRes.body)}`);
    assert.equal(msgRes.body.message.mentions.some((m) => m.avatarId === engineer.id), true);
    assert.equal(msgRes.body.delegatedTasks.length, 1);
    assert.equal(msgRes.body.delegatedTasks[0]?.avatarId, engineer.id);

    const listTeams = await api<{ teams: TeamDto[]; count: number }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatar-teams`,
      { cookie: owner.cookie },
    );
    assert.equal(listTeams.status, 200);
    assert.ok(listTeams.body.teams.some((x) => x.id === team.id));

    const getTeam = await api<{ team: TeamDto; members: TeamMemberDto[]; messages: MessageDto[]; tasks: TaskDto[] }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}`,
      { cookie: owner.cookie },
    );
    assert.equal(getTeam.status, 200);
    assert.ok(getTeam.body.members.some((m) => m.avatarId === engineer.id));

    const patchTeam = await api<{ team: TeamDto }>(
      base,
      "PATCH",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}`,
      {
        body: { description: "Ships safely, together" },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(patchTeam.status, 200);

    const listMsgs = await api<{ messages: MessageDto[] }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}/messages`,
      { cookie: owner.cookie },
    );
    assert.equal(listMsgs.status, 200);
    assert.ok(listMsgs.body.messages.length >= 1);

    const taskCreate = await api<{ task: TaskDto }>(base, "POST", `/api/v1/workspaces/${wid}/avatar-tasks`, {
      body: {
        title: "Prepare release notes",
        description: "Draft and verify",
        avatarId: engineer.id,
        teamId: team.id,
      },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(taskCreate.status, 201);
    const listTasks = await api<{ tasks: TaskDto[]; count: number }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatar-tasks?avatarId=${engineer.id}`,
      { cookie: owner.cookie },
    );
    assert.equal(listTasks.status, 200);
    assert.ok(listTasks.body.tasks.some((x) => x.id === taskCreate.body.task.id));
    const patchTask = await api<{ task: TaskDto }>(
      base,
      "PATCH",
      `/api/v1/workspaces/${wid}/avatar-tasks/${taskCreate.body.task.id}`,
      { body: { status: "working" }, cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(patchTask.status, 200);
    assert.equal(patchTask.body.task.status, "working");

    // ── Captain tools: fleet read allowed, mutation held for approval ─────
    const fleetRes = await api<{ fleet: AvatarDto[] }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}/captain/list-fleet`,
      { body: { actorAvatarId: captain.id }, cookie: owner.cookie },
    );
    assert.equal(fleetRes.status, 200);
    assert.ok(fleetRes.body.fleet.some((x) => x.id === engineer.id));

    const actRes = await api<{ status: string; approvalId: string }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}/captain/act`,
      {
        body: {
          actorAvatarId: captain.id,
          tool: "set_child_model",
          targetAvatarId: engineer.id,
          payload: { model: "test/new-model" },
        },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(actRes.status, 202, `captain act: ${actRes.status} ${JSON.stringify(actRes.body)}`);
    assert.equal(actRes.body.status, "pending_approval");
    assert.equal(typeof actRes.body.approvalId, "string");

    const engAfter = await api<{ avatar: AvatarDto }>(base, "GET", `/api/v1/workspaces/${wid}/avatars/${engineer.id}`, {
      cookie: owner.cookie,
    });
    assert.equal(engAfter.status, 200);
    assert.equal(engAfter.body.avatar.model, "test/engineer-model", "Captain mutation must wait for approval");

    // ── Avatar-scoped memory with signed trace ────────────────────────────
    const memCreate = await api<{ memory: { id: string }; traceId: string }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatars/${captain.id}/memories`,
      {
        body: { content: "Release gate: verify typecheck and tests before tagging", category: "decision" },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(memCreate.status, 201, `memory create: ${memCreate.status} ${JSON.stringify(memCreate.body)}`);
    assert.equal(typeof memCreate.body.traceId, "string");

    const memList = await api<{ memories: Array<{ id: string }>; count: number }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/avatars/${captain.id}/memories`,
      { cookie: owner.cookie },
    );
    assert.equal(memList.status, 200);
    assert.equal(memList.body.count, 1);

    const memId = memCreate.body.memory.id;
    const memPatch = await api<{ memory: { pinned: boolean } }>(
      base,
      "PATCH",
      `/api/v1/workspaces/${wid}/avatars/${captain.id}/memories/${memId}`,
      { body: { pinned: true }, cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(memPatch.status, 200);
    assert.equal(memPatch.body.memory.pinned, true);

    const mem2 = await api<{ memory: { id: string } }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/avatars/${captain.id}/memories`,
      { body: { content: "Temporary note", category: "fact" }, cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(mem2.status, 201);
    const memDel = await api<{ ok: boolean }>(
      base,
      "DELETE",
      `/api/v1/workspaces/${wid}/avatars/${captain.id}/memories/${mem2.body.memory.id}`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(memDel.status, 200);
    assert.equal(memDel.body.ok, true);

    // ── Runners registry lifecycle ───────────────────────────────────────
    const runnerReg = await api<{ runner: { id: string; name: string; status: string } }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/runners/register`,
      {
        body: { name: "acceptance-runner", capabilities: ["test"] },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(runnerReg.status, 201);
    const runnerId = runnerReg.body.runner.id;
    const runnerGet = await api<{ runner: { id: string } }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/runners/${runnerId}`,
      { cookie: owner.cookie },
    );
    assert.equal(runnerGet.status, 200);
    const runnerHb = await api<{ runner: { status: string } }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/runners/${runnerId}/heartbeat`,
      { body: { status: "busy" }, cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(runnerHb.status, 200);
    assert.equal(runnerHb.body.runner.status, "busy");
    const runnerDel = await api<{ ok: boolean }>(
      base,
      "DELETE",
      `/api/v1/workspaces/${wid}/runners/${runnerId}`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(runnerDel.status, 200);

    // ── Routine → queued run → durable runner executes through leases ────
    const autoRes = await api<{ automation: AutomationDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/automations`,
      {
        body: { name: "Release gate sweep", prompt: "Check every release gate and report status", triggerType: "webhook" },
        cookie: owner.cookie,
        csrf: owner.csrfToken,
      },
    );
    assert.equal(autoRes.status, 201, `automation create: ${autoRes.status} ${JSON.stringify(autoRes.body)}`);
    const automation = autoRes.body.automation;

    const queuedRes = await api<{ run: AutomationRunDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/automations/${automation.id}/run`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(queuedRes.status, 202);
    const runId = queuedRes.body.run.id;

    const tokenRes = await api<{ token: string }>(base, "POST", `/api/v1/tokens`, {
      body: { workspaceId: wid, name: "acceptance-runner", role: "approver" },
      cookie: owner.cookie,
      csrf: owner.csrfToken,
    });
    assert.equal(tokenRes.status, 201, `token: ${tokenRes.status} ${JSON.stringify(tokenRes.body)}`);

    const runnerApi = new HttpRunnerApi({ baseUrl: base, workspaceId: wid, token: tokenRes.body.token });
    const executor = new MockExecutor(async (input) => {
      assert.equal(input.automation?.prompt, "Check every release gate and report status");
      await input.onCheckpoint({ step: "checks", at: "2026-12-18T00:00:00.000Z" });
      return { status: "succeeded", output: "all release gates green" };
    });
    const runner = new DurableRunner(runnerApi, executor, {
      baseUrl: base,
      workspaceId: wid,
      owner: "acceptance-cloud-1",
      leaseMs: 30_000,
      heartbeatIntervalMs: 100,
      pollIntervalMs: 5,
    });

    const outcome = await runner.runOnce();
    assert.equal(outcome.outcome, "succeeded");
    assert.equal(executor.calls.length, 1);

    const runEvents = await api<{ run: AutomationRunDto; events: RunEventDto[] }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/automation-runs/${runId}/events`,
      { cookie: owner.cookie },
    );
    assert.equal(runEvents.status, 200);
    assert.equal(runEvents.body.run.status, "succeeded");
    const kinds = runEvents.body.events.map((e) => e.kind);
    assert.ok(kinds.includes("claimed"));
    assert.ok(kinds.includes("checkpoint"));
    assert.ok(kinds.includes("succeeded"));
    assert.ok(runEvents.body.run.checkpointSeq >= 1);

    // ── Crash / lease expiry / resume on a second run ────────────────────
    const queued2 = await api<{ run: AutomationRunDto }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/automations/${automation.id}/run`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(queued2.status, 202);
    const run2Id = queued2.body.run.id;

    const deadClaim = await api<{ run: AutomationRunDto | null; leaseToken?: string }>(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/claim`,
      { body: { owner: "crashed-worker", leaseMs: 60_000 }, token: tokenRes.body.token },
    );
    assert.equal(deadClaim.status, 200);
    assert.ok(deadClaim.body.run);
    assert.equal(deadClaim.body.run.id, run2Id);
    assert.ok(deadClaim.body.leaseToken);
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    server.repo.db.prepare("UPDATE automation_runs SET lease_expires_at = ? WHERE id = ?").run(expiredAt, run2Id);

    const staleHeartbeat = await api(
      base,
      "POST",
      `/api/v1/workspaces/${wid}/automation-runs/${run2Id}/heartbeat`,
      { body: { leaseToken: deadClaim.body.leaseToken, extendMs: 60_000 }, token: tokenRes.body.token },
    );
    assert.equal(staleHeartbeat.status, 409);

    const outcome2 = await runner.runOnce();
    assert.equal(outcome2.outcome, "succeeded");
    if (outcome2.outcome === "succeeded") assert.equal(outcome2.attempt, 2);
    assert.equal(executor.calls.length, 2);

    const run2Events = await api<{ run: AutomationRunDto; events: RunEventDto[] }>(
      base,
      "GET",
      `/api/v1/workspaces/${wid}/automation-runs/${run2Id}/events`,
      { cookie: owner.cookie },
    );
    assert.equal(run2Events.status, 200);
    assert.equal(run2Events.body.run.status, "succeeded");
    assert.equal(run2Events.body.run.attempt, 2);
    assert.ok(run2Events.body.events.some((e) => e.kind === "lease_expired"));

    // ── Team cleanup endpoints ───────────────────────────────────────────
    const memberDel = await api<{ ok: boolean }>(
      base,
      "DELETE",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}/members/${engineer.id}`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(memberDel.status, 200);
    const teamDel = await api<{ ok: boolean }>(
      base,
      "DELETE",
      `/api/v1/workspaces/${wid}/avatar-teams/${team.id}`,
      { cookie: owner.cookie, csrf: owner.csrfToken },
    );
    assert.equal(teamDel.status, 200);
  });
});
