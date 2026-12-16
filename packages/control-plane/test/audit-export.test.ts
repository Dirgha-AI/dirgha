/**
 * Enterprise audit export acceptance.
 *
 * These HTTP tests pin the admin-only bulk-ledger boundary and the JSON/NDJSON
 * response contract against the real app and SQLite repository. Fixture traces
 * enter through the same signed ingest route used by the other trace tests.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalizeJcs,
  generateEd25519Keypair,
  newId,
  randomToken,
  sha256Hex,
  signManifest,
  type Ed25519Keypair,
} from "../src/lib/crypto.ts";
import type { AuditExportBundle } from "../src/traces/export.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

const SCHEMA = "dirgha.lokahi-trace.v1";
const VERDICTS = ["ALLOW", "REFUSE", "ESCALATE"] as const;

interface Seeded {
  userId: string;
  workspaceId: string;
  cookie: string;
  csrf: string;
}

async function seed(
  server: TestServer,
  role: "owner" | "admin" | "viewer" = "owner",
): Promise<Seeded> {
  const now = new Date().toISOString();
  const user = server.repo.createUser({
    id: newId("usr"),
    email: `${randomToken(6).toLowerCase()}@example.test`,
    name: "Audit Export Tester",
    passwordHash: "not-used-in-this-slice",
    createdAt: now,
  });
  const workspace = server.repo.createWorkspace({
    id: newId("wsp"),
    name: "Audit export workspace",
    slug: `audit-export-${randomToken(6).toLowerCase()}`,
    createdBy: user.id,
    createdAt: now,
  });
  server.repo.addMember({ workspaceId: workspace.id, userId: user.id, role, createdAt: now });
  const sessionToken = randomToken(24);
  const csrf = randomToken(16);
  server.repo.createSession({
    id: newId("sess"),
    userId: user.id,
    tokenHash: sha256Hex(sessionToken),
    csrfHash: sha256Hex(csrf),
    createdAt: now,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  return {
    userId: user.id,
    workspaceId: workspace.id,
    cookie: `dirgha_session=${sessionToken}; dirgha_csrf=${csrf}`,
    csrf,
  };
}

async function seedAdminFor(server: TestServer, workspaceId: string): Promise<Seeded> {
  const admin = await seed(server, "admin");
  server.repo.addMember({
    workspaceId,
    userId: admin.userId,
    role: "admin",
    createdAt: new Date().toISOString(),
  });
  return admin;
}

/** Build and sign a trace exactly like `dirgha demo` does. */
function buildTrace(workspace: string, keys: Ed25519Keypair): Record<string, unknown> {
  let prev = "GENESIS";
  const entries: Array<Record<string, unknown>> = [];
  ["workspace edit allowed", "destructive shell refused"].forEach((reason, index) => {
    const unsigned = {
      seq: index + 1,
      ts: new Date(Date.UTC(2026, 10, 29, 12, 0, index)).toISOString(),
      kind: "policy_decision",
      subject: `demo-scenario-${index + 1}`,
      verdict: VERDICTS[index % VERDICTS.length] as string,
      reason,
      detail: { rule: `rule-${index + 1}` } as Record<string, unknown> | null,
      prevHash: prev,
    };
    const hash = sha256Hex(canonicalizeJcs(unsigned));
    entries.push({ ...unsigned, hash });
    prev = hash;
  });
  const document: Record<string, unknown> = {
    schemaVersion: SCHEMA,
    traceId: `trace-${randomToken(6).toLowerCase()}`,
    createdAt: new Date(Date.UTC(2026, 10, 29, 12, 0, 0)).toISOString(),
    workspace,
    entryCount: entries.length,
    chainHead: prev,
    entries,
  };
  return signManifest(document, keys.privateKeyPem).signedManifest;
}

async function ingest(
  server: TestServer,
  owner: Seeded,
  trace: Record<string, unknown>,
  keys: Ed25519Keypair,
  source: string,
): Promise<void> {
  const response = await api(server.baseUrl, "POST", "/api/v1/traces/ingest", {
    body: { workspaceId: owner.workspaceId, source, trace, publicKeyPem: keys.publicKeyPem },
    cookie: owner.cookie,
    csrf: owner.csrf,
  });
  assert.equal(response.status, 201);
}

test("audit export is admin-only: viewer is forbidden and admin is allowed", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server, "owner");
    const viewer = await seed(server, "viewer");
    server.repo.addMember({
      workspaceId: owner.workspaceId,
      userId: viewer.userId,
      role: "viewer",
      createdAt: new Date().toISOString(),
    });
    const admin = await seedAdminFor(server, owner.workspaceId);
    const path = `/api/v1/traces/export?workspaceId=${owner.workspaceId}`;

    const asViewer = await api(server.baseUrl, "GET", path, { cookie: viewer.cookie });
    assert.equal(asViewer.status, 403);

    const asAdmin = await api<AuditExportBundle>(server.baseUrl, "GET", path, { cookie: admin.cookie });
    assert.equal(asAdmin.status, 200);
    assert.equal(asAdmin.body.workspaceId, owner.workspaceId);
  } finally {
    await server.close();
  }
});

test("admin NDJSON export is parseable and emits one trace line per fixture trace", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server, "owner");
    const admin = await seedAdminFor(server, owner.workspaceId);
    const keys = generateEd25519Keypair();
    const fixtureTraceCount = 3;
    for (let index = 0; index < fixtureTraceCount; index += 1) {
      await ingest(server, owner, buildTrace(owner.workspaceId, keys), keys, "cli");
    }

    const response = await api<string>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${owner.workspaceId}&format=ndjson`,
      { cookie: admin.cookie },
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^application\/x-ndjson(?:;|$)/);
    const digest = response.headers.get("x-dirgha-bundle-digest");
    assert.ok(digest && digest.trim().length > 0, "digest header must be non-empty");

    const lines = String(response.body)
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(parsed[0]?.type, "header");
    assert.equal(parsed.at(-1)?.type, "footer");
    assert.equal(parsed.filter((line) => line.type === "trace").length, fixtureTraceCount);
    assert.equal(lines.length, fixtureTraceCount + 2, "NDJSON also carries one header and one footer");
    assert.equal(parsed[0]?.bundleDigest, digest);
    assert.equal(parsed.at(-1)?.bundleDigest, digest);
  } finally {
    await server.close();
  }
});

test("admin JSON export repeats the bundle digest in the header and body", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server, "owner");
    const admin = await seedAdminFor(server, owner.workspaceId);
    const keys = generateEd25519Keypair();
    await ingest(server, owner, buildTrace(owner.workspaceId, keys), keys, "api");

    const response = await api<AuditExportBundle>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${owner.workspaceId}&format=json`,
      { cookie: admin.cookie },
    );
    assert.equal(response.status, 200);
    const digest = response.headers.get("x-dirgha-bundle-digest");
    assert.ok(digest && digest.trim().length > 0, "digest header must be non-empty");
    assert.equal(digest, response.body.bundleDigest);
    assert.equal(response.body.counts.traces, 1);
  } finally {
    await server.close();
  }
});

test("audit export rejects unauthenticated requests", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server, "owner");
    const response = await api(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${owner.workspaceId}`,
    );
    assert.equal(response.status, 401);
  } finally {
    await server.close();
  }
});
