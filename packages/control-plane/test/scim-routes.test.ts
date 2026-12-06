/**
 * SCIM 2.0 provisioning tests over the real HTTP app.
 *
 * The deployment configuration is read from the environment on each request, so
 * a test can exercise the fail-closed path (503), the auth path (401) and the
 * provisioned path (200) against one booted server. The configured workspace is
 * the tenant boundary: accounts outside it are invisible.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  registerUser,
  type AuthSession,
  type WorkspaceDto,
} from "./auth-helpers.ts";

const SCIM_TOKEN = "scim-test-bearer-token-0123456789";
const SCIM_HEADERS = { authorization: `Bearer ${SCIM_TOKEN}` };

let server: TestServer;
let owner: AuthSession;
let workspace: WorkspaceDto;

function configureScim(workspaceId: string): void {
  process.env.DIRGHA_SCIM_WORKSPACE_ID = workspaceId;
  process.env.DIRGHA_SCIM_BEARER_TOKEN = SCIM_TOKEN;
}

function clearScim(): void {
  delete process.env.DIRGHA_SCIM_WORKSPACE_ID;
  delete process.env.DIRGHA_SCIM_BEARER_TOKEN;
}

before(async () => {
  server = await startTestServer();
  owner = await registerUser(server, "scim-owner@example.com");
  workspace = await createWorkspace(server, owner, "SCIM Tenant");
});

after(async () => {
  clearScim();
  await server.close();
});

function scim(method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) {
  return api(server.baseUrl, method, path, {
    body: options.body,
    headers: { ...SCIM_HEADERS, ...options.headers },
  });
}

interface ScimUserBody {
  id: string;
  userName: string;
  active: boolean;
  roles: Array<{ value: string }>;
  schemas: string[];
  meta: { resourceType: string };
}

interface ScimListBody {
  totalResults: number;
  itemsPerPage: number;
  startIndex: number;
  Resources: ScimUserBody[];
}

async function provisionUser(email: string, roles?: unknown): Promise<ScimUserBody> {
  const body: Record<string, unknown> = { userName: email, displayName: email.split("@")[0] };
  if (roles !== undefined) body.roles = roles;
  const result = await scim("POST", "/scim/v2/Users", { body });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body as ScimUserBody;
}

test("SCIM fails closed with 503 when unconfigured", async () => {
  clearScim();

  const users = await scim("GET", "/scim/v2/Users");
  assert.equal(users.status, 503);
  assert.equal((users.body as { error: { code: string } }).error.code, "scim_not_configured");

  // Configuration is checked before authentication, so even a bearer gets 503.
  const config = await scim("GET", "/scim/v2/ServiceProviderConfig");
  assert.equal(config.status, 503);
});

test("a missing or wrong bearer is 401 and the service document describes patch", async () => {
  configureScim(workspace.id);

  const anonymous = await api(server.baseUrl, "GET", "/scim/v2/Users");
  assert.equal(anonymous.status, 401);

  const wrong = await api(server.baseUrl, "GET", "/scim/v2/Users", {
    headers: { authorization: "Bearer not-the-token-0123456789" },
  });
  assert.equal(wrong.status, 401);

  const document = await api<{
    schemas: string[];
    patch: { supported: boolean };
    filter: { supported: boolean };
    authenticationSchemes: Array<{ type: string }>;
  }>(server.baseUrl, "GET", "/scim/v2/ServiceProviderConfig", { headers: SCIM_HEADERS });
  assert.equal(document.status, 200);
  assert.equal(document.headers.get("content-type"), "application/scim+json; charset=utf-8");
  assert.equal(document.body.patch.supported, true);
  assert.equal(document.body.filter.supported, true);
  assert.equal(document.body.authenticationSchemes[0]?.type, "oauthbearertoken");
});

test("user listing is scoped to the configured workspace and supports filters", async () => {
  configureScim(workspace.id);
  const outsider = await registerUser(server, "scim-outsider@example.com");
  await createWorkspace(server, outsider, "Other SCIM Tenant");

  const all = await scim("GET", "/scim/v2/Users");
  assert.equal(all.status, 200);
  const list = all.body as ScimListBody;
  const names = list.Resources.map((resource) => resource.userName);
  assert.equal(names.includes("scim-owner@example.com"), true);
  assert.equal(names.includes("scim-outsider@example.com"), false);
  assert.equal(list.totalResults, list.Resources.length);

  const filtered = await scim(
    "GET",
    `/scim/v2/Users?filter=${encodeURIComponent('userName eq "scim-owner@example.com"')}`,
  );
  assert.equal(filtered.status, 200);
  const filteredList = filtered.body as ScimListBody;
  assert.equal(filteredList.totalResults, 1);
  assert.equal(filteredList.Resources[0]?.userName, "scim-owner@example.com");

  const page = await scim("GET", "/scim/v2/Users?startIndex=1&count=1");
  assert.equal(page.status, 200);
  const pageList = page.body as ScimListBody;
  assert.equal(pageList.itemsPerPage, 1);
  assert.equal(pageList.Resources.length, 1);

  const unsupported = await scim("GET", `/scim/v2/Users?filter=${encodeURIComponent('emails eq "x"')}`);
  assert.equal(unsupported.status, 400);
  assert.equal(
    (unsupported.body as { error: { details: { scimType: string } } }).error.details.scimType,
    "invalidFilter",
  );

  const crossTenant = await scim("GET", `/scim/v2/Users/${outsider.user.id}`);
  assert.equal(crossTenant.status, 404);
});

test("POST /Users provisions a passwordless account and never grants owner", async () => {
  configureScim(workspace.id);

  const provisioned = await provisionUser("provisioned@example.com", ["approver"]);
  assert.equal(provisioned.userName, "provisioned@example.com");
  assert.equal(provisioned.active, true);
  assert.equal(provisioned.roles[0]?.value, "approver");
  assert.equal(provisioned.meta.resourceType, "User");

  const stored = server.repo.userByEmail("provisioned@example.com");
  assert.equal(stored?.passwordHash, "!oauth", "a provisioned account has no local password");
  assert.equal(server.repo.memberRole(workspace.id, stored?.id as string), "approver");

  const duplicate = await scim("POST", "/scim/v2/Users", { body: { userName: "provisioned@example.com" } });
  assert.equal(duplicate.status, 409);

  const escalation = await scim("POST", "/scim/v2/Users", {
    body: { userName: "escalate@example.com", roles: ["owner"] },
  });
  assert.equal(escalation.status, 403);
  assert.equal((escalation.body as { error: { code: string } }).error.code, "scim_owner_forbidden");
  assert.equal(server.repo.userByEmail("escalate@example.com"), undefined, "refusal wrote nothing");
});

test("PATCH /Users changes roles, deprovisions and revokes sessions", async () => {
  configureScim(workspace.id);

  const target = await provisionUser("patch-target@example.com", ["viewer"]);
  assert.equal(server.repo.memberRole(workspace.id, target.id), "viewer");

  const promoted = await scim("PATCH", `/scim/v2/Users/${target.id}`, {
    body: { Operations: [{ op: "replace", path: "roles", value: [{ value: "admin" }] }] },
  });
  assert.equal(promoted.status, 200);
  assert.equal((promoted.body as ScimUserBody).roles[0]?.value, "admin");
  assert.equal(server.repo.memberRole(workspace.id, target.id), "admin");

  const removed = await scim("PATCH", `/scim/v2/Users/${target.id}`, {
    body: { Operations: [{ op: "replace", path: "active", value: false }] },
  });
  assert.equal(removed.status, 200);
  assert.equal((removed.body as ScimUserBody).active, false);
  assert.equal(server.repo.memberRole(workspace.id, target.id), undefined);
  const gone = await scim("GET", `/scim/v2/Users/${target.id}`);
  assert.equal(gone.status, 404);

  // An open session dies with the deprovision.
  const sessionUser = await registerUser(server, "scim-session@example.com");
  await addMemberOrFail(server, owner, workspace.id, sessionUser.user.email, "viewer");
  const beforeDeprovision = await api(server.baseUrl, "GET", "/api/v1/workspaces", {
    cookie: sessionUser.cookie,
  });
  assert.equal(beforeDeprovision.status, 200);
  const deprovisioned = await scim("PATCH", `/scim/v2/Users/${sessionUser.user.id}`, {
    body: { Operations: [{ op: "replace", path: "active", value: false }] },
  });
  assert.equal(deprovisioned.status, 200);
  const afterDeprovision = await api(server.baseUrl, "GET", "/api/v1/workspaces", {
    cookie: sessionUser.cookie,
  });
  assert.equal(afterDeprovision.status, 401);

  // The owner cannot be deprovisioned or re-roled through SCIM.
  const ownerPatch = await scim("PATCH", `/scim/v2/Users/${owner.user.id}`, {
    body: { Operations: [{ op: "replace", path: "active", value: false }] },
  });
  assert.equal(ownerPatch.status, 403);
  assert.equal(server.repo.memberRole(workspace.id, owner.user.id), "owner");

  const ownerDemote = await scim("PATCH", `/scim/v2/Users/${owner.user.id}`, {
    body: { Operations: [{ op: "replace", path: "roles", value: [{ value: "admin" }] }] },
  });
  assert.equal(ownerDemote.status, 403);
  assert.equal(server.repo.memberRole(workspace.id, owner.user.id), "owner");

  const unsupported = await scim("PATCH", `/scim/v2/Users/${owner.user.id}`, {
    body: { Operations: [{ op: "replace", path: "nickName", value: "x" }] },
  });
  assert.equal(unsupported.status, 400);
});

test("Groups are role groups and cannot reach owner", async () => {
  configureScim(workspace.id);

  const groups = await scim("GET", "/scim/v2/Groups");
  assert.equal(groups.status, 200);
  const groupList = groups.body as { totalResults: number; Resources: Array<{ id: string }> };
  assert.equal(groupList.totalResults, 4);
  assert.deepEqual(
    groupList.Resources.map((group) => group.id).sort(),
    ["role-admin", "role-approver", "role-owner", "role-viewer"],
  );

  const first = await registerUser(server, "scim-group-member@example.com");
  const second = await registerUser(server, "scim-group-second@example.com");

  const created = await scim("POST", "/scim/v2/Groups", {
    body: { displayName: "admins", members: [{ value: first.user.id }] },
  });
  assert.equal(created.status, 201);
  assert.equal(server.repo.memberRole(workspace.id, first.user.id), "admin");

  const single = await scim("GET", "/scim/v2/Groups/role-admin");
  assert.equal(single.status, 200);
  assert.equal((single.body as { id: string }).id, "role-admin");

  const added = await scim("PATCH", "/scim/v2/Groups/role-admin", {
    body: { Operations: [{ op: "add", path: "members", value: [{ value: second.user.id }] }] },
  });
  assert.equal(added.status, 200);
  assert.equal(server.repo.memberRole(workspace.id, second.user.id), "admin");
  const adminGroup = added.body as { members: Array<{ value: string }> };
  assert.equal(adminGroup.members.some((member) => member.value === second.user.id), true);

  const memberRemoved = await scim("PATCH", "/scim/v2/Groups/role-admin", {
    body: {
      Operations: [{ op: "remove", path: `members[value eq "${second.user.id}"]` }],
    },
  });
  assert.equal(memberRemoved.status, 200);
  assert.equal(server.repo.memberRole(workspace.id, second.user.id), undefined);

  const ownerGroup = await scim("POST", "/scim/v2/Groups", {
    body: { displayName: "owners", members: [{ value: first.user.id }] },
  });
  assert.equal(ownerGroup.status, 403);
  assert.equal(server.repo.memberRole(workspace.id, first.user.id), "admin");

  const ownerRemove = await scim("PATCH", "/scim/v2/Groups/role-owner", {
    body: {
      Operations: [{ op: "remove", path: `members[value eq "${owner.user.id}"]` }],
    },
  });
  assert.equal(ownerRemove.status, 403);
  assert.equal(server.repo.memberRole(workspace.id, owner.user.id), "owner");

  const unknown = await scim("POST", "/scim/v2/Groups", {
    body: { displayName: "admins", members: [{ value: "usr_does_not_exist" }] },
  });
  assert.equal(unknown.status, 404);
});
