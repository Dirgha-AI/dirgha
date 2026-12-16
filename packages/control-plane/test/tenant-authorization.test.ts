/**
 * Cross-tenant authorization regressions for W99.
 *
 * Every probe uses two real users and two real workspaces. Positive controls
 * prove the authorized path still works before a negative probe closes the
 * corresponding gap.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sha256Hex } from "../src/lib/crypto.ts";
import {
  addMemberOrFail,
  createWorkspace,
  mintTokenOrFail,
  registerUser,
  type AuthSession,
  type WorkspaceDto,
} from "./auth-helpers.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

let server: TestServer;
let sequence = 0;

before(async () => {
  server = await startTestServer();
});

after(async () => {
  await server.close();
});

interface Tenant {
  owner: AuthSession;
  workspace: WorkspaceDto;
}

async function tenant(label: string): Promise<Tenant> {
  const suffix = `${label}-${(sequence += 1)}`;
  const owner = await registerUser(server, `${suffix}-owner@example.test`);
  const workspace = await createWorkspace(server, owner, `${suffix} workspace`);
  return { owner, workspace };
}

async function authMe(session: AuthSession): Promise<number> {
  const result = await api(server.baseUrl, "GET", "/api/v1/auth/me", { cookie: session.cookie });
  return result.status;
}

async function tokenMe(token: string): Promise<number> {
  const result = await api(server.baseUrl, "GET", "/api/v1/auth/me", { token });
  return result.status;
}

test("API tokens recheck membership and revocation preserves other active members", async () => {
  const a = await tenant("token-a");
  const b = await tenant("token-b");
  const member = await registerUser(server, `token-member-${sequence}@example.test`);
  await addMemberOrFail(server, a.owner, a.workspace.id, member.user.email, "admin");

  const memberToken = await mintTokenOrFail(server, member, a.workspace.id, "member-admin", "admin");
  const ownerToken = await mintTokenOrFail(server, a.owner, a.workspace.id, "owner-active", "viewer");
  const otherTenantToken = await mintTokenOrFail(server, b.owner, b.workspace.id, "other-active", "admin");

  assert.equal(await tokenMe(memberToken.token), 200, "an active member token works");
  assert.equal(await tokenMe(ownerToken.token), 200, "an unrelated active member token works");
  assert.equal(await tokenMe(otherTenantToken.token), 200, "the other tenant token works");

  await addMemberOrFail(server, a.owner, a.workspace.id, member.user.email, "viewer");
  assert.ok(server.repo.apiTokenById(memberToken.tokenRecord.id)?.revokedAt, "demotion revokes creator tokens");
  assert.equal(await tokenMe(memberToken.token), 401, "the demoted member token fails closed");
  assert.equal(await tokenMe(ownerToken.token), 200, "demotion does not revoke another member's token");
  assert.equal(await tokenMe(otherTenantToken.token), 200, "demotion does not cross tenants");

  await addMemberOrFail(server, a.owner, a.workspace.id, member.user.email, "admin");
  const removedToken = await mintTokenOrFail(server, member, a.workspace.id, "member-before-removal", "admin");
  assert.equal(await tokenMe(removedToken.token), 200);
  const removedAt = new Date().toISOString();
  assert.equal(server.repo.removeMember(a.workspace.id, member.user.id, removedAt), 1);
  assert.equal(server.repo.apiTokenById(removedToken.tokenRecord.id)?.revokedAt, removedAt);
  assert.equal(await tokenMe(removedToken.token), 401, "membership removal revokes the token");
  assert.equal(await tokenMe(ownerToken.token), 200, "removal preserves unrelated active tokens");
});

test("a token whose membership disappeared out-of-band is revoked on use", async () => {
  const a = await tenant("stale-token-a");
  const b = await tenant("stale-token-b");
  const member = await registerUser(server, `stale-token-member-${sequence}@example.test`);
  await addMemberOrFail(server, a.owner, a.workspace.id, member.user.email, "admin");
  const secret = `drg_live_stale_${sequence}`;
  const token = server.repo.createApiToken({
    id: `tok_stale_${sequence}`,
    workspaceId: a.workspace.id,
    name: "stale-token",
    tokenPrefix: secret.slice(0, 12),
    tokenHash: sha256Hex(secret),
    role: "admin",
    createdBy: member.user.id,
    createdAt: new Date().toISOString(),
  });
  const other = await mintTokenOrFail(server, b.owner, b.workspace.id, "other-active", "admin");

  // Bypass the repository mutation to model a database restored from an older
  // backup or an out-of-band administrative change.
  server.repo.db.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(a.workspace.id, member.user.id);

  assert.equal(await tokenMe(secret), 401, "current membership is authoritative");
  assert.ok(server.repo.apiTokenById(token.id)?.revokedAt, "the stale credential is retired");
  assert.equal(await tokenMe(other.token), 200, "the other tenant is unaffected");
});

test("SCIM role demotion and deprovisioning revoke workspace API tokens", async () => {
  const a = await tenant("scim-token-a");
  const b = await tenant("scim-token-b");
  const member = await registerUser(server, `scim-token-member-${sequence}@example.test`);
  await addMemberOrFail(server, a.owner, a.workspace.id, member.user.email, "admin");
  const other = await mintTokenOrFail(server, b.owner, b.workspace.id, "other-active", "admin");
  const scimToken = "scim-token-regression-bearer-0123456789";
  process.env.DIRGHA_SCIM_WORKSPACE_ID = a.workspace.id;
  process.env.DIRGHA_SCIM_BEARER_TOKEN = scimToken;

  const scim = (method: string, path: string, body?: unknown) =>
    api(server.baseUrl, method, path, {
      body,
      headers: { authorization: `Bearer ${scimToken}` },
    });

  try {
    const first = await mintTokenOrFail(server, member, a.workspace.id, "before-scim-demotion", "admin");
    assert.equal(await tokenMe(first.token), 200);

    const demoted = await scim("PATCH", `/scim/v2/Users/${member.user.id}`, {
      Operations: [{ op: "replace", path: "roles", value: [{ value: "viewer" }] }],
    });
    assert.equal(demoted.status, 200, JSON.stringify(demoted.body));
    assert.ok(server.repo.apiTokenById(first.tokenRecord.id)?.revokedAt, "SCIM demotion revokes tokens");
    assert.equal(await tokenMe(first.token), 401);

    await addMemberOrFail(server, a.owner, a.workspace.id, member.user.email, "admin");
    const second = await mintTokenOrFail(server, member, a.workspace.id, "before-scim-removal", "admin");
    assert.equal(await tokenMe(second.token), 200);
    assert.equal(await authMe(member), 200);

    const removed = await scim("PATCH", `/scim/v2/Users/${member.user.id}`, {
      Operations: [{ op: "replace", path: "active", value: false }],
    });
    assert.equal(removed.status, 200);
    assert.equal(server.repo.memberRole(a.workspace.id, member.user.id), undefined);
    assert.ok(server.repo.apiTokenById(second.tokenRecord.id)?.revokedAt, "SCIM deprovision revokes tokens");
    assert.equal(await tokenMe(second.token), 401);
    assert.equal(await authMe(member), 401, "SCIM deprovision still revokes sessions");
    assert.equal(await tokenMe(other.token), 200, "another tenant token remains active");
  } finally {
    delete process.env.DIRGHA_SCIM_WORKSPACE_ID;
    delete process.env.DIRGHA_SCIM_BEARER_TOKEN;
  }
});

test("chat quota requires workspace viewer access and cannot create another tenant plan", async () => {
  const a = await tenant("quota-a");
  const b = await tenant("quota-b");
  const viewer = await registerUser(server, `quota-viewer-${sequence}@example.test`);
  await addMemberOrFail(server, a.owner, a.workspace.id, viewer.user.email, "viewer");

  const own = await api<{ plan: string; used: number }>(
    server.baseUrl,
    "GET",
    `/api/v1/chat/quota?workspaceId=${a.workspace.id}`,
    { cookie: viewer.cookie },
  );
  assert.equal(own.status, 200, "a workspace viewer can read its quota");
  assert.equal(own.body.plan, "community");

  const crossRead = await api(
    server.baseUrl,
    "GET",
    `/api/v1/chat/quota?workspaceId=${b.workspace.id}`,
    { cookie: a.owner.cookie },
  );
  assert.equal(crossRead.status, 403);
  assert.equal(server.repo.workspacePlan(b.workspace.id), undefined, "denied read did not create a plan");

  server.repo.upgradeWorkspacePlan({
    workspaceId: b.workspace.id,
    plan: "team",
    provider: "mock",
    updatedAt: new Date().toISOString(),
  });
  const before = server.repo.workspacePlan(b.workspace.id);
  const crossReadPaid = await api(
    server.baseUrl,
    "GET",
    `/api/v1/chat/quota?workspaceId=${b.workspace.id}`,
    { cookie: viewer.cookie },
  );
  assert.equal(crossReadPaid.status, 403);
  assert.deepEqual(server.repo.workspacePlan(b.workspace.id), before, "denied read did not mutate the plan");

  const missing = await api(server.baseUrl, "GET", "/api/v1/chat/quota", { cookie: a.owner.cookie });
  assert.equal(missing.status, 400);
});

test("artifact publish and delete require admin and stay inside their workspace", async () => {
  const a = await tenant("artifact-a");
  const b = await tenant("artifact-b");
  const viewer = await registerUser(server, `artifact-viewer-${sequence}@example.test`);
  const approver = await registerUser(server, `artifact-approver-${sequence}@example.test`);
  const admin = await registerUser(server, `artifact-admin-${sequence}@example.test`);
  await addMemberOrFail(server, a.owner, a.workspace.id, viewer.user.email, "viewer");
  await addMemberOrFail(server, a.owner, a.workspace.id, approver.user.email, "approver");
  await addMemberOrFail(server, a.owner, a.workspace.id, admin.user.email, "admin");

  const publish = (session: AuthSession) =>
    api<{ artifact: { slug: string } }>(server.baseUrl, "POST", "/api/v1/artifacts/publish", {
      body: { workspaceId: a.workspace.id, title: "Tenant report", kind: "html", code: "<h1>secret</h1>" },
      cookie: session.cookie,
      csrf: session.csrfToken,
    });

  assert.equal((await publish(viewer)).status, 403, "viewers cannot publish publicly");
  assert.equal((await publish(approver)).status, 403, "approvers cannot publish publicly");
  const created = await publish(admin);
  assert.equal(created.status, 201, "admins retain publish access");
  const slug = created.body.artifact.slug;

  const crossDelete = await api(
    server.baseUrl,
    "DELETE",
    `/api/v1/artifacts/${slug}?workspaceId=${a.workspace.id}`,
    { cookie: b.owner.cookie, csrf: b.owner.csrfToken },
  );
  assert.equal(crossDelete.status, 403, "another tenant cannot delete the artifact");
  assert.equal((await fetch(`${server.baseUrl}/api/v1/artifacts/public/${slug}`)).status, 200);

  const wrongWorkspace = await api(
    server.baseUrl,
    "DELETE",
    `/api/v1/artifacts/${slug}?workspaceId=${b.workspace.id}`,
    { cookie: b.owner.cookie, csrf: b.owner.csrfToken },
  );
  assert.equal(wrongWorkspace.status, 404, "the delete is scoped by workspace as well as slug");
  assert.equal((await fetch(`${server.baseUrl}/api/v1/artifacts/public/${slug}`)).status, 200);

  const viewerDelete = await api(
    server.baseUrl,
    "DELETE",
    `/api/v1/artifacts/${slug}?workspaceId=${a.workspace.id}`,
    { cookie: viewer.cookie, csrf: viewer.csrfToken },
  );
  assert.equal(viewerDelete.status, 403, "viewers cannot delete published artifacts");

  const deleted = await api(
    server.baseUrl,
    "DELETE",
    `/api/v1/artifacts/${slug}?workspaceId=${a.workspace.id}`,
    { cookie: admin.cookie, csrf: admin.csrfToken },
  );
  assert.equal(deleted.status, 204, "an admin can delete a workspace artifact");
  assert.equal((await fetch(`${server.baseUrl}/api/v1/artifacts/public/${slug}`)).status, 404);
  const listed = await api<{ artifacts: Array<{ slug: string }> }>(
    server.baseUrl,
    "GET",
    `/api/v1/artifacts?workspaceId=${a.workspace.id}`,
    { cookie: admin.cookie },
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.body.artifacts.some((artifact) => artifact.slug === slug), false);
});
