/**
 * `GET /api/v1/stack/health` — workspace-scoped projection of the stack
 * lockfile the operator configured, with explicit unknowns everywhere a
 * field cannot be sourced. Nothing here may fall back to invented state.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { newId, randomToken, sha256Hex } from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

interface Seeded {
  userId: string;
  workspaceId: string;
  cookie: string;
}

async function seed(server: TestServer, role: "owner" | "viewer" = "owner"): Promise<Seeded> {
  const now = new Date().toISOString();
  const user = server.repo.createUser({
    id: newId("usr"),
    email: `${randomToken(6).toLowerCase()}@example.test`,
    name: "Stack Health Tester",
    passwordHash: "not-used-in-this-slice",
    createdAt: now,
  });
  const workspace = server.repo.createWorkspace({
    id: newId("wsp"),
    name: "Stack health workspace",
    slug: `stack-health-${randomToken(6).toLowerCase()}`,
    createdBy: user.id,
    createdAt: now,
  });
  server.repo.addMember({ workspaceId: workspace.id, userId: user.id, role, createdAt: now });
  const sessionToken = randomToken(24);
  server.repo.createSession({
    id: newId("sess"),
    userId: user.id,
    tokenHash: sha256Hex(sessionToken),
    csrfHash: sha256Hex(randomToken(16)),
    createdAt: now,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  return {
    userId: user.id,
    workspaceId: workspace.id,
    cookie: `dirgha_session=${sessionToken}`,
  };
}

const LOCK = {
  schema: "dirgha.stack-lock/1",
  stack: "dirgha/1",
  profile: "team",
  createdAt: "2026-12-10T00:00:00.000Z",
  modules: [
    {
      name: "lokahi",
      version: "1.4.0",
      apiVersion: 1,
      artifact: { digest: "sha256:0123456789abcdef0123456789abcdef", signatureRef: "release-signing-key" },
      source: { repository: "lokahi", commit: "abc123" },
    },
    {
      name: "arniko",
      version: "0.3.0",
      apiVersion: 1,
      artifact: { digest: "sha256:fedcba9876543210fedcba9876543210", signatureRef: "release-signing-key" },
      source: { repository: "arniko", commit: "def456" },
    },
  ],
  policy: { pack: "team-default/1", mode: "enforce" },
  evidence: { receipt: "dirgha.decision-receipt/1", export: "scitt+jsonl" },
  controlPlane: { enabled: true },
  services: {
    gateway: {
      command: ["node", "gateway.js"],
      health: { type: "http", url: "http://127.0.0.1:4101/health" },
    },
  },
  signature: { alg: "Ed25519", kid: "stack-key", value: "presence-only-in-this-fixture" },
};

interface StackHealthBody {
  workspaceId: string;
  status: string;
  service: { name: string; version: string; database: string };
  receiptSchema: string;
  bundleSchema: string;
  checkpointSchema: string;
  stack: Record<string, unknown> | null;
  unknowns: string[];
}

test("stack health projects the configured lockfile verbatim, with explicit unknowns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-stack-lock-"));
  const lockPath = join(dir, "dirgha.stack.lock.json");
  writeFileSync(lockPath, JSON.stringify(LOCK), "utf8");
  const server = await startTestServer({ stackLockPath: lockPath });
  try {
    const { workspaceId, cookie } = await seed(server);
    const response = await api<StackHealthBody>(
      server.baseUrl, "GET", `/api/v1/stack/health?workspaceId=${workspaceId}`, { cookie },
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.workspaceId, workspaceId);
    assert.equal(response.body.status, "ok");
    assert.deepEqual(response.body.service, {
      name: "dirgha-control-plane",
      version: "0.1.0",
      database: "ok",
    });
    assert.equal(response.body.receiptSchema, "dirgha.decision-receipt/1");
    assert.equal(response.body.bundleSchema, "dirgha.evidence-bundle/1");
    assert.equal(response.body.checkpointSchema, "dirgha.evidence-checkpoint/1");

    const stack = response.body.stack as {
      source: string;
      profile: string;
      signaturePresent: boolean;
      modules: Array<Record<string, unknown>>;
      policy: Record<string, unknown>;
      evidence: Record<string, unknown>;
      controlPlane: Record<string, unknown>;
      services: Array<Record<string, unknown>>;
    };
    assert.equal(stack.source, "lockfile");
    assert.equal(stack.profile, "team");
    assert.equal(stack.signaturePresent, true);
    assert.deepEqual(stack.modules, [
      {
        name: "lokahi",
        version: "1.4.0",
        apiVersion: 1,
        artifactDigest: "sha256:0123456789abcdef0123456789abcdef",
        sourceCommit: "abc123",
      },
      {
        name: "arniko",
        version: "0.3.0",
        apiVersion: 1,
        artifactDigest: "sha256:fedcba9876543210fedcba9876543210",
        sourceCommit: "def456",
      },
    ]);
    // The lock carries no policy digest: null plus a named unknown, never a guess.
    assert.deepEqual(stack.policy, { pack: "team-default/1", mode: "enforce", digest: null });
    assert.ok(response.body.unknowns.some((line) => line.includes("policy.digest")));
    assert.deepEqual(stack.evidence, { receipt: "dirgha.decision-receipt/1", export: "scitt+jsonl" });
    assert.deepEqual(stack.controlPlane, { enabled: true });
    // Readiness stays unknown: this process does not supervise stack services.
    assert.deepEqual(stack.services, [
      {
        name: "gateway",
        readiness: "unknown",
        healthTarget: { type: "http", url: "http://127.0.0.1:4101/health" },
      },
    ]);
    assert.ok(response.body.unknowns.some((line) => line.includes("service readiness unknown")));
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stack health reports explicit unknowns when no lockfile is configured", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie } = await seed(server, "viewer");
    const response = await api<StackHealthBody>(
      server.baseUrl, "GET", `/api/v1/stack/health?workspaceId=${workspaceId}`, { cookie },
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.status, "unknown");
    assert.equal(response.body.stack, null);
    assert.ok(response.body.unknowns.some((line) => line.includes("not configured")));
    assert.equal(response.body.receiptSchema, "dirgha.decision-receipt/1");
  } finally {
    await server.close();
  }
});

test("stack health reports an unreadable or unsupported lockfile as unknown, not an error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-stack-lock-"));
  const missingPath = join(dir, "absent.lock.json");
  const badSchemaPath = join(dir, "bad.lock.json");
  writeFileSync(badSchemaPath, JSON.stringify({ schema: "other/1", stack: "dirgha/1" }), "utf8");
  try {
    for (const [lockPath, expected] of [
      [missingPath, "unreadable"],
      [badSchemaPath, "unsupported"],
    ] as const) {
      const server = await startTestServer({ stackLockPath: lockPath });
      try {
        const { workspaceId, cookie } = await seed(server);
        const response = await api<StackHealthBody>(
          server.baseUrl, "GET", `/api/v1/stack/health?workspaceId=${workspaceId}`, { cookie },
        );
        assert.equal(response.status, 200);
        assert.equal(response.body.status, "unknown");
        assert.equal(response.body.stack, null);
        assert.ok(
          response.body.unknowns.some((line) => line.includes(expected)),
          `expected an "${expected}" unknown, saw ${JSON.stringify(response.body.unknowns)}`,
        );
      } finally {
        await server.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stack health requires authentication and isolates tenants", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server);
    const stranger = await seed(server);

    const anonymous = await api<Record<string, unknown>>(
      server.baseUrl, "GET", `/api/v1/stack/health?workspaceId=${owner.workspaceId}`,
    );
    assert.equal(anonymous.status, 401);

    const missingWorkspace = await api<Record<string, unknown>>(
      server.baseUrl, "GET", "/api/v1/stack/health", { cookie: owner.cookie },
    );
    assert.equal(missingWorkspace.status, 400);

    const crossTenant = await api<Record<string, unknown>>(
      server.baseUrl, "GET", `/api/v1/stack/health?workspaceId=${owner.workspaceId}`,
      { cookie: stranger.cookie },
    );
    assert.equal(crossTenant.status, 403);

    const ownWorkspace = await api<StackHealthBody>(
      server.baseUrl, "GET", `/api/v1/stack/health?workspaceId=${stranger.workspaceId}`,
      { cookie: stranger.cookie },
    );
    assert.equal(ownWorkspace.status, 200);
    assert.equal(ownWorkspace.body.workspaceId, stranger.workspaceId);
  } finally {
    await server.close();
  }
});
