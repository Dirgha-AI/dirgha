/**
 * Invitations and seats: minting, listing, revocation, single-use acceptance,
 * attaching an existing account instead of duplicating it, and the seat limit
 * being enforced from real rows.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { sha256Hex } from "../src/lib/crypto.ts";
import { api, startTestServer } from "./support.ts";
import { addTeammate, seedTeam, uniqueEmail } from "./team-helpers.ts";
import { registerUser, TEST_PASSWORD, type AuthSession } from "./auth-helpers.ts";

interface InviteShape {
  id: string;
  email: string;
  role: string;
  tokenPrefix: string;
  expiresAt: string;
}

interface SeatsShape {
  limit: number;
  used: number;
  pending: number;
  available: number;
  plan: string;
}

test("self-hosted seat override applies only to community workspaces", async (t) => {
  const server = await startTestServer();
  server.config.selfHostedSeatLimit = 7;
  t.after(async () => server.close());
  const team = await seedTeam(server, "Self hosted seats");

  for (let index = 0; index < 6; index += 1) {
    const created = await api(server.baseUrl, "POST", `/api/v1/workspaces/${team.workspaceId}/invites`, {
      body: { email: uniqueEmail(`self-hosted-${index}`), role: "viewer" },
      cookie: team.owner.cookie,
      csrf: team.owner.csrfToken,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
  }

  const listed = await api<{ seats: SeatsShape }>(server.baseUrl, "GET", `/api/v1/workspaces/${team.workspaceId}/invites`, {
    cookie: team.owner.cookie,
  });
  assert.deepEqual(listed.body.seats, { limit: 7, used: 1, pending: 6, available: 0, plan: "community" });

  const overflow = await api(server.baseUrl, "POST", `/api/v1/workspaces/${team.workspaceId}/invites`, {
    body: { email: uniqueEmail("self-hosted-overflow"), role: "viewer" },
    cookie: team.owner.cookie,
    csrf: team.owner.csrfToken,
  });
  assert.equal(overflow.status, 409);
});

test("invites and seats", async (t) => {
  const server = await startTestServer();

  t.after(async () => {
    await server.close();
  });

  const invite = (
    session: AuthSession,
    workspaceId: string,
    email: string,
    role = "approver",
    expiresInSeconds?: number,
  ) =>
    api<{ invite: InviteShape; token: string; acceptUrl: string }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/invites`,
      {
        body: { email, role, ...(expiresInSeconds ? { expiresInSeconds } : {}) },
        cookie: session.cookie,
        csrf: session.csrfToken,
      },
    );

  const seats = async (session: AuthSession, workspaceId: string) => {
    const listed = await api<{ invites: InviteShape[]; seats: SeatsShape }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/invites`,
      { cookie: session.cookie },
    );
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    return listed.body;
  };

  await t.test("mints a single-use token and reports real seat arithmetic", async () => {
    const team = await seedTeam(server, "Invite workspace");
    const email = uniqueEmail("invitee");
    const created = await invite(team.owner, team.workspaceId, email, "approver");
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.match(created.body.token, /^dri_[0-9A-Za-z]{32}$/);
    assert.equal(created.body.invite.email, email);
    assert.equal(created.body.invite.role, "approver");
    assert.match(created.body.invite.tokenPrefix, /^dri_[0-9A-Za-z]{8}$/);
    assert.match(created.body.acceptUrl, /\/api\/v1\/auth\/accept-invite$/);

    const stored = server.repo.db
      .prepare("SELECT COUNT(*) AS total FROM workspace_invites WHERE token_hash = ?")
      .get(created.body.token) as { total: number };
    assert.equal(Number(stored.total), 0, "the plaintext token is never stored");
    assert.equal(server.repo.inviteByHash(sha256Hex(created.body.token))?.id, created.body.invite.id);

    const listed = await seats(team.owner, team.workspaceId);
    assert.equal(listed.invites.length, 1);
    assert.deepEqual(listed.seats, { limit: 5, used: 1, pending: 1, available: 3, plan: "community" });
  });

  await t.test("accepting with a password creates exactly one account and grants the role", async () => {
    const team = await seedTeam(server, "Accept workspace");
    const email = uniqueEmail("newbie");
    const created = await invite(team.owner, team.workspaceId, email, "approver");
    assert.equal(created.status, 201);

    const noPassword = await api(server.baseUrl, "POST", "/api/v1/auth/accept-invite", {
      body: { token: created.body.token },
    });
    assert.equal(noPassword.status, 400);
    assert.equal((noPassword.body as unknown as { error: { code: string } }).error.code, "password_required");

    const accepted = await api<{
      user: { id: string; email: string };
      workspace: { id: string; role: string; created: boolean };
      csrfToken: string;
    }>(server.baseUrl, "POST", "/api/v1/auth/accept-invite", {
      body: { token: created.body.token, password: TEST_PASSWORD, name: "Newbie" },
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.user.email, email);
    assert.equal(accepted.body.workspace.role, "approver");
    assert.equal(accepted.body.workspace.created, true);
    assert.ok(accepted.setCookie.length >= 2, "acceptance issues a session");

    const cookie = accepted.setCookie.map((value) => value.split(";")[0]).join("; ");
    const workspaces = await api<{ workspaces: Array<{ id: string; role: string }> }>(
      server.baseUrl,
      "GET",
      "/api/v1/workspaces",
      { cookie },
    );
    assert.equal(workspaces.body.workspaces.find((entry) => entry.id === team.workspaceId)?.role, "approver");

    const reuse = await api(server.baseUrl, "POST", "/api/v1/auth/accept-invite", {
      body: { token: created.body.token, password: TEST_PASSWORD },
    });
    assert.equal(reuse.status, 404);
    assert.equal((reuse.body as unknown as { error: { code: string } }).error.code, "invite_unavailable");
  });

  await t.test("attaches an existing account instead of creating a duplicate", async () => {
    const team = await seedTeam(server, "Attach workspace");
    const existing = await registerUser(server, uniqueEmail("existing"), { name: "Existing" });
    const created = await invite(team.owner, team.workspaceId, existing.user.email, "admin");
    assert.equal(created.status, 201);

    const accepted = await api<{ user: { id: string }; workspace: { role: string; created: boolean } }>(
      server.baseUrl,
      "POST",
      "/api/v1/auth/accept-invite",
      { body: { token: created.body.token } },
    );
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.user.id, existing.user.id, "the existing user was attached, not duplicated");
    assert.equal(accepted.body.workspace.created, false);
    assert.equal(accepted.body.workspace.role, "admin");

    const duplicates = server.repo.db
      .prepare("SELECT COUNT(*) AS total FROM users WHERE email = ?")
      .get(existing.user.email) as { total: number };
    assert.equal(Number(duplicates.total), 1);
  });

  await t.test("refuses an invite past the seat limit with a typed error", async () => {
    const team = await seedTeam(server, "Seat workspace");
    assert.equal((await seats(team.owner, team.workspaceId)).seats.limit, 5);

    for (let index = 0; index < 4; index += 1) {
      const created = await invite(team.owner, team.workspaceId, uniqueEmail(`seat${index}`), "viewer");
      assert.equal(created.status, 201, `invite ${index}`);
    }
    assert.deepEqual((await seats(team.owner, team.workspaceId)).seats, {
      limit: 5,
      used: 1,
      pending: 4,
      available: 0,
      plan: "community",
    });

    const over = await invite(team.owner, team.workspaceId, uniqueEmail("overflow"), "viewer");
    assert.equal(over.status, 409);
    const error = (over.body as unknown as { error: { code: string; details?: Record<string, number> } }).error;
    assert.equal(error.code, "seat_limit_reached");
    assert.deepEqual(error.details, { limit: 5, used: 1, pending: 4 });

    // A real plan upgrade raises the limit, because the limit is a stored value.
    server.repo.upgradeWorkspacePlan({
      workspaceId: team.workspaceId,
      plan: "team",
      provider: "stripe",
      updatedAt: new Date().toISOString(),
    });
    const afterUpgrade = await invite(team.owner, team.workspaceId, uniqueEmail("now-fits"), "viewer");
    assert.equal(afterUpgrade.status, 201, JSON.stringify(afterUpgrade.body));
    assert.equal((await seats(team.owner, team.workspaceId)).seats.limit, 25);

    server.repo.upgradeWorkspacePlan({
      workspaceId: team.workspaceId,
      plan: "enterprise",
      provider: "stripe",
      updatedAt: new Date().toISOString(),
    });
    const enterprise = await seats(team.owner, team.workspaceId);
    assert.equal(enterprise.seats.plan, "enterprise");
    assert.equal(enterprise.seats.limit, 1_000_000, "enterprise is effectively unlimited");
  });

  await t.test("refuses duplicate members, duplicate pending invites and roles above the caller", async () => {
    const team = await seedTeam(server, "Duplicate workspace");
    const already = await addTeammate(server, team, "viewer", "already");

    const memberInvite = await invite(team.owner, team.workspaceId, already.user.email, "viewer");
    assert.equal(memberInvite.status, 409, "already a member");
    assert.equal((memberInvite.body as unknown as { error: { code: string } }).error.code, "conflict");

    const target = await registerUser(server, uniqueEmail("dupe"));
    const first = await invite(team.owner, team.workspaceId, target.user.email, "viewer");
    assert.equal(first.status, 201);
    const twice = await invite(team.owner, team.workspaceId, target.user.email, "viewer");
    assert.equal(twice.status, 409, "duplicate pending invite");

    const admin = await addTeammate(server, team, "admin", "admin");
    const tooHigh = await invite(admin, team.workspaceId, uniqueEmail("owner-attempt"), "owner");
    assert.equal(tooHigh.status, 403, "an admin cannot invite an owner");
  });

  await t.test("revoking frees the seat and kills the token", async () => {
    const team = await seedTeam(server, "Revoke workspace");
    const created = await invite(team.owner, team.workspaceId, uniqueEmail("revoked"), "viewer");
    assert.equal(created.status, 201);

    const revoked = await api(
      server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${team.workspaceId}/invites/${created.body.invite.id}`,
      { cookie: team.owner.cookie, csrf: team.owner.csrfToken },
    );
    assert.equal(revoked.status, 204);

    const after = await seats(team.owner, team.workspaceId);
    assert.equal(after.seats.pending, 0);
    assert.equal(after.seats.available, 4);
    assert.equal(after.invites.length, 0);

    const accepted = await api(server.baseUrl, "POST", "/api/v1/auth/accept-invite", {
      body: { token: created.body.token, password: TEST_PASSWORD },
    });
    assert.equal(accepted.status, 404);

    const again = await api(
      server.baseUrl,
      "DELETE",
      `/api/v1/workspaces/${team.workspaceId}/invites/${created.body.invite.id}`,
      { cookie: team.owner.cookie, csrf: team.owner.csrfToken },
    );
    assert.equal(again.status, 404, "revoking twice is a 404, not a silent success");
  });

  await t.test("reports an expired invite as gone rather than missing", async () => {
    const team = await seedTeam(server, "Expiry workspace");
    const created = await invite(team.owner, team.workspaceId, uniqueEmail("late"), "viewer");
    server.repo.db
      .prepare("UPDATE workspace_invites SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), created.body.invite.id);

    const accepted = await api(server.baseUrl, "POST", "/api/v1/auth/accept-invite", {
      body: { token: created.body.token, password: TEST_PASSWORD },
    });
    assert.equal(accepted.status, 410);
    assert.equal((accepted.body as unknown as { error: { code: string } }).error.code, "invite_expired");

    const listed = await seats(team.owner, team.workspaceId);
    assert.equal(listed.invites.length, 0, "an expired invite is not pending");
    assert.equal(listed.seats.pending, 0);
  });

  await t.test("keeps invitation management to admins", async () => {
    const team = await seedTeam(server, "Admin-only workspace");
    const approver = await addTeammate(server, team, "approver", "approver-inviter");
    const denied = await invite(approver, team.workspaceId, uniqueEmail("nope"), "viewer");
    assert.equal(denied.status, 403);

    const listed = await api(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${team.workspaceId}/invites`,
      { cookie: approver.cookie },
    );
    assert.equal(listed.status, 403);
  });
});
