/**
 * Executable control-plane RBAC matrix for enterprise security review.
 *
 * Required rank by route, read from the handlers' guard calls:
 *
 * | Route | Handler guard | Required rank |
 * | --- | --- | --- |
 * | GET /api/v1/auth/me | requireIdentity | authenticated |
 * | GET /api/v1/traces | requireWorkspaceRole(..., "viewer") | viewer |
 * | POST /api/v1/approvals/:id/decide | requireWorkspaceRole(..., "approver") after approval lookup | approver |
 * | POST /api/v1/policies | requireWorkspaceRole(..., "admin") | admin |
 * | POST /api/v1/workspaces/:id/members with role=owner | requireWorkspaceRole(..., "admin") plus caller-role ceiling | owner (effective) |
 * | POST /api/v1/auth/webauthn/register/options | requireIdentity + requireCsrf, browser session only | authenticated (any workspace role, including viewer) |
 * | GET /api/v1/auth/webauthn/credentials | requireIdentity | authenticated (own credentials only) |
 * | DELETE /api/v1/auth/webauthn/credentials/:id | requireIdentity + requireCsrf, browser session only, owner-scoped | authenticated (own credentials only) |
 *
 * There is no literal requireWorkspaceRole(..., "owner") call in src. The
 * member-role grant is the existing owner-only capability: an admin passes the
 * route's admin floor but cannot grant owner, while an owner can. It is used for
 * the admin-denied and owner-allowed cells instead of inventing a route.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import type { Role } from "../src/types.ts";
import {
  addMember,
  addMemberOrFail,
  createWorkspace,
  mintTokenOrFail,
  registerUser,
  type AuthSession,
} from "./auth-helpers.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

interface ApprovalDto {
  id: string;
  status: string;
}

interface Fixture {
  owner: AuthSession;
  viewer: AuthSession;
  approver: AuthSession;
  admin: AuthSession;
  ownerGrantTarget: AuthSession;
  workspaceId: string;
}

const APPROVAL_INPUT = { command: "npm test", cwd: "/work/dirgha" };
const APPROVAL_HOST_DIGEST = sha256Hex(canonicalizeJcs(APPROVAL_INPUT));

async function createPendingApproval(server: TestServer, fixture: Fixture): Promise<string> {
  const created = await api<{ approval: ApprovalDto }>(server.baseUrl, "POST", "/api/v1/approvals", {
    body: {
      workspaceId: fixture.workspaceId,
      tool: "shell",
      action: "exec",
      target: "test-host",
      input: APPROVAL_INPUT,
      hostDigest: APPROVAL_HOST_DIGEST,
    },
    cookie: fixture.owner.cookie,
    csrf: fixture.owner.csrfToken,
  });
  assert.equal(created.status, 201);
  return created.body.approval.id;
}

function policyBody(workspaceId: string): Record<string, unknown> {
  return { workspaceId, name: "RBAC matrix policy", starterKey: "developer-safe" };
}

describe("control-plane RBAC matrix", () => {
  let server: TestServer;
  let fixture: Fixture;

  before(async () => {
    // Passkey step-up is on for the whole matrix so its self-service routes are
    // reachable; no verifier is injected, so no other cell's behaviour changes.
    server = await startTestServer({
      webauthnStepUp: {
        enabled: true,
        rpId: "rbac.example.test",
        rpName: "RBAC matrix",
        origins: ["https://rbac.example.test"],
        challengeTtlSeconds: 120,
        requireUserVerification: true,
      },
    });
    const owner = await registerUser(server, "rbac-matrix-owner@example.test", { name: "Owner" });
    const workspace = await createWorkspace(server, owner, "RBAC Matrix");

    const join = async (email: string, role: Role, name: string): Promise<AuthSession> => {
      const session = await registerUser(server, email, { name });
      // addMemberOrFail accepts the role and writes the real workspace_members
      // row through the HTTP API, as in workspaces.test.ts's role-grant test.
      await addMemberOrFail(server, owner, workspace.id, email, role);
      return session;
    };

    const viewer = await join("rbac-matrix-viewer@example.test", "viewer", "Viewer");
    const approver = await join("rbac-matrix-approver@example.test", "approver", "Approver");
    const admin = await join("rbac-matrix-admin@example.test", "admin", "Admin");
    const ownerGrantTarget = await registerUser(server, "rbac-matrix-owner-grant@example.test", {
      name: "Owner grant target",
    });

    fixture = { owner, viewer, approver, admin, ownerGrantTarget, workspaceId: workspace.id };
  });

  after(async () => {
    await server.close();
  });

  it("rejects anonymous identity and trace reads", async () => {
    const me = await api(server.baseUrl, "GET", "/api/v1/auth/me");
    assert.equal(me.status, 401);

    const traces = await api(
      server.baseUrl,
      "GET",
      `/api/v1/traces?workspaceId=${encodeURIComponent(fixture.workspaceId)}`,
    );
    assert.equal(traces.status, 401);
  });

  it("allows viewer reads but denies approval decisions and admin writes", async () => {
    const traces = await api(
      server.baseUrl,
      "GET",
      `/api/v1/traces?workspaceId=${encodeURIComponent(fixture.workspaceId)}`,
      { cookie: fixture.viewer.cookie },
    );
    assert.equal(traces.status, 200);

    // Use a real pending row: the decide handler looks it up before its rank
    // guard, so a fabricated id would only prove the 404 ordering.
    const approvalId = await createPendingApproval(server, fixture);
    const decide = await api(server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
      body: { decision: "approve" },
      cookie: fixture.viewer.cookie,
      csrf: fixture.viewer.csrfToken,
    });
    assert.equal(decide.status, 403);

    const policy = await api(server.baseUrl, "POST", "/api/v1/policies", {
      body: policyBody(fixture.workspaceId),
      cookie: fixture.viewer.cookie,
      csrf: fixture.viewer.csrfToken,
    });
    assert.equal(policy.status, 403);
  });

  it("allows approver decisions but denies admin writes", async () => {
    const approvalId = await createPendingApproval(server, fixture);
    const decide = await api(server.baseUrl, "POST", `/api/v1/approvals/${approvalId}/decide`, {
      body: { decision: "approve" },
      cookie: fixture.approver.cookie,
      csrf: fixture.approver.csrfToken,
    });
    assert.equal(decide.status, 200);

    const policy = await api(server.baseUrl, "POST", "/api/v1/policies", {
      body: policyBody(fixture.workspaceId),
      cookie: fixture.approver.cookie,
      csrf: fixture.approver.csrfToken,
    });
    assert.equal(policy.status, 403);
  });

  it("allows admin writes but denies the effective owner-only role grant", async () => {
    const policy = await api(server.baseUrl, "POST", "/api/v1/policies", {
      body: policyBody(fixture.workspaceId),
      cookie: fixture.admin.cookie,
      csrf: fixture.admin.csrfToken,
    });
    assert.equal(policy.status, 201);

    const ownerGrant = await addMember(
      server,
      fixture.admin,
      fixture.workspaceId,
      fixture.ownerGrantTarget.user.email,
      "owner",
    );
    assert.equal(ownerGrant.status, 403);
  });

  it("lets a viewer enrol their own passkey and refuses a bearer token", async () => {
    // Self-service: no workspace role is required to hold a credential, and the
    // least-privileged member can manage their own.
    const options = await api(server.baseUrl, "POST", "/api/v1/auth/webauthn/register/options", {
      cookie: fixture.viewer.cookie,
      csrf: fixture.viewer.csrfToken,
    });
    assert.equal(options.status, 200);

    const listed = await api(server.baseUrl, "GET", "/api/v1/auth/webauthn/credentials", {
      cookie: fixture.viewer.cookie,
    });
    assert.equal(listed.status, 200);

    // An API token is a workspace credential, not a person in a browser: a
    // credential cannot be enrolled through it.
    const token = await mintTokenOrFail(server, fixture.owner, fixture.workspaceId, "rbac-passkey-token", "owner");
    const viaToken = await api(server.baseUrl, "POST", "/api/v1/auth/webauthn/register/options", {
      token: token.token,
    });
    assert.equal(viaToken.status, 403);
  });

  it("allows the owner to perform the effective owner-only role grant", async () => {
    const ownerGrant = await addMember(
      server,
      fixture.owner,
      fixture.workspaceId,
      fixture.ownerGrantTarget.user.email,
      "owner",
    );
    assert.equal(ownerGrant.status, 201);
  });
});
