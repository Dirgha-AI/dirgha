import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { api, cookieHeader, startTestServer, type TestServer } from "./support.ts";
import {
  addMember,
  addMemberOrFail,
  createWorkspace,
  loginUser,
  mintToken,
  mintTokenOrFail,
  registerUser,
  type ApiTokenDto,
  type WorkspaceDto,
} from "./auth-helpers.ts";

let server: TestServer;

before(async () => {
  server = await startTestServer();
});

after(async () => {
  await server.close();
});

interface MembersBody {
  members: Array<{ userId: string; email: string; role: string; createdAt: string }>;
}

test("creating a workspace needs CSRF and makes the caller its owner", async () => {
  const session = await registerUser(server, "owner1@example.com");

  const withoutCsrf = await api(server.baseUrl, "POST", "/api/v1/workspaces", {
    body: { name: "No Csrf Ltd" },
    cookie: session.cookie,
  });
  assert.equal(withoutCsrf.status, 403);

  const created = await api<{ workspace: WorkspaceDto }>(server.baseUrl, "POST", "/api/v1/workspaces", {
    body: { name: "Acme Robotics" },
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
  assert.equal(created.status, 201);
  const workspace = created.body.workspace;
  assert.equal(workspace.name, "Acme Robotics");
  assert.match(workspace.slug, /^acme-robotics-[0-9a-f]{6}$/);
  assert.equal(workspace.createdBy, session.user.id);
  assert.equal(workspace.role, "owner");
  assert.equal(server.repo.memberRole(workspace.id, session.user.id), "owner");
});

test("list workspaces returns each membership with its role", async () => {
  const owner = await registerUser(server, "lister@example.com");
  const member = await registerUser(server, "lister2@example.com");
  const workspace = await createWorkspace(server, owner, "Listed Workspace");
  await addMemberOrFail(server, owner, workspace.id, "lister2@example.com", "viewer");

  const ownerList = await api<{ workspaces: WorkspaceDto[] }>(server.baseUrl, "GET", "/api/v1/workspaces", {
    cookie: owner.cookie,
  });
  assert.equal(ownerList.status, 200);
  const ownerView = ownerList.body.workspaces.find((entry) => entry.id === workspace.id);
  assert.equal(ownerView?.role, "owner");

  const memberList = await api<{ workspaces: WorkspaceDto[] }>(server.baseUrl, "GET", "/api/v1/workspaces", {
    cookie: member.cookie,
  });
  assert.equal(memberList.body.workspaces.length, 1);
  assert.equal(memberList.body.workspaces[0]?.role, "viewer");

  const anonymous = await api(server.baseUrl, "GET", "/api/v1/workspaces");
  assert.equal(anonymous.status, 401);
});

test("the member list requires membership and is readable by a viewer", async () => {
  const owner = await registerUser(server, "roster-owner@example.com");
  const viewer = await registerUser(server, "roster-viewer@example.com");
  const outsider = await registerUser(server, "roster-outsider@example.com");
  const workspace = await createWorkspace(server, owner, "Roster");

  const asOutsider = await api(server.baseUrl, "GET", `/api/v1/workspaces/${workspace.id}/members`, {
    cookie: outsider.cookie,
  });
  assert.equal(asOutsider.status, 403);

  await addMemberOrFail(server, owner, workspace.id, "roster-viewer@example.com", "viewer");
  const asViewer = await api<MembersBody>(server.baseUrl, "GET", `/api/v1/workspaces/${workspace.id}/members`, {
    cookie: viewer.cookie,
  });
  assert.equal(asViewer.status, 200);
  const emails = asViewer.body.members.map((entry) => entry.email).sort();
  assert.deepEqual(emails, ["roster-owner@example.com", "roster-viewer@example.com"]);
  const viewerRow = asViewer.body.members.find((entry) => entry.email === "roster-viewer@example.com");
  assert.equal(viewerRow?.role, "viewer");
  assert.equal(viewerRow?.userId, viewer.user.id);
  assert.ok(viewerRow?.createdAt);
});

test("only admins add members, and never at a role above their own", async () => {
  const owner = await registerUser(server, "grant-owner@example.com");
  const admin = await registerUser(server, "grant-admin@example.com");
  await registerUser(server, "grant-newbie@example.com");
  const workspace = await createWorkspace(server, owner, "Grants");
  await addMemberOrFail(server, owner, workspace.id, "grant-admin@example.com", "admin");
  assert.equal(server.repo.memberRole(workspace.id, admin.user.id), "admin");

  const added = await addMember(server, admin, workspace.id, "grant-newbie@example.com", "viewer");
  assert.equal(added.status, 201);

  const aboveOwnRole = await addMember(server, admin, workspace.id, "grant-newbie@example.com", "owner");
  assert.equal(aboveOwnRole.status, 403);

  const unknownEmail = await addMember(server, admin, workspace.id, "nobody@example.com", "viewer");
  assert.equal(unknownEmail.status, 404);

  const viewerSession = await registerUser(server, "grant-viewer@example.com");
  await addMemberOrFail(server, admin, workspace.id, "grant-viewer@example.com", "viewer");
  const asViewer = await addMember(server, viewerSession, workspace.id, "grant-newbie@example.com", "viewer");
  assert.equal(asViewer.status, 403);
});

test("minting a token returns the plaintext exactly once, without the hash", async () => {
  const owner = await registerUser(server, "mint-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Mint");

  const { token, tokenRecord } = await mintTokenOrFail(server, owner, workspace.id, "ci-bot");
  assert.match(token, /^drg_live_[0-9A-Za-z]{24}$/);
  assert.equal(tokenRecord.tokenPrefix, token.slice(0, 12));
  assert.equal(tokenRecord.name, "ci-bot");
  assert.equal(tokenRecord.role, "approver");
  assert.equal(tokenRecord.workspaceId, workspace.id);
  assert.ok(!Object.hasOwn(tokenRecord, "tokenHash"));
  assert.ok(!JSON.stringify(tokenRecord).includes("tokenHash"));

  const stored = server.repo.listApiTokens(workspace.id)[0];
  assert.ok(stored);
  assert.match(stored.tokenHash, /^[0-9a-f]{64}$/);
  assert.notEqual(stored.tokenHash, token);
});

test("a second mint yields a different token, and no token may exceed the caller's role", async () => {
  const owner = await registerUser(server, "mint2-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Mint Two");

  const first = await mintTokenOrFail(server, owner, workspace.id, "first");
  const second = await mintTokenOrFail(server, owner, workspace.id, "second");
  assert.notEqual(first.token, second.token);
  assert.notEqual(first.tokenRecord.id, second.tokenRecord.id);

  await registerUser(server, "mint2-approver@example.com");
  await addMemberOrFail(server, owner, workspace.id, "mint2-approver@example.com", "approver");
  const approverLogin = await loginUser(server, "mint2-approver@example.com");
  assert.equal(approverLogin.status, 200);
  const approverSession = {
    user: approverLogin.body.user,
    csrfToken: approverLogin.body.csrfToken,
    expiresAt: approverLogin.body.expiresAt,
    cookie: cookieHeader(approverLogin.setCookie),
  };

  const tooHigh = await mintToken(server, approverSession, workspace.id, "overreach", "admin");
  assert.equal(tooHigh.status, 403);
  const forbiddenForApprover = await mintToken(server, approverSession, workspace.id, "any");
  assert.equal(forbiddenForApprover.status, 403);
});

test("a viewer cannot mint a token nor read the token list", async () => {
  const owner = await registerUser(server, "viewer-owner@example.com");
  const viewer = await registerUser(server, "viewer-token@example.com");
  const workspace = await createWorkspace(server, owner, "Viewer Tokens");
  await addMemberOrFail(server, owner, workspace.id, "viewer-token@example.com", "viewer");

  const mint = await mintToken(server, viewer, workspace.id, "nope");
  assert.equal(mint.status, 403);

  const list = await api(server.baseUrl, "GET", `/api/v1/workspaces/${workspace.id}/tokens`, {
    cookie: viewer.cookie,
  });
  assert.equal(list.status, 403);
});

test("a bearer token authenticates /auth/me and is confined to its workspace", async () => {
  const owner = await registerUser(server, "bearer-owner@example.com");
  const home = await createWorkspace(server, owner, "Bearer Home");
  const other = await createWorkspace(server, owner, "Bearer Other");
  const { token } = await mintTokenOrFail(server, owner, home.id, "gateway", "admin");

  const me = await api<{ user: { id: string }; workspaces: WorkspaceDto[] }>(server.baseUrl, "GET", "/api/v1/auth/me", {
    token,
  });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.id, owner.user.id);
  assert.equal(me.body.workspaces.length, 1);
  assert.equal(me.body.workspaces[0]?.id, home.id);
  assert.equal(me.body.workspaces[0]?.role, "admin");

  const otherMembers = await api(server.baseUrl, "GET", `/api/v1/workspaces/${other.id}/members`, { token });
  assert.equal(otherMembers.status, 403);

  const ownMembers = await api(server.baseUrl, "GET", `/api/v1/workspaces/${home.id}/members`, { token });
  assert.equal(ownMembers.status, 200);

  const mintOutside = await api(server.baseUrl, "POST", "/api/v1/tokens", {
    body: { workspaceId: other.id, name: "escape" },
    token,
  });
  assert.equal(mintOutside.status, 403);
});

test("token listing hides hashes and revoking kills the credential", async () => {
  const owner = await registerUser(server, "revoke-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Revoke");
  const { token, tokenRecord } = await mintTokenOrFail(server, owner, workspace.id, "to-revoke");

  const listed = await api<{ tokens: ApiTokenDto[] }>(
    server.baseUrl,
    "GET",
    `/api/v1/workspaces/${workspace.id}/tokens`,
    { cookie: owner.cookie },
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.body.tokens.length, 1);
  assert.equal(listed.body.tokens[0]?.id, tokenRecord.id);
  assert.ok(!JSON.stringify(listed.body).includes("tokenHash"));

  const revoked = await api(server.baseUrl, "DELETE", `/api/v1/workspaces/${workspace.id}/tokens/${tokenRecord.id}`, {
    cookie: owner.cookie,
    csrf: owner.csrfToken,
  });
  assert.equal(revoked.status, 204);

  const afterRevoke = await api(server.baseUrl, "GET", "/api/v1/auth/me", { token });
  assert.equal(afterRevoke.status, 401);

  const again = await api(server.baseUrl, "DELETE", `/api/v1/workspaces/${workspace.id}/tokens/${tokenRecord.id}`, {
    cookie: owner.cookie,
    csrf: owner.csrfToken,
  });
  assert.equal(again.status, 404);
});
