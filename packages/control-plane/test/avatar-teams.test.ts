/**
 * Avatar teams: team lifecycle, group-chat `@Name` delegation, task
 * management, Captain list-fleet and approval-gated Captain tools.
 *
 * The Avatars core API is owned by another worker, so fixtures seed `avatars`
 * rows directly through `server.repo.db`. Every request runs through the real
 * HTTP app and its guards.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { api, startTestServer, type ApiCallResult, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";

const SEED_TIME = "2026-01-01T00:00:00.000Z";

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  viewer: AuthSession;
  workspaceId: string;
  otherWorkspaceId: string;
}

function seedAvatar(
  fx: Fixture,
  workspaceId: string,
  input: {
    id: string;
    name: string;
    role: string;
    model?: string;
    status?: string;
    instructions?: string;
    instructionsVersion?: number;
  },
): void {
  fx.server.repo.db
    .prepare(
      `INSERT INTO avatars
         (id, workspace_id, name, role, instructions, instructions_version, model, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      workspaceId,
      input.name,
      input.role,
      input.instructions ?? `${input.role} instructions`,
      input.instructionsVersion ?? 1,
      input.model ?? "dirgha-fast",
      input.status ?? "idle",
      SEED_TIME,
      SEED_TIME,
    );
}

/** Call a workspace-scoped route. `csrf: null` omits the CSRF header. */
function callWs<T = any>(
  fx: Fixture,
  workspaceId: string,
  method: string,
  path: string,
  session: AuthSession | null,
  body?: unknown,
  csrf: string | null | undefined = undefined,
): Promise<ApiCallResult<T>> {
  const useCsrf = csrf === undefined ? session?.csrfToken : csrf ?? undefined;
  return api<T>(fx.server.baseUrl, method, `/api/v1/workspaces/${workspaceId}${path}`, {
    ...(session ? { cookie: session.cookie } : {}),
    ...(useCsrf ? { csrf: useCsrf } : {}),
    ...(body !== undefined ? { body } : {}),
  });
}

function call<T = any>(
  fx: Fixture,
  method: string,
  path: string,
  session: AuthSession | null,
  body?: unknown,
  csrf: string | null | undefined = undefined,
): Promise<ApiCallResult<T>> {
  return callWs<T>(fx, fx.workspaceId, method, path, session, body, csrf);
}

async function createTeam(
  fx: Fixture,
  body: Record<string, unknown>,
  session: AuthSession = fx.owner,
): Promise<any> {
  const response = await call(fx, "POST", "/avatar-teams", session, body);
  assert.equal(response.status, 201, `create team: ${JSON.stringify(response.body)}`);
  return (response.body as { team: any }).team;
}

async function addMember(
  fx: Fixture,
  teamId: string,
  avatarId: string,
  memberRole?: string,
): Promise<any> {
  const body: Record<string, unknown> = { avatarId };
  if (memberRole !== undefined) body.memberRole = memberRole;
  const response = await call(fx, "POST", `/avatar-teams/${teamId}/members`, fx.owner, body);
  assert.equal(response.status, 201, `add member: ${JSON.stringify(response.body)}`);
  return (response.body as { member: any }).member;
}

describe("avatar teams, group chat and captain tools", () => {
  let fx: Fixture;

  before(async () => {
    const server = await startTestServer();
    const suffix = randomUUID().slice(0, 8);
    const owner = await registerUser(server, `owner-${suffix}@example.test`, { name: "Owner" });
    const workspace = await createWorkspace(server, owner, "Avatar Teams WS");
    const viewer = await registerUser(server, `viewer-${suffix}@example.test`, { name: "Viewer" });
    await addMemberOrFail(server, owner, workspace.id, viewer.user.email, "viewer");
    const other = await createWorkspace(server, owner, "Other Avatar WS");

    fx = {
      server,
      owner,
      viewer,
      workspaceId: workspace.id,
      otherWorkspaceId: other.id,
    };

    seedAvatar(fx, fx.workspaceId, {
      id: "avt_cap",
      name: "Captain Nova",
      role: "Team lead",
      model: "dirgha-large",
      instructions: "Lead the team.",
      instructionsVersion: 2,
    });
    seedAvatar(fx, fx.workspaceId, {
      id: "avt_ada",
      name: "Ada Analyst",
      role: "Analyst",
      instructions: "Analyse things.",
    });
    seedAvatar(fx, fx.workspaceId, { id: "avt_ben", name: "Ben Writer", role: "Writer" });
    seedAvatar(fx, fx.workspaceId, {
      id: "avt_maya",
      name: "Maya",
      role: "Generalist",
      status: "paused",
    });
    seedAvatar(fx, fx.workspaceId, {
      id: "avt_maya_lead",
      name: "Maya Lead",
      role: "Reviewer",
      model: "dirgha-large",
    });
    seedAvatar(fx, fx.workspaceId, { id: "avt_other", name: "Other Specialist", role: "Ops" });
    seedAvatar(fx, fx.workspaceId, { id: "avt_tasker", name: "Tessa Tasker", role: "Coordinator" });
    seedAvatar(fx, fx.otherWorkspaceId, {
      id: "avt_foreign",
      name: "Foreign Avatar",
      role: "Outsider",
    });
  });

  after(async () => {
    await fx.server.close();
  });

  it("creates a team with a captain lead, upserts members and cascades deletes", async () => {
    const team = await createTeam(fx, {
      name: "Growth Squad",
      description: "Owns growth experiments",
      leadAvatarId: "avt_cap",
    });
    assert.match(team.id, /^team_/);
    assert.equal(team.workspaceId, fx.workspaceId);
    assert.equal(team.name, "Growth Squad");
    assert.equal(team.description, "Owns growth experiments");
    assert.equal(team.leadAvatarId, "avt_cap");
    assert.equal(team.memberCount, 1);
    assert.equal(team.createdAt, team.updatedAt);

    const initial = await call(fx, "GET", `/avatar-teams/${team.id}`, fx.viewer);
    assert.equal(initial.status, 200);
    const detail = initial.body as any;
    assert.deepEqual(Object.keys(detail).sort(), ["members", "messages", "tasks", "team"]);
    assert.equal(detail.members.length, 1);
    assert.equal(detail.members[0].avatarId, "avt_cap");
    assert.equal(detail.members[0].memberRole, "captain");
    assert.deepEqual(detail.members[0].avatar, {
      id: "avt_cap",
      name: "Captain Nova",
      role: "Team lead",
      status: "idle",
      model: "dirgha-large",
    });
    assert.deepEqual(detail.messages, []);
    assert.deepEqual(detail.tasks, []);

    const added = await addMember(fx, team.id, "avt_ada", "specialist");
    assert.equal(added.avatarId, "avt_ada");
    assert.equal(added.memberRole, "specialist");
    assert.equal(added.avatar.name, "Ada Analyst");
    assert.equal(typeof added.joinedAt, "string");

    // Upsert the same member as captain: role changes, no duplicate row.
    const promoted = await addMember(fx, team.id, "avt_ada", "captain");
    assert.equal(promoted.memberRole, "captain");
    const afterPromote = await call(fx, "GET", `/avatar-teams/${team.id}`, fx.owner);
    assert.equal((afterPromote.body as any).team.memberCount, 2);
    assert.equal((afterPromote.body as any).members.length, 2);
    assert.equal(
      (afterPromote.body as any).members.find((m: any) => m.avatarId === "avt_ada").memberRole,
      "captain",
    );

    const patched = await call(fx, "PATCH", `/avatar-teams/${team.id}`, fx.owner, {
      name: "Growth Squad Renamed",
      description: "Updated charter",
      leadAvatarId: "avt_ada",
    });
    assert.equal(patched.status, 200);
    const patchedTeam = (patched.body as any).team;
    assert.equal(patchedTeam.name, "Growth Squad Renamed");
    assert.equal(patchedTeam.description, "Updated charter");
    assert.equal(patchedTeam.leadAvatarId, "avt_ada");
    assert.equal(patchedTeam.memberCount, 2);

    const list = await call(fx, "GET", "/avatar-teams", fx.viewer);
    assert.equal(list.status, 200);
    const listBody = list.body as any;
    assert.equal(listBody.count, 1);
    assert.equal(listBody.teams[0].id, team.id);

    // Validation and workspace scoping.
    assert.equal((await call(fx, "POST", "/avatar-teams", fx.owner, { name: "" })).status, 400);
    assert.equal(
      (await call(fx, "POST", "/avatar-teams", fx.owner, { name: "x".repeat(121) })).status,
      400,
    );
    assert.equal(
      (await call(fx, "POST", "/avatar-teams", fx.owner, {
        name: "Bad lead",
        leadAvatarId: "avt_foreign",
      })).status,
      404,
    );
    assert.equal(
      (await call(fx, "PATCH", `/avatar-teams/${team.id}`, fx.owner, { leadAvatarId: "avt_foreign" }))
        .status,
      404,
    );
    assert.equal(
      (await call(fx, "PATCH", `/avatar-teams/${team.id}`, fx.owner, { name: "   " })).status,
      400,
    );
    assert.equal((await addMemberFailure(fx, team.id, "avt_ada", "boss")).status, 400);
    assert.equal((await addMemberFailure(fx, team.id, "avt_foreign")).status, 404);
    assert.equal(
      (await callWs(fx, fx.otherWorkspaceId, "GET", `/avatar-teams/${team.id}`, fx.owner)).status,
      404,
    );

    // Member removal and team deletion cascade members and messages.
    const removed = await call(fx, "DELETE", `/avatar-teams/${team.id}/members/avt_ada`, fx.owner);
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body, { ok: true });
    assert.equal(
      (await call(fx, "DELETE", `/avatar-teams/${team.id}/members/avt_ada`, fx.owner)).status,
      404,
    );

    const message = await call(fx, "POST", `/avatar-teams/${team.id}/messages`, fx.owner, {
      content: "hello team, no delegation here",
    });
    assert.equal(message.status, 201);
    assert.deepEqual((message.body as any).delegatedTasks, []);

    const deleted = await call(fx, "DELETE", `/avatar-teams/${team.id}`, fx.owner);
    assert.equal(deleted.status, 200);
    assert.deepEqual(deleted.body, { ok: true });
    assert.equal((await call(fx, "GET", `/avatar-teams/${team.id}`, fx.owner)).status, 404);
    const memberRows = fx.server.repo.db
      .prepare("SELECT COUNT(*) AS total FROM avatar_team_members WHERE team_id = ?")
      .get(team.id) as { total: number };
    const messageRows = fx.server.repo.db
      .prepare("SELECT COUNT(*) AS total FROM avatar_team_messages WHERE team_id = ?")
      .get(team.id) as { total: number };
    assert.equal(Number(memberRows.total), 0);
    assert.equal(Number(messageRows.total), 0);
  });

  it("group chat @Name mentions delegate queued tasks atomically and skip the sender", async () => {
    const team = await createTeam(fx, { name: "Launch Room", leadAvatarId: "avt_cap" });
    await addMember(fx, team.id, "avt_ada", "specialist");
    await addMember(fx, team.id, "avt_maya", "specialist");
    await addMember(fx, team.id, "avt_maya_lead", "specialist");

    const content =
      "Kickoff: @Ada Analyst please draft the launch note with the pricing table and the rollout timeline; " +
      "@Maya Lead and @Maya please review it before Friday, and @Ada Analyst double-check the numbers.";
    assert.ok(content.length > 120);

    const posted = await call(fx, "POST", `/avatar-teams/${team.id}/messages`, fx.owner, {
      content,
      senderAvatarId: "avt_cap",
    });
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    const { message, delegatedTasks } = posted.body as any;

    assert.match(message.id, /^msg_/);
    assert.equal(message.teamId, team.id);
    assert.equal(message.workspaceId, fx.workspaceId);
    assert.equal(message.senderAvatarId, "avt_cap");
    assert.equal(message.senderUserId, fx.owner.user.id);
    assert.equal(message.content, content);
    assert.deepEqual(message.mentions, [
      { avatarId: "avt_ada", name: "Ada Analyst" },
      { avatarId: "avt_maya_lead", name: "Maya Lead" },
      { avatarId: "avt_maya", name: "Maya" },
    ]);
    assert.equal(typeof message.createdAt, "string");
    assert.equal(delegatedTasks.length, 3);
    assert.equal(message.taskId, delegatedTasks[0].id);

    assert.deepEqual(
      delegatedTasks.map((task: any) => task.avatarId),
      ["avt_ada", "avt_maya_lead", "avt_maya"],
    );
    for (const task of delegatedTasks) {
      assert.match(task.id, /^task_/);
      assert.equal(task.workspaceId, fx.workspaceId);
      assert.equal(task.teamId, team.id);
      assert.equal(task.title, content.slice(0, 120));
      assert.equal(task.title.length, 120);
      assert.equal(task.description, content);
      assert.equal(task.status, "queued");
      assert.equal(task.createdBy, fx.owner.user.id);
      assert.equal(task.creatorType, "user");
      assert.equal(task.sourceMessageId, message.id);
      assert.equal(task.completedAt, null);
      assert.equal(task.createdAt, task.updatedAt);
    }

    // SQL proof: one message, three delegated task rows in the same commit.
    const storedMessage = fx.server.repo.db
      .prepare("SELECT * FROM avatar_team_messages WHERE id = ?")
      .get(message.id) as Record<string, unknown>;
    assert.equal(storedMessage.sender_user_id, fx.owner.user.id);
    assert.equal(storedMessage.task_id, delegatedTasks[0].id);
    assert.deepEqual(JSON.parse(String(storedMessage.mentions_json)), message.mentions);
    const taskCount = fx.server.repo.db
      .prepare("SELECT COUNT(*) AS total FROM avatar_tasks WHERE source_message_id = ?")
      .get(message.id) as { total: number };
    assert.equal(Number(taskCount.total), 3);

    // A sender mentioning itself never delegates to itself.
    const selfPost = await call(fx, "POST", `/avatar-teams/${team.id}/messages`, fx.owner, {
      content: "Thanks @Ada Analyst and @Maya for the quick turnaround.",
      senderAvatarId: "avt_ada",
    });
    assert.equal(selfPost.status, 201);
    const selfBody = selfPost.body as any;
    assert.deepEqual(selfBody.message.mentions, [{ avatarId: "avt_maya", name: "Maya" }]);
    assert.deepEqual(
      selfBody.delegatedTasks.map((task: any) => task.avatarId),
      ["avt_maya"],
    );

    // Validation.
    assert.equal(
      (await call(fx, "POST", `/avatar-teams/${team.id}/messages`, fx.owner, {
        content: "Hi @Ada Analyst",
        senderAvatarId: "avt_ben",
      })).status,
      400,
    );
    assert.equal(
      (await call(fx, "POST", `/avatar-teams/${team.id}/messages`, fx.owner, { content: "  " }))
        .status,
      400,
    );
    assert.equal(
      (await call(fx, "POST", `/avatar-teams/${team.id}/messages`, fx.owner, {
        content: "x".repeat(8001),
      })).status,
      400,
    );

    // Message listing is ascending and carries the exact DTO shape.
    const listed = await call(fx, "GET", `/avatar-teams/${team.id}/messages`, fx.viewer);
    assert.equal(listed.status, 200);
    const messages = (listed.body as any).messages;
    assert.equal(messages.length, 2);
    assert.equal(messages[0].id, message.id);
    assert.equal(messages[1].id, selfBody.message.id);
    assert.deepEqual(Object.keys(messages[0]).sort(), [
      "content",
      "createdAt",
      "id",
      "mentions",
      "senderAvatarId",
      "senderUserId",
      "taskId",
      "teamId",
      "workspaceId",
    ]);

    // Team detail returns the recent messages ascending and team tasks newest first.
    const detail = await call(fx, "GET", `/avatar-teams/${team.id}`, fx.viewer);
    const detailBody = detail.body as any;
    assert.equal(detailBody.messages.length, 2);
    assert.equal(detailBody.messages[0].id, message.id);
    assert.equal(detailBody.tasks.length, 4);
    assert.equal(detailBody.tasks[0].id, selfBody.delegatedTasks[0].id);
    assert.equal(detailBody.team.memberCount, 4);
  });

  it("lists tasks with avatar/status filters and patches status, completed_at and fields", async () => {
    const baselineResponse = await call(fx, "GET", "/avatar-tasks", fx.viewer);
    assert.equal(baselineResponse.status, 200);
    const baseline = (baselineResponse.body as any).count as number;

    const team = await createTeam(fx, { name: "Ops Queue", leadAvatarId: "avt_cap" });
    const created = async (body: Record<string, unknown>): Promise<any> => {
      const response = await call(fx, "POST", "/avatar-tasks", fx.owner, body);
      assert.equal(response.status, 201, `create task: ${JSON.stringify(response.body)}`);
      return (response.body as { task: any }).task;
    };

    const working = await created({
      title: "Audit onboarding",
      description: "Check activation flows",
      avatarId: "avt_tasker",
      teamId: team.id,
      status: "working",
    });
    assert.match(working.id, /^task_/);
    assert.equal(working.workspaceId, fx.workspaceId);
    assert.equal(working.teamId, team.id);
    assert.equal(working.avatarId, "avt_tasker");
    assert.equal(working.title, "Audit onboarding");
    assert.equal(working.description, "Check activation flows");
    assert.equal(working.status, "working");
    assert.equal(working.createdBy, fx.owner.user.id);
    assert.equal(working.creatorType, "user");
    assert.equal(working.sourceMessageId, null);
    assert.equal(working.completedAt, null);

    const queued = await created({ title: "Write weekly summary", description: "Draft it" });
    assert.equal(queued.status, "queued");
    assert.equal(queued.avatarId, null);
    assert.equal(queued.teamId, null);

    const waiting = await created({
      title: "Unblock launch",
      avatarId: "avt_tasker",
      status: "waiting",
    });
    assert.equal(waiting.status, "waiting");
    assert.equal(waiting.description, "");

    const all = await call(fx, "GET", "/avatar-tasks", fx.viewer);
    assert.equal(all.status, 200);
    const allBody = all.body as any;
    assert.equal(allBody.count, baseline + 3);
    assert.equal(allBody.tasks.length, baseline + 3);
    assert.equal(allBody.tasks[0].id, waiting.id);

    const byAvatar = await call(fx, "GET", "/avatar-tasks?avatarId=avt_tasker", fx.viewer);
    const byAvatarBody = byAvatar.body as any;
    assert.equal(byAvatarBody.count, 2);
    assert.deepEqual(
      byAvatarBody.tasks.map((task: any) => task.id),
      [waiting.id, working.id],
    );

    const byAvatarAndStatus = await call(
      fx,
      "GET",
      "/avatar-tasks?avatarId=avt_tasker&status=working",
      fx.viewer,
    );
    assert.equal((byAvatarAndStatus.body as any).count, 1);
    assert.equal((byAvatarAndStatus.body as any).tasks[0].id, working.id);

    const byStatus = await call(fx, "GET", "/avatar-tasks?status=queued", fx.viewer);
    const byStatusBody = byStatus.body as any;
    assert.ok(byStatusBody.count >= 1);
    assert.ok(byStatusBody.tasks.every((task: any) => task.status === "queued"));
    assert.ok(byStatusBody.tasks.some((task: any) => task.id === queued.id));

    assert.equal((await call(fx, "GET", "/avatar-tasks?status=done", fx.viewer)).status, 400);

    // PATCH complete sets completed_at and bumps updated_at.
    const completedResponse = await call(fx, "PATCH", `/avatar-tasks/${working.id}`, fx.owner, {
      status: "complete",
    });
    assert.equal(completedResponse.status, 200);
    const completed = (completedResponse.body as any).task;
    assert.equal(completed.status, "complete");
    assert.equal(typeof completed.completedAt, "string");
    assert.ok(Date.parse(completed.updatedAt) >= Date.parse(completed.createdAt));
    const completedRow = fx.server.repo.db
      .prepare("SELECT status, completed_at FROM avatar_tasks WHERE id = ? AND workspace_id = ?")
      .get(working.id, fx.workspaceId) as Record<string, unknown>;
    assert.equal(completedRow.status, "complete");
    assert.equal(completedRow.completed_at, completed.completedAt);

    // Moving away from complete clears completed_at; title/description/avatar update.
    const reopenedResponse = await call(fx, "PATCH", `/avatar-tasks/${working.id}`, fx.owner, {
      status: "working",
      title: "Audit onboarding v2",
      description: "Updated scope",
      avatarId: "avt_ben",
    });
    assert.equal(reopenedResponse.status, 200);
    const reopened = (reopenedResponse.body as any).task;
    assert.equal(reopened.status, "working");
    assert.equal(reopened.title, "Audit onboarding v2");
    assert.equal(reopened.description, "Updated scope");
    assert.equal(reopened.avatarId, "avt_ben");
    assert.equal(reopened.completedAt, null);
    assert.ok(Date.parse(reopened.updatedAt) >= Date.parse(completed.updatedAt));
    const reopenedRow = fx.server.repo.db
      .prepare("SELECT completed_at FROM avatar_tasks WHERE id = ?")
      .get(working.id) as Record<string, unknown>;
    assert.equal(reopenedRow.completed_at, null);

    // Validation, references and cross-workspace scoping.
    assert.equal(
      (await call(fx, "PATCH", `/avatar-tasks/${working.id}`, fx.owner, { status: "done" })).status,
      400,
    );
    assert.equal(
      (await call(fx, "PATCH", `/avatar-tasks/${working.id}`, fx.owner, { title: "" })).status,
      400,
    );
    assert.equal(
      (await call(fx, "PATCH", `/avatar-tasks/${working.id}`, fx.owner, {
        avatarId: "avt_foreign",
      })).status,
      404,
    );
    assert.equal(
      (await call(fx, "POST", "/avatar-tasks", fx.owner, { title: "Bad avatar", avatarId: "avt_foreign" }))
        .status,
      404,
    );
    assert.equal(
      (await call(fx, "POST", "/avatar-tasks", fx.owner, { title: "Bad status", status: "nope" }))
        .status,
      400,
    );
    assert.equal(
      (await call(fx, "POST", "/avatar-tasks", fx.owner, { title: "x".repeat(201) })).status,
      400,
    );

    const foreignTeam = await callWs(fx, fx.otherWorkspaceId, "POST", "/avatar-teams", fx.owner, {
      name: "Foreign Team",
      leadAvatarId: "avt_foreign",
    });
    assert.equal(foreignTeam.status, 201);
    const foreignTeamId = (foreignTeam.body as any).team.id;
    assert.equal(
      (await call(fx, "POST", "/avatar-tasks", fx.owner, { title: "Bad team", teamId: foreignTeamId }))
        .status,
      404,
    );
    assert.equal(
      (await callWs(fx, fx.otherWorkspaceId, "PATCH", `/avatar-tasks/${working.id}`, fx.owner, {
        status: "failed",
      })).status,
      404,
    );
    assert.equal(
      (await call(fx, "PATCH", "/avatar-tasks/task_missing", fx.owner, { status: "failed" })).status,
      404,
    );
  });

  it("captain list-fleet works for captains and the lead, refuses others, and enforces RBAC/CSRF", async () => {
    const team = await createTeam(fx, { name: "Fleet Team", leadAvatarId: "avt_cap" });
    await addMember(fx, team.id, "avt_ada", "specialist");

    // Viewer may read the fleet when no actor is supplied or the actor is a captain/lead.
    const fleetResponse = await call(fx, "POST", `/avatar-teams/${team.id}/captain/list-fleet`, fx.viewer, {});
    assert.equal(fleetResponse.status, 200);
    const fleet = (fleetResponse.body as any).fleet as any[];
    assert.deepEqual(
      fleet.map((avatar) => avatar.id),
      ["avt_cap", "avt_ada", "avt_ben", "avt_maya", "avt_maya_lead", "avt_other", "avt_tasker"],
    );
    assert.ok(fleet.every((avatar) => avatar.id !== "avt_foreign"));
    for (const avatar of fleet) {
      assert.deepEqual(Object.keys(avatar).sort(), [
        "id",
        "instructionsVersion",
        "model",
        "name",
        "role",
        "status",
      ]);
    }
    assert.equal(fleet[0].instructionsVersion, 2);
    assert.equal(fleet[0].model, "dirgha-large");

    const asCaptain = await call(fx, "POST", `/avatar-teams/${team.id}/captain/list-fleet`, fx.viewer, {
      actorAvatarId: "avt_cap",
    });
    assert.equal(asCaptain.status, 200);
    assert.equal((asCaptain.body as any).fleet.length, 7);

    const asSpecialist = await call(fx, "POST", `/avatar-teams/${team.id}/captain/list-fleet`, fx.owner, {
      actorAvatarId: "avt_ada",
    });
    assert.equal(asSpecialist.status, 403);

    const asUnknown = await call(fx, "POST", `/avatar-teams/${team.id}/captain/list-fleet`, fx.owner, {
      actorAvatarId: "avt_nope",
    });
    assert.equal(asUnknown.status, 403);

    // Team ids are workspace-scoped.
    assert.equal(
      (await callWs(fx, fx.otherWorkspaceId, "POST", `/avatar-teams/${team.id}/captain/list-fleet`, fx.owner, {}))
        .status,
      404,
    );
    assert.equal(
      (await callWs(fx, fx.otherWorkspaceId, "GET", `/avatar-teams/${team.id}`, fx.owner)).status,
      404,
    );

    // Viewer is refused every write.
    assert.equal((await call(fx, "POST", "/avatar-teams", fx.viewer, { name: "Nope" })).status, 403);
    assert.equal(
      (await call(fx, "PATCH", `/avatar-teams/${team.id}`, fx.viewer, { name: "Nope" })).status,
      403,
    );
    assert.equal((await call(fx, "DELETE", `/avatar-teams/${team.id}`, fx.viewer)).status, 403);
    assert.equal(
      (await call(fx, "POST", `/avatar-teams/${team.id}/members`, fx.viewer, { avatarId: "avt_ben" }))
        .status,
      403,
    );
    assert.equal(
      (await call(fx, "DELETE", `/avatar-teams/${team.id}/members/avt_ada`, fx.viewer)).status,
      403,
    );
    assert.equal(
      (await call(fx, "POST", `/avatar-teams/${team.id}/messages`, fx.viewer, { content: "nope" }))
        .status,
      403,
    );
    assert.equal(
      (await call(fx, "POST", "/avatar-tasks", fx.viewer, { title: "nope" })).status,
      403,
    );
    const ownerTask = await call(fx, "POST", "/avatar-tasks", fx.owner, { title: "RBAC target" });
    assert.equal(ownerTask.status, 201);
    const ownerTaskId = (ownerTask.body as any).task.id;
    assert.equal(
      (await call(fx, "PATCH", `/avatar-tasks/${ownerTaskId}`, fx.viewer, { status: "complete" })).status,
      403,
    );
    assert.equal(
      (await call(fx, "POST", `/avatar-teams/${team.id}/captain/act`, fx.viewer, {
        actorAvatarId: "avt_cap",
        tool: "archive_child",
        targetAvatarId: "avt_ada",
      })).status,
      403,
    );

    // CSRF and authentication are enforced on mutations.
    assert.equal(
      (await call(fx, "POST", "/avatar-teams", fx.owner, { name: "No CSRF" }, null)).status,
      403,
    );
    assert.equal(
      (await call(fx, "POST", "/avatar-teams", fx.owner, { name: "Wrong CSRF" }, "wrong-token")).status,
      403,
    );
    assert.equal((await call(fx, "GET", "/avatar-teams", null)).status, 401);
  });

  it("captain act opens a pending approval and never mutates the target Avatar", async () => {
    const team = await createTeam(fx, { name: "Command Team", leadAvatarId: "avt_cap" });
    await addMember(fx, team.id, "avt_ada", "specialist");
    await addMember(fx, team.id, "avt_ben", "specialist");

    const snapshot = (avatarId: string): Record<string, unknown> => {
      const row = fx.server.repo.db.prepare("SELECT * FROM avatars WHERE id = ?").get(avatarId) as
        | Record<string, unknown>
        | undefined;
      assert.ok(row, `avatar ${avatarId} should exist`);
      return { ...row };
    };
    const adaBefore = snapshot("avt_ada");
    const benBefore = snapshot("avt_ben");

    const payload = { instructions: "Only reply in bullet points.", reason: "tone" };
    const acted = await call(fx, "POST", `/avatar-teams/${team.id}/captain/act`, fx.owner, {
      actorAvatarId: "avt_cap",
      tool: "set_child_instructions",
      targetAvatarId: "avt_ada",
      payload,
    });
    assert.equal(acted.status, 202, JSON.stringify(acted.body));
    const actBody = acted.body as any;
    assert.equal(actBody.status, "pending_approval");
    assert.match(actBody.approvalId, /^apr_/);
    assert.equal(actBody.approval.id, actBody.approvalId);

    const approval = actBody.approval;
    const expectedInput = { tool: "set_child_instructions", targetAvatarId: "avt_ada", payload };
    const expectedDigest = sha256Hex(canonicalizeJcs(expectedInput));
    assert.equal(approval.workspaceId, fx.workspaceId);
    assert.equal(approval.tool, "avatar.captain");
    assert.equal(approval.action, "set_child_instructions");
    assert.equal(approval.target, "avt_ada");
    assert.deepEqual(approval.input, expectedInput);
    assert.equal(approval.hostDigest, expectedDigest);
    assert.equal(approval.hostDigest, sha256Hex(canonicalizeJcs(approval.input)));
    assert.equal(approval.status, "pending");
    assert.equal(typeof approval.requestedAt, "string");
    assert.ok(Date.parse(approval.expiresAt) > Date.parse(approval.requestedAt));
    assert.ok(approval.secondsRemaining > 0);
    assert.equal(approval.decidedAt, null);

    const stored = fx.server.repo.db.prepare("SELECT * FROM approvals WHERE id = ?").get(actBody.approvalId) as
      | Record<string, unknown>
      | undefined;
    assert.ok(stored);
    assert.equal(stored.tool, "avatar.captain");
    assert.equal(stored.action, "set_child_instructions");
    assert.equal(stored.target, "avt_ada");
    assert.equal(stored.status, "pending");
    assert.equal(stored.requested_by, fx.owner.user.id);
    assert.equal(stored.host_digest, expectedDigest);
    assert.deepEqual(JSON.parse(String(stored.input_json)), expectedInput);

    // The target Avatar is byte-for-byte unchanged: approved work is not applied here.
    assert.deepEqual(snapshot("avt_ada"), adaBefore);
    assert.equal(adaBefore.instructions, "Analyse things.");
    assert.equal(adaBefore.model, "dirgha-fast");
    assert.equal(adaBefore.status, "idle");
    assert.equal(adaBefore.updated_at, SEED_TIME);

    // A tool with no payload records payload: null and hashes that exact input.
    const archived = await call(fx, "POST", `/avatar-teams/${team.id}/captain/act`, fx.owner, {
      actorAvatarId: "avt_cap",
      tool: "archive_child",
      targetAvatarId: "avt_ben",
    });
    assert.equal(archived.status, 202);
    const archivedBody = archived.body as any;
    const archivedInput = { tool: "archive_child", targetAvatarId: "avt_ben", payload: null };
    assert.deepEqual(archivedBody.approval.input, archivedInput);
    assert.equal(archivedBody.approval.hostDigest, sha256Hex(canonicalizeJcs(archivedInput)));
    assert.deepEqual(snapshot("avt_ben"), benBefore);

    // The pending approvals are visible on the shared approvals listing.
    const listed = await api<any>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/approvals?workspaceId=${fx.workspaceId}`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(listed.status, 200);
    const pendingIds = listed.body.approvals
      .filter((row: any) => row.tool === "avatar.captain" && row.status === "pending")
      .map((row: any) => row.id);
    assert.ok(pendingIds.includes(actBody.approvalId));
    assert.ok(pendingIds.includes(archivedBody.approvalId));

    // Validation failures never create approvals or touch the target.
    const act = (body: SomeActBody): Promise<ApiCallResult> =>
      call(fx, "POST", `/avatar-teams/${team.id}/captain/act`, fx.owner, body);
    assert.equal(
      (await act({ actorAvatarId: "avt_cap", tool: "delete_child", targetAvatarId: "avt_ada" })).status,
      400,
    );
    assert.equal(
      (await act({ actorAvatarId: "avt_ada", tool: "archive_child", targetAvatarId: "avt_ben" })).status,
      403,
    );
    assert.equal(
      (await act({ actorAvatarId: "avt_cap", tool: "set_child_model", targetAvatarId: "avt_other" })).status,
      400,
    );
    assert.equal(
      (await act({ actorAvatarId: "avt_cap", tool: "set_child_model", targetAvatarId: "avt_cap" })).status,
      400,
    );
    assert.equal(
      (await act({ actorAvatarId: "avt_cap", tool: "set_child_model", targetAvatarId: "avt_foreign" })).status,
      404,
    );
    assert.equal((await act({ tool: "archive_child", targetAvatarId: "avt_ada" })).status, 400);
    assert.equal((await act({ actorAvatarId: "avt_cap", tool: "archive_child" })).status, 400);
    assert.equal(
      (await call(fx, "POST", "/avatar-teams/team_missing/captain/act", fx.owner, {
        actorAvatarId: "avt_cap",
        tool: "archive_child",
        targetAvatarId: "avt_ada",
      })).status,
      404,
    );
    assert.equal(
      (await callWs(fx, fx.otherWorkspaceId, "POST", `/avatar-teams/${team.id}/captain/act`, fx.owner, {
        actorAvatarId: "avt_cap",
        tool: "archive_child",
        targetAvatarId: "avt_ada",
      })).status,
      404,
    );

    const approvalCount = fx.server.repo.db
      .prepare("SELECT COUNT(*) AS total FROM approvals WHERE workspace_id = ? AND tool = 'avatar.captain'")
      .get(fx.workspaceId) as { total: number };
    assert.equal(Number(approvalCount.total), 2);
    assert.deepEqual(snapshot("avt_ada"), adaBefore);
    assert.deepEqual(snapshot("avt_ben"), benBefore);
  });
});

interface SomeActBody {
  actorAvatarId?: string;
  tool?: string;
  targetAvatarId?: string;
  payload?: unknown;
}

async function addMemberFailure(
  fx: Fixture,
  teamId: string,
  avatarId: string,
  memberRole?: string,
): Promise<ApiCallResult> {
  const body: Record<string, unknown> = { avatarId };
  if (memberRole !== undefined) body.memberRole = memberRole;
  return call(fx, "POST", `/avatar-teams/${teamId}/members`, fx.owner, body);
}
