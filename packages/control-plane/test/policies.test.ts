/**
 * LOKAHI policy manifests: starter packs, signing, verification, tamper
 * detection and the signed export with its organisation lock.
 *
 * Accounts, sessions and workspace roles are real rows written through the
 * repository; every call goes through the live HTTP app and the real guards.
 */

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { canonicalizeJcs, sha256Hex, verifyManifest } from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

interface PolicyDtoShape {
  id: string;
  workspaceId: string;
  name: string;
  starterKey: string | null;
  status: "draft" | "signed";
  signerFingerprint: string | null;
  createdAt: string;
  signedAt: string | null;
  manifest: Record<string, unknown>;
  signedManifest: Record<string, unknown> | null;
}

interface Seeded {
  workspaceId: string;
  adminToken: string;
  viewerToken: string;
  sessionCookie: string;
  csrfToken: string;
  userId: string;
}

function seedWorkspace(server: TestServer, ownerEmail: string): Seeded {
  const now = new Date().toISOString();
  const userId = `usr_${randomUUID()}`;
  server.repo.createUser({
    id: userId,
    email: ownerEmail,
    name: ownerEmail.split("@")[0] as string,
    passwordHash: sha256Hex(randomToken()),
    createdAt: now,
  });
  const workspace = server.repo.createWorkspace({
    id: `wsp_${randomUUID()}`,
    name: "Policy Test Workspace",
    slug: `policy-${randomUUID()}`,
    createdBy: userId,
    createdAt: now,
  });

  const mint = (role: "admin" | "viewer"): string => {
    const token = `drg_${randomBytes(18).toString("base64url")}`;
    server.repo.createApiToken({
      id: `tok_${randomUUID()}`,
      workspaceId: workspace.id,
      name: `${role} token`,
      tokenPrefix: token.slice(0, 12),
      tokenHash: sha256Hex(token),
      role,
      createdBy: userId,
      createdAt: now,
    });
    return token;
  };

  const sessionToken = randomBytes(24).toString("base64url");
  const csrfToken = randomBytes(24).toString("base64url");
  server.repo.createSession({
    id: `ses_${randomUUID()}`,
    userId,
    tokenHash: sha256Hex(sessionToken),
    csrfHash: sha256Hex(csrfToken),
    createdAt: now,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });

  return {
    workspaceId: workspace.id,
    adminToken: mint("admin"),
    viewerToken: mint("viewer"),
    sessionCookie: `dirgha_session=${sessionToken}; dirgha_csrf=${csrfToken}`,
    csrfToken,
    userId,
  };
}

function randomToken(): string {
  return randomBytes(24).toString("base64url");
}

describe("policies", () => {
  let server: TestServer;
  let seeded: Seeded;

  before(async () => {
    server = await startTestServer();
    seeded = seedWorkspace(server, "policy-admin@example.test");
  });

  after(async () => {
    await server.close();
  });

  it("lists the three starter packs with their tools", async () => {
    const response = await api<{ policies: PolicyDtoShape[]; starterPacks: unknown[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/policies?workspaceId=${seeded.workspaceId}`,
      { token: seeded.adminToken },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.policies, []);
    const packs = response.body.starterPacks as Array<{
      key: string;
      name: string;
      description: string;
      tools: Array<{ name: string; class: string }>;
    }>;
    assert.deepEqual(
      packs.map((pack) => pack.key),
      ["developer-safe", "enterprise-coding-agent", "robotics-vla"],
    );
    for (const pack of packs) {
      assert.ok(pack.tools.length >= 3, `${pack.key} lists its tools`);
      assert.ok(pack.description.length > 20);
    }
  });

  it("instantiates developer-safe with a one-hour expiry and irreversible shell", async () => {
    const startedAt = Date.now();
    const response = await api<{ policy: PolicyDtoShape }>(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.adminToken,
      body: { workspaceId: seeded.workspaceId, name: "Dev safe", starterKey: "developer-safe" },
    });
    assert.equal(response.status, 201);
    const policy = response.body.policy;
    assert.equal(policy.status, "draft");
    assert.equal(policy.starterKey, "developer-safe");
    assert.equal(policy.manifest.manifest_version, "1.1");

    const tools = policy.manifest.tools as Record<string, { class: string; constraints?: Record<string, unknown> }>;
    assert.equal(tools.shell?.class, "irreversible");
    assert.equal(tools.fs_write?.class, "write");
    assert.equal(tools.fs_read?.class, "read");
    const shellDeny = (tools.shell?.constraints as { deny: { command: string[] } }).deny.command;
    assert.ok(shellDeny.some((pattern) => pattern.includes("rm")), "destructive rm is denied by argument constraint");

    const expires = Date.parse(String(policy.manifest.expires));
    const window = expires - startedAt;
    assert.ok(window > 3_590_000 && window < 3_620_000, `expiry is one hour out (got ${window}ms)`);
  });

  it("rejects an unknown starter key and a manifest without tools", async () => {
    const unknownPack = await api(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.adminToken,
      body: { workspaceId: seeded.workspaceId, name: "Nope", starterKey: "does-not-exist" },
    });
    assert.equal(unknownPack.status, 400);

    const noTools = await api(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.adminToken,
      body: { workspaceId: seeded.workspaceId, name: "No tools", manifest: { manifest_version: "1.1" } },
    });
    assert.equal(noTools.status, 400);

    const badClass = await api(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.adminToken,
      body: {
        workspaceId: seeded.workspaceId,
        name: "Bad class",
        manifest: { manifest_version: "1.1", tools: { shell: { class: "everything" } } },
      },
    });
    assert.equal(badClass.status, 400);

    const neither = await api(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.adminToken,
      body: { workspaceId: seeded.workspaceId, name: "Neither" },
    });
    assert.equal(neither.status, 400);
  });

  it("refuses policy creation for a viewer", async () => {
    const response = await api(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.viewerToken,
      body: { workspaceId: seeded.workspaceId, name: "Viewer policy", starterKey: "developer-safe" },
    });
    assert.equal(response.status, 403);
  });

  it("signs a policy so the manifest verifies against the workspace public key", async () => {
    const created = await api<{ policy: PolicyDtoShape }>(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.adminToken,
      body: { workspaceId: seeded.workspaceId, name: "Signed dev", starterKey: "developer-safe" },
    });
    const policyId = created.body.policy.id;

    const signed = await api<{
      policy: PolicyDtoShape;
      signedManifest: Record<string, unknown>;
      signerFingerprint: string;
    }>(server.baseUrl, "POST", `/api/v1/policies/${policyId}/sign`, {
      cookie: seeded.sessionCookie,
      csrf: seeded.csrfToken,
      body: {},
    });
    assert.equal(signed.status, 200);
    const signature = signed.body.signedManifest.signature;
    assert.equal(typeof signature, "string");
    assert.ok((signature as string).startsWith("ed25519:"));
    assert.equal(signed.body.policy.status, "signed");
    assert.equal(signed.body.policy.signerFingerprint, signed.body.signerFingerprint);
    assert.equal(signed.body.signedManifest.signature_algorithm, "RFC8785-Ed25519");

    const key = server.repo.workspaceKey(seeded.workspaceId);
    assert.ok(key);
    assert.equal(key.keyFingerprint, signed.body.signerFingerprint);
    assert.equal(verifyManifest(signed.body.signedManifest, key.publicKeyPem).valid, true);

    const tampered = structuredClone(signed.body.signedManifest);
    (tampered.tools as Record<string, unknown>).shell = { class: "write" };
    assert.equal(verifyManifest(tampered, key.publicKeyPem).valid, false);
  });

  it("requires CSRF for a signing session and rejects an unsigned export", async () => {
    const created = await api<{ policy: PolicyDtoShape }>(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.adminToken,
      body: { workspaceId: seeded.workspaceId, name: "Unsignable", starterKey: "developer-safe" },
    });
    const policyId = created.body.policy.id;

    const noCsrf = await api(server.baseUrl, "POST", `/api/v1/policies/${policyId}/sign`, {
      cookie: seeded.sessionCookie,
      body: {},
    });
    assert.equal(noCsrf.status, 403);

    const unsignedExport = await api(server.baseUrl, "GET", `/api/v1/policies/${policyId}/export`, {
      token: seeded.adminToken,
    });
    assert.equal(unsignedExport.status, 409);
  });

  it("exports the signed manifest with an organisation lock", async () => {
    const created = await api<{ policy: PolicyDtoShape }>(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.adminToken,
      body: { workspaceId: seeded.workspaceId, name: "Exportable", starterKey: "enterprise-coding-agent" },
    });
    const policyId = created.body.policy.id;
    const signed = await api<{ signedManifest: Record<string, unknown> }>(
      server.baseUrl,
      "POST",
      `/api/v1/policies/${policyId}/sign`,
      { token: seeded.adminToken, body: {} },
    );
    assert.equal(signed.status, 200);

    const exported = await api<{
      policy: PolicyDtoShape;
      signedManifest: Record<string, unknown>;
      orgLock: Record<string, unknown>;
      publicKeyPem: string;
    }>(server.baseUrl, "GET", `/api/v1/policies/${policyId}/export`, { token: seeded.viewerToken });

    assert.equal(exported.status, 200);
    assert.equal(
      exported.headers.get("content-disposition"),
      'attachment; filename="dirgha-policy.json"',
    );
    assert.match(exported.headers.get("content-type") ?? "", /application\/json/);

    const orgLock = exported.body.orgLock;
    assert.equal(orgLock.schema, "dirgha.org-policy.v1");
    assert.equal(orgLock.policyId, policyId);
    assert.equal(orgLock.workspaceId, seeded.workspaceId);
    assert.equal(orgLock.manifestSha256, sha256Hex(canonicalizeJcs(exported.body.signedManifest)));
    assert.equal(orgLock.signerKeyFingerprint, exported.body.policy.signerFingerprint);
    assert.deepEqual(orgLock.enforcement, { mode: "enforce" });
    assert.equal(verifyManifest(exported.body.signedManifest, exported.body.publicKeyPem).valid, true);
  });

  it("hides a policy from a caller outside its workspace", async () => {
    const created = await api<{ policy: PolicyDtoShape }>(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.adminToken,
      body: { workspaceId: seeded.workspaceId, name: "Private", starterKey: "developer-safe" },
    });
    const outsider = seedWorkspace(server, `outsider-${randomUUID()}@example.test`);

    const response = await api(server.baseUrl, "GET", `/api/v1/policies/${created.body.policy.id}`, {
      token: outsider.adminToken,
    });
    assert.equal(response.status, 404);

    const unknown = await api(server.baseUrl, "GET", "/api/v1/policies/pol_missing", {
      token: seeded.adminToken,
    });
    assert.equal(unknown.status, 404);
  });

  it("instantiates and signs every starter pack", async () => {
    for (const starterKey of ["developer-safe", "enterprise-coding-agent", "robotics-vla"]) {
      const created = await api<{ policy: PolicyDtoShape }>(server.baseUrl, "POST", "/api/v1/policies", {
        token: seeded.adminToken,
        body: { workspaceId: seeded.workspaceId, name: `Pack ${starterKey}`, starterKey },
      });
      assert.equal(created.status, 201, `${starterKey} instantiates`);
      const tools = created.body.policy.manifest.tools as Record<string, { class: string }>;
      assert.ok(Object.keys(tools).length >= 3, `${starterKey} declares tools`);

      const signed = await api<{ signedManifest: Record<string, unknown> }>(
        server.baseUrl,
        "POST",
        `/api/v1/policies/${created.body.policy.id}/sign`,
        { token: seeded.adminToken, body: {} },
      );
      assert.equal(signed.status, 200, `${starterKey} signs`);
      const key = server.repo.workspaceKey(seeded.workspaceId);
      assert.equal(verifyManifest(signed.body.signedManifest, (key as { publicKeyPem: string }).publicKeyPem).valid, true);
    }

    const enterprise = server.repo
      .listPolicies(seeded.workspaceId)
      .find((row) => row.starterKey === "enterprise-coding-agent");
    const manifest = JSON.parse((enterprise as { manifestJson: string }).manifestJson) as Record<string, unknown>;
    assert.deepEqual(manifest.residency, ["EU", "US"]);
    assert.equal((manifest.metadata as { approval_window_seconds: number }).approval_window_seconds, 45);
    const robotics = server.repo.listPolicies(seeded.workspaceId).find((row) => row.starterKey === "robotics-vla");
    const roboticsManifest = JSON.parse((robotics as { manifestJson: string }).manifestJson) as Record<string, unknown>;
    assert.equal(roboticsManifest.jurisdiction, "IN-KA");
  });
});

describe("policies without a master key", () => {
  let server: TestServer;
  let seeded: Seeded;

  before(async () => {
    server = await startTestServer({ masterKey: null });
    seeded = seedWorkspace(server, "no-master@example.test");
  });

  after(async () => {
    await server.close();
  });

  it("fails closed with 503 master_key_unconfigured and stores no key", async () => {
    const created = await api<{ policy: PolicyDtoShape }>(server.baseUrl, "POST", "/api/v1/policies", {
      token: seeded.adminToken,
      body: { workspaceId: seeded.workspaceId, name: "Unsigned deploy", starterKey: "developer-safe" },
    });
    assert.equal(created.status, 201);

    const signed = await api<{ error: { code: string } }>(
      server.baseUrl,
      "POST",
      `/api/v1/policies/${created.body.policy.id}/sign`,
      { token: seeded.adminToken, body: {} },
    );
    assert.equal(signed.status, 503);
    assert.equal(signed.body.error.code, "master_key_unconfigured");
    assert.equal(server.repo.workspaceKey(seeded.workspaceId), undefined);
  });
});
