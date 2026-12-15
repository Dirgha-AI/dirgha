/**
 * Tenant isolation evidence: two real workspaces, two owners, and probes from
 * Tenant A against every Tenant B resource. A cross-tenant read, write or delete
 * must be refused (403 or 404) and the response must not echo Tenant B data.
 *
 * The same file covers the quota helpers in `workspaces/quotas.ts`: limits are
 * read from the plan, usage is counted from rows, and `assertWithinQuota` fails
 * closed once a write would cross the line.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { api, startTestServer, type TestServer } from "./support.ts";
import {
  addMemberOrFail,
  createWorkspace,
  mintTokenOrFail,
  registerUser,
  type AuthSession,
  type WorkspaceDto,
} from "./auth-helpers.ts";
import { sha256Hex } from "../src/lib/crypto.ts";
import { ApiError } from "../src/http/errors.ts";
import {
  assertWithinQuota,
  checkQuota,
  quotaSnapshot,
  utcDayBounds,
  workspaceQuotaLimits,
  workspaceQuotaUsage,
} from "../src/workspaces/quotas.ts";

let server: TestServer;

before(async () => {
  server = await startTestServer();
});

after(async () => {
  await server.close();
});

interface Fixture {
  ownerA: AuthSession;
  ownerB: AuthSession;
  workspaceA: WorkspaceDto;
  workspaceB: WorkspaceDto;
  tokenA: string;
  nowIso: string;
  b: {
    scanId: string;
    traceId: string;
    policyId: string;
    approvalId: string;
    tokenId: string;
  };
}

const TENANT_B_MARKER = "tenant-b-secret";

let fixtureSequence = 0;

async function buildFixture(): Promise<Fixture> {
  const suffix = (fixtureSequence += 1);
  const ownerA = await registerUser(server, `iso-a-owner-${suffix}@example.com`);
  const ownerB = await registerUser(server, `iso-b-owner-${suffix}@example.com`);
  const workspaceA = await createWorkspace(server, ownerA, `Isolation Tenant A ${suffix}`);
  const workspaceB = await createWorkspace(server, ownerB, `Isolation Tenant B ${suffix}`);
  const { token } = await mintTokenOrFail(server, ownerA, workspaceA.id, `tenant-a-admin-${suffix}`, "admin");

  const nowIso = new Date().toISOString();
  const repo = server.repo;

  const scanId = `scn_isolation_b_${suffix}`;
  repo.createScan({
    id: scanId,
    workspaceId: workspaceB.id,
    kind: "sarif",
    tool: "semgrep",
    toolVersion: "1.0.0",
    target: "tenant-b-repo",
    findingCount: 1,
    coverageJson: "{}",
    statesJson: "{}",
    evidenceJson: JSON.stringify({ marker: TENANT_B_MARKER }),
    createdBy: ownerB.user.id,
    createdAt: nowIso,
  });

  const traceId = `trc_isolation_b_${suffix}`;
  repo.createTrace({
    id: traceId,
    workspaceId: workspaceB.id,
    source: "api",
    traceId: `tenant-b-trace-${suffix}`,
    entryCount: 0,
    chainHead: "",
    bundleJson: JSON.stringify({ marker: TENANT_B_MARKER }),
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\nnot-a-key\n-----END PUBLIC KEY-----",
    valid: false,
    createdBy: ownerB.user.id,
    createdAt: nowIso,
  });

  const policyId = `pol_isolation_b_${suffix}`;
  repo.createPolicy({
    id: policyId,
    workspaceId: workspaceB.id,
    name: `Tenant B policy ${TENANT_B_MARKER}`,
    manifestJson: JSON.stringify({ secret: TENANT_B_MARKER }),
    createdBy: ownerB.user.id,
    createdAt: nowIso,
  });

  const approvalId = `apr_isolation_b_${suffix}`;
  repo.createApproval({
    id: approvalId,
    workspaceId: workspaceB.id,
    tool: "shell",
    action: "exec",
    target: TENANT_B_MARKER,
    inputJson: "{}",
    hostDigest: "digest-b",
    ttlSeconds: 45,
    requestedAt: nowIso,
    expiresAt: new Date(Date.now() + 45_000).toISOString(),
    requestedBy: ownerB.user.id,
  });

  const tokenId = `tok_isolation_b_${suffix}`;
  repo.createApiToken({
    id: tokenId,
    workspaceId: workspaceB.id,
    name: `tenant-b-token-${suffix}`,
    tokenPrefix: "drg_live_b",
    tokenHash: sha256Hex(`drg_live_b_secret_${suffix}`),
    role: "admin",
    createdBy: ownerB.user.id,
    createdAt: nowIso,
  });

  return {
    ownerA,
    ownerB,
    workspaceA,
    workspaceB,
    tokenA: token,
    nowIso,
    b: { scanId, traceId, policyId, approvalId, tokenId },
  };
}

/** Every refusal body must be free of the other tenant's marker and identifiers. */
function assertNoLeak(response: { status: number; body: unknown }, label: string): void {
  const serialised = JSON.stringify(response.body ?? null);
  assert.equal(
    serialised.includes(TENANT_B_MARKER),
    false,
    `${label} leaked Tenant B content: ${serialised}`,
  );
}

function asOwnerA(session: AuthSession, method: string, path: string, body?: unknown) {
  return api(server.baseUrl, method, path, {
    body,
    cookie: session.cookie,
    csrf: session.csrfToken,
  });
}

test("cross-tenant single-resource reads are refused and leak nothing", async () => {
  const fixture = await buildFixture();
  const { ownerA, b } = fixture;

  const scan = await asOwnerA(ownerA, "GET", `/api/v1/scans/${b.scanId}`);
  assert.equal(scan.status, 403);
  assertNoLeak(scan, "scan read");

  const trace = await asOwnerA(ownerA, "GET", `/api/v1/traces/${b.traceId}`);
  assert.equal(trace.status, 403);
  assertNoLeak(trace, "trace read");

  // A policy in another workspace is indistinguishable from one that does not exist.
  const policy = await asOwnerA(ownerA, "GET", `/api/v1/policies/${b.policyId}`);
  assert.equal(policy.status, 404);
  assertNoLeak(policy, "policy read");
});

test("cross-tenant writes are refused before anything is stored", async () => {
  const fixture = await buildFixture();
  const { ownerA, workspaceB, b } = fixture;
  const repo = server.repo;

  const scanIngest = await asOwnerA(ownerA, "POST", "/api/v1/scans/ingest", {
    workspaceId: workspaceB.id,
    payload: { runs: [] },
  });
  assert.equal(scanIngest.status, 403);
  assertNoLeak(scanIngest, "scan ingest");

  const traceIngest = await asOwnerA(ownerA, "POST", "/api/v1/traces/ingest", {
    workspaceId: workspaceB.id,
    source: "api",
    trace: { traceId: "x" },
  });
  assert.equal(traceIngest.status, 403);
  assertNoLeak(traceIngest, "trace ingest");

  const policyCreate = await asOwnerA(ownerA, "POST", "/api/v1/policies", {
    workspaceId: workspaceB.id,
    name: "Injected policy",
    starterKey: "starter-minimal",
  });
  assert.equal(policyCreate.status, 403);
  assertNoLeak(policyCreate, "policy create");

  const approvalCreate = await asOwnerA(ownerA, "POST", "/api/v1/approvals", {
    workspaceId: workspaceB.id,
    tool: "shell",
    action: "exec",
    target: "injected",
    hostDigest: "digest",
  });
  assert.equal(approvalCreate.status, 403);
  assertNoLeak(approvalCreate, "approval create");

  const tokenCreate = await asOwnerA(ownerA, "POST", "/api/v1/tokens", {
    workspaceId: workspaceB.id,
    name: "injected token",
  });
  assert.equal(tokenCreate.status, 403);
  assertNoLeak(tokenCreate, "token create");

  const memberAdd = await asOwnerA(ownerA, "POST", `/api/v1/workspaces/${workspaceB.id}/members`, {
    email: "iso-a-owner@example.com",
    role: "viewer",
  });
  assert.equal(memberAdd.status, 403);
  assertNoLeak(memberAdd, "member add");

  // Nothing landed in Tenant B.
  assert.equal(repo.apiTokenById(b.tokenId)?.revokedAt, null);
  assert.equal(repo.listApiTokens(workspaceB.id).length, 1);
  assert.equal(repo.listPolicies(workspaceB.id).length, 1);
  assert.equal(repo.listApprovals(workspaceB.id).length, 1);
  assert.equal(repo.listScans(workspaceB.id).length, 1);
  assert.equal(repo.listTraces(workspaceB.id).length, 1);
});

test("cross-tenant listings, deletes and decisions are refused", async () => {
  const fixture = await buildFixture();
  const { ownerA, workspaceB, b } = fixture;
  const repo = server.repo;

  for (const path of [
    `/api/v1/scans?workspaceId=${workspaceB.id}`,
    `/api/v1/traces?workspaceId=${workspaceB.id}`,
    `/api/v1/policies?workspaceId=${workspaceB.id}`,
    `/api/v1/approvals?workspaceId=${workspaceB.id}`,
    `/api/v1/workspaces/${workspaceB.id}/tokens`,
    `/api/v1/workspaces/${workspaceB.id}/members`,
  ]) {
    const result = await asOwnerA(ownerA, "GET", path);
    assert.equal(result.status, 403, `expected 403 for ${path}`);
    assertNoLeak(result, path);
  }

  const decision = await asOwnerA(ownerA, "POST", `/api/v1/approvals/${b.approvalId}/decide`, {
    decision: "approve",
  });
  assert.equal(decision.status, 403);
  assertNoLeak(decision, "approval decide");
  assert.equal(repo.approvalById(b.approvalId)?.status, "pending");

  const revoke = await asOwnerA(ownerA, "DELETE", `/api/v1/workspaces/${workspaceB.id}/tokens/${b.tokenId}`);
  assert.equal(revoke.status, 403);
  assertNoLeak(revoke, "token revoke");
  assert.equal(repo.apiTokenById(b.tokenId)?.revokedAt, null);
});

test("an API token stays inside its own workspace", async () => {
  const fixture = await buildFixture();
  const { tokenA, workspaceA, workspaceB, b } = fixture;

  // Positive control: the same token works on its own tenant.
  const ownScanId = "scn_isolation_a";
  server.repo.createScan({
    id: ownScanId,
    workspaceId: workspaceA.id,
    kind: "sarif",
    tool: "semgrep",
    findingCount: 0,
    coverageJson: "{}",
    statesJson: "{}",
    evidenceJson: "{}",
    createdAt: fixture.nowIso,
  });
  const own = await api(server.baseUrl, "GET", `/api/v1/scans/${ownScanId}`, { token: tokenA });
  assert.equal(own.status, 200);

  const crossRead = await api(server.baseUrl, "GET", `/api/v1/scans/${b.scanId}`, { token: tokenA });
  assert.equal(crossRead.status, 403);
  assertNoLeak(crossRead, "token cross-read");

  const crossWrite = await api(server.baseUrl, "POST", "/api/v1/policies", {
    token: tokenA,
    body: { workspaceId: workspaceB.id, name: "token injection", starterKey: "starter-minimal" },
  });
  assert.equal(crossWrite.status, 403);
  assertNoLeak(crossWrite, "token cross-write");

  const crossDelete = await api(
    server.baseUrl,
    "DELETE",
    `/api/v1/workspaces/${workspaceB.id}/tokens/${b.tokenId}`,
    { token: tokenA },
  );
  assert.equal(crossDelete.status, 403);
  assertNoLeak(crossDelete, "token cross-delete");
  assert.equal(server.repo.apiTokenById(b.tokenId)?.revokedAt, null);
});

test("a member of one tenant does not appear in the other tenant's roster or list", async () => {
  const fixture = await buildFixture();
  const viewer = await registerUser(server, "iso-a-viewer@example.com");
  const otherMember = await registerUser(server, "iso-b-member@example.com");
  await addMemberOrFail(server, fixture.ownerA, fixture.workspaceA.id, viewer.user.email, "viewer");
  await addMemberOrFail(server, fixture.ownerB, fixture.workspaceB.id, otherMember.user.email, "viewer");

  const rosterA = await api<{ members: Array<{ email: string }> }>(
    server.baseUrl,
    "GET",
    `/api/v1/workspaces/${fixture.workspaceA.id}/members`,
    { cookie: viewer.cookie },
  );
  assert.equal(rosterA.status, 200);
  const emails = rosterA.body.members.map((member) => member.email);
  assert.equal(emails.includes("iso-a-viewer@example.com"), true);
  assert.equal(emails.includes("iso-b-member@example.com"), false);

  const list = await api<{ workspaces: Array<{ id: string }> }>(
    server.baseUrl,
    "GET",
    "/api/v1/workspaces",
    { cookie: viewer.cookie },
  );
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.workspaces.map((entry) => entry.id), [fixture.workspaceA.id]);
});

test("quota helpers count real rows and fail closed at the limit", async () => {
  const owner = await registerUser(server, "quota-owner@example.com");
  const workspace = await createWorkspace(server, owner, "Quota Workspace");
  const repo = server.repo;
  const nowIso = new Date().toISOString();

  const limits = workspaceQuotaLimits(repo, workspace.id, nowIso);
  assert.equal(limits.members, 5, "community seats bound members");
  assert.equal(limits.apiTokens, 10);

  const snapshot = quotaSnapshot(repo, workspace.id, nowIso);
  assert.equal(snapshot.plan, "community");
  assert.equal(snapshot.usage.members, 1);
  assert.equal(snapshot.remaining.members, 4);
  assert.equal(snapshot.usage.apiTokens, 0);

  // API tokens: ten active count; a revoked one does not.
  for (let index = 0; index < 10; index += 1) {
    repo.createApiToken({
      id: `tok_quota_${index}`,
      workspaceId: workspace.id,
      name: `token ${index}`,
      tokenPrefix: `drg_live_q${index}`,
      tokenHash: sha256Hex(`quota-secret-${index}`),
      role: "viewer",
      createdBy: owner.user.id,
      createdAt: nowIso,
    });
  }
  repo.revokeApiToken(workspace.id, "tok_quota_9", nowIso);
  assert.equal(workspaceQuotaUsage(repo, workspace.id, nowIso).apiTokens, 9);

  const under = checkQuota(repo, workspace.id, "apiTokens", nowIso);
  assert.equal(under.allowed, true);
  assert.equal(under.remaining, 1);

  repo.createApiToken({
    id: "tok_quota_extra",
    workspaceId: workspace.id,
    name: "tenth live token",
    tokenPrefix: "drg_live_qx",
    tokenHash: sha256Hex("quota-secret-extra"),
    role: "viewer",
    createdBy: owner.user.id,
    createdAt: nowIso,
  });
  const over = checkQuota(repo, workspace.id, "apiTokens", nowIso);
  assert.equal(over.allowed, false);
  assert.equal(over.used, 10);
  assert.throws(
    () => assertWithinQuota(repo, workspace.id, "apiTokens", nowIso),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 403 &&
      error.code === "quota_exceeded" &&
      (error.details as { dimension?: string }).dimension === "apiTokens",
  );

  // Traces: today counts, yesterday does not.
  const day = utcDayBounds(nowIso);
  const yesterday = new Date(Date.parse(day.start) - 60_000).toISOString();
  const traceInput = {
    workspaceId: workspace.id,
    source: "api" as const,
    traceId: "quota-trace",
    entryCount: 0,
    chainHead: "",
    bundleJson: "{}",
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\nkey\n-----END PUBLIC KEY-----",
    valid: false,
    createdAt: nowIso,
  };
  repo.createTrace({ ...traceInput, id: "trc_quota_today" });
  repo.createTrace({ ...traceInput, id: "trc_quota_yesterday", createdAt: yesterday });
  assert.equal(workspaceQuotaUsage(repo, workspace.id, nowIso).tracesPerDay, 1);

  // Pending approvals count only while pending.
  repo.createApproval({
    id: "apr_quota_pending",
    workspaceId: workspace.id,
    tool: "shell",
    action: "exec",
    target: "quota",
    inputJson: "{}",
    hostDigest: "digest",
    ttlSeconds: 45,
    requestedAt: nowIso,
    expiresAt: new Date(Date.parse(nowIso) + 45_000).toISOString(),
    requestedBy: owner.user.id,
  });
  assert.equal(workspaceQuotaUsage(repo, workspace.id, nowIso).pendingApprovals, 1);

  // A batch larger than the remaining allowance is refused whole.
  const remainingMembers = checkQuota(repo, workspace.id, "members", nowIso).remaining;
  assert.throws(
    () => assertWithinQuota(repo, workspace.id, "members", nowIso, { requested: remainingMembers + 1 }),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 403 &&
      error.code === "quota_exceeded" &&
      (error.details as { dimension?: string }).dimension === "members",
  );
});
