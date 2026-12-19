/**
 * Approved Captain tool mutations: when a human approves an `avatar.captain`
 * approval opened by `captain/act`, the target Avatar is mutated (instructions
 * with a version bump, model change, or archive). Refusals, duplicate decisions
 * and non-captain approvals never touch an Avatar.
 *
 * Every request runs through the real HTTP app and its guards; fixtures create
 * Avatars, teams and approvals only through the public API.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { applyApprovedCaptainAction } from "../src/avatars/captain-apply.ts";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import type { ApprovalRow } from "../src/types.ts";
import { api, startTestServer, type ApiCallResult, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
  captainId: string;
  teamId: string;
}

describe("approved Captain tool mutations", () => {
  let fx: Fixture;

  before(async () => {
    const server = await startTestServer();
    const suffix = randomUUID().slice(0, 8);
    const owner = await registerUser(server, `captain-owner-${suffix}@example.test`, { name: "Owner" });
    const workspace = await createWorkspace(server, owner, "Captain Apply WS");

    const captainResponse = await api<any>(server.baseUrl, "POST", `/api/v1/workspaces/${workspace.id}/avatars`, {
      cookie: owner.cookie,
      csrf: owner.csrfToken,
      body: {
        name: "Captain Nova",
        role: "Team lead",
        instructions: "Lead the team.",
        model: "dirgha-large",
      },
    });
    assert.equal(captainResponse.status, 201, JSON.stringify(captainResponse.body));
    const captainId = captainResponse.body.avatar.id as string;

    const teamResponse = await api<any>(server.baseUrl, "POST", `/api/v1/workspaces/${workspace.id}/avatar-teams`, {
      cookie: owner.cookie,
      csrf: owner.csrfToken,
      body: { name: "Command Team", leadAvatarId: captainId },
    });
    assert.equal(teamResponse.status, 201, JSON.stringify(teamResponse.body));

    fx = {
      server,
      owner,
      workspaceId: workspace.id,
      captainId,
      teamId: teamResponse.body.team.id as string,
    };
  });

  after(async () => {
    await fx.server.close();
  });

  async function createAvatar(name: string, model: string, instructions: string): Promise<any> {
    const response = await api<any>(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/avatars`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { name, role: "Specialist", instructions, model },
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.avatar;
  }

  async function addToTeam(avatarId: string): Promise<void> {
    const response = await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/avatar-teams/${fx.teamId}/members`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { avatarId, memberRole: "specialist" },
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
  }

  async function act(tool: string, targetAvatarId: string, payload?: unknown): Promise<string> {
    const body: Record<string, unknown> = {
      actorAvatarId: fx.captainId,
      tool,
      targetAvatarId,
    };
    if (payload !== undefined) body.payload = payload;
    const response = await api<any>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/avatar-teams/${fx.teamId}/captain/act`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken, body },
    );
    assert.equal(response.status, 202, JSON.stringify(response.body));
    return response.body.approvalId as string;
  }

  function decide(approvalId: string, decision: "approve" | "refuse"): Promise<ApiCallResult<any>> {
    return api<any>(fx.server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: { decision },
    });
  }

  async function getAvatar(avatarId: string): Promise<any> {
    const response = await api<any>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.avatar;
  }

  async function getVersions(avatarId: string): Promise<any[]> {
    const response = await api<any>(fx.server.baseUrl, "GET", `/api/v1/workspaces/${fx.workspaceId}/avatars/${avatarId}/versions`, {
      cookie: fx.owner.cookie,
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.versions;
  }

  it("approving set_child_model updates the target model and reports applied", async () => {
    const target = await createAvatar("Model Target", "dirgha-fast", "Original model instructions.");
    await addToTeam(target.id);

    const approvalId = await act("set_child_model", target.id, { model: "dirgha-large" });

    // Pending approvals never mutate the target.
    const pendingAvatar = await getAvatar(target.id);
    assert.equal(pendingAvatar.model, "dirgha-fast");

    const decided = await decide(approvalId, "approve");
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.approval.id, approvalId);
    assert.equal(decided.body.approval.status, "approved");
    assert.deepEqual(decided.body.applied, {
      applied: true,
      tool: "set_child_model",
      targetAvatarId: target.id,
    });

    const updated = await getAvatar(target.id);
    assert.equal(updated.model, "dirgha-large");
    assert.equal(updated.instructions, "Original model instructions.");
    assert.equal(updated.instructionsVersion, 1);
    assert.equal(updated.status, "idle");
  });

  it("approving set_child_instructions updates instructions, bumps instructionsVersion and writes a version row", async () => {
    const target = await createAvatar("Instructions Target", "dirgha-fast", "Original instructions.");
    await addToTeam(target.id);

    const approvalId = await act("set_child_instructions", target.id, {
      instructions: "Reply in short bullet points.",
      changeNote: "Captain tone pass",
    });
    const decided = await decide(approvalId, "approve");
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.approval.status, "approved");
    assert.deepEqual(decided.body.applied, {
      applied: true,
      tool: "set_child_instructions",
      targetAvatarId: target.id,
    });

    const updated = await getAvatar(target.id);
    assert.equal(updated.instructions, "Reply in short bullet points.");
    assert.equal(updated.instructionsVersion, 2);
    assert.equal(updated.model, "dirgha-fast");

    const versions = await getVersions(target.id);
    assert.equal(versions.length, 2);
    const latest = versions.find((row) => row.version === 2);
    assert.ok(latest, "version 2 row should exist");
    assert.equal(latest.avatarId, target.id);
    assert.equal(latest.instructions, "Reply in short bullet points.");
    assert.equal(latest.changeNote, "Captain tone pass");
    assert.equal(latest.changedBy, fx.owner.user.id);
    const original = versions.find((row) => row.version === 1);
    assert.ok(original, "version 1 row should still exist");
    assert.equal(original.instructions, "Original instructions.");
  });

  it("approving archive_child archives the target, while refusing a Captain action leaves the Avatar untouched", async () => {
    const archiveTarget = await createAvatar("Archive Target", "dirgha-fast", "Archive me.");
    await addToTeam(archiveTarget.id);
    const archiveApprovalId = await act("archive_child", archiveTarget.id);
    const archived = await decide(archiveApprovalId, "approve");
    assert.equal(archived.status, 200, JSON.stringify(archived.body));
    assert.equal(archived.body.approval.status, "approved");
    assert.deepEqual(archived.body.applied, {
      applied: true,
      tool: "archive_child",
      targetAvatarId: archiveTarget.id,
    });
    assert.equal((await getAvatar(archiveTarget.id)).status, "archived");

    const refusalTarget = await createAvatar("Refusal Target", "dirgha-fast", "Keep my model.");
    await addToTeam(refusalTarget.id);
    const refusalApprovalId = await act("set_child_model", refusalTarget.id, { model: "dirgha-large" });
    const before = await getAvatar(refusalTarget.id);

    const refused = await decide(refusalApprovalId, "refuse");
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
    assert.equal(refused.body.approval.id, refusalApprovalId);
    assert.equal(refused.body.approval.status, "refused");
    assert.deepEqual(refused.body.applied, { applied: false, error: "not_approved" });

    const afterRefusal = await getAvatar(refusalTarget.id);
    assert.deepEqual(afterRefusal, before);
    assert.equal(afterRefusal.model, "dirgha-fast");
  });

  it("replays a second identical decision without re-applying, and non-captain approvals never touch Avatars", async () => {
    const target = await createAvatar("Double Decide Target", "dirgha-fast", "Stable instructions.");
    await addToTeam(target.id);
    const approvalId = await act("set_child_model", target.id, { model: "dirgha-large" });

    const first = await decide(approvalId, "approve");
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.applied.applied, true);
    const afterFirst = await getAvatar(target.id);
    assert.equal(afterFirst.model, "dirgha-large");

    const second = await decide(approvalId, "approve");
    assert.equal(second.status, 200);
    assert.equal(second.headers.get("idempotency-replayed"), "true");
    assert.deepEqual(second.body.applied, first.body.applied);
    const afterSecond = await getAvatar(target.id);
    assert.deepEqual(afterSecond, afterFirst);
    assert.equal((await getVersions(target.id)).length, 1);

    // A generic S2 approval goes through the same decide route but is not a
    // Captain action: it approves cleanly and leaves every Avatar untouched.
    const actionInput = { command: "echo ok", cwd: "/srv/app" };
    const created = await api<any>(fx.server.baseUrl, "POST", "/api/v1/approvals", {
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
      body: {
        workspaceId: fx.workspaceId,
        tool: "shell",
        action: "exec",
        target: "build-host-01",
        input: actionInput,
        hostDigest: sha256Hex(canonicalizeJcs(actionInput)),
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const genericId = created.body.approval.id as string;

    const genericDecided = await decide(genericId, "approve");
    assert.equal(genericDecided.status, 200, JSON.stringify(genericDecided.body));
    assert.equal(genericDecided.body.approval.id, genericId);
    assert.equal(genericDecided.body.approval.status, "approved");
    assert.deepEqual(genericDecided.body.applied, { applied: false, error: "not_captain_action" });
    assert.deepEqual(await getAvatar(target.id), afterFirst);
  });

  it("applyApprovedCaptainAction fails closed on malformed, mismatched or missing inputs", async () => {
    const target = await createAvatar("Edge Target", "dirgha-fast", "Untouched.");
    const before = await getAvatar(target.id);

    const baseRow = (overrides: Partial<ApprovalRow>): ApprovalRow => ({
      id: "apr_edge",
      workspaceId: fx.workspaceId,
      tool: "avatar.captain",
      action: "set_child_model",
      target: target.id,
      inputJson: JSON.stringify({
        tool: "set_child_model",
        targetAvatarId: target.id,
        payload: { model: "dirgha-large" },
      }),
      hostDigest: "0".repeat(64),
      ruleId: null,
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
    const nowIso = "2026-01-01T00:00:10.000Z";
    const run = (overrides: Partial<ApprovalRow>) =>
      applyApprovedCaptainAction(fx.server.repo, baseRow(overrides), nowIso);

    assert.deepEqual(run({ status: "refused" }), { applied: false, error: "not_approved" });
    assert.deepEqual(run({ status: "pending" }), { applied: false, error: "not_approved" });
    assert.deepEqual(run({ tool: "shell" }), { applied: false, error: "not_captain_action" });
    assert.deepEqual(run({ inputJson: "not-json" }), { applied: false, error: "invalid_input" });
    assert.deepEqual(run({ inputJson: JSON.stringify({ tool: "set_child_model" }) }), {
      applied: false,
      tool: "set_child_model",
      error: "invalid_input",
    });
    assert.deepEqual(run({ action: "archive_child" }), {
      applied: false,
      tool: "set_child_model",
      targetAvatarId: target.id,
      error: "action_mismatch",
    });

    const missingTargetInput = {
      tool: "archive_child",
      targetAvatarId: "avt_missing",
      payload: null,
    };
    assert.deepEqual(
      run({
        action: "archive_child",
        target: "avt_missing",
        inputJson: JSON.stringify(missingTargetInput),
      }),
      { applied: false, tool: "archive_child", targetAvatarId: "avt_missing", error: "target_not_found" },
    );

    const unknownInput = { tool: "delete_child", targetAvatarId: target.id, payload: null };
    assert.deepEqual(
      run({ action: "delete_child", inputJson: JSON.stringify(unknownInput) }),
      { applied: false, tool: "delete_child", targetAvatarId: target.id, error: "unknown_tool" },
    );

    const instructionsInput = (payload: unknown) => ({
      action: "set_child_instructions",
      inputJson: JSON.stringify({ tool: "set_child_instructions", targetAvatarId: target.id, payload }),
    });
    for (const payload of [
      null,
      {},
      { instructions: "   " },
      { instructions: "x".repeat(20_001) },
    ]) {
      assert.deepEqual(run(instructionsInput(payload)), {
        applied: false,
        tool: "set_child_instructions",
        targetAvatarId: target.id,
        error: "invalid_instructions",
      });
    }

    for (const payload of [null, {}, { model: "" }, { model: "m".repeat(201) }]) {
      assert.deepEqual(
        run({ inputJson: JSON.stringify({ tool: "set_child_model", targetAvatarId: target.id, payload }) }),
        { applied: false, tool: "set_child_model", targetAvatarId: target.id, error: "invalid_model" },
      );
    }

    assert.deepEqual(await getAvatar(target.id), before);
    assert.equal((await getVersions(target.id)).length, 1);
  });
});
