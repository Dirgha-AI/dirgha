/**
 * Control Plane canonical evidence bundle slice.
 *
 * Bundles use the canonical Dirgha wire format, are ingested through the HTTP
 * API, verified offline and projected back for Desktop/audit clients. The
 * root-side compatibility test covers receipts produced by the real signer.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import {
  canonicalizeJcs,
  generateEd25519Keypair,
  newId,
  randomToken,
  sha256Hex,
  type Ed25519Keypair,
} from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

interface Seeded {
  userId: string;
  workspaceId: string;
  cookie: string;
  csrf: string;
}

async function seed(server: TestServer, role: "owner" | "viewer" = "owner"): Promise<Seeded> {
  const now = new Date().toISOString();
  const user = server.repo.createUser({
    id: newId("usr"),
    email: `${randomToken(6).toLowerCase()}@example.test`,
    name: "Evidence Tester",
    passwordHash: "not-used-in-this-slice",
    createdAt: now,
  });
  const workspace = server.repo.createWorkspace({
    id: newId("wsp"),
    name: "Evidence workspace",
    slug: `evidence-${randomToken(6).toLowerCase()}`,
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

function saveKey(server: TestServer, workspaceId: string, keys: Ed25519Keypair): void {
  server.repo.saveWorkspaceKey({
    workspaceId,
    publicKeyPem: keys.publicKeyPem,
    privateKeyCiphertext: "test-only-placeholder",
    keyFingerprint: keys.keyFingerprintSha256,
    algorithm: "ed25519",
    createdAt: new Date().toISOString(),
  });
}

function buildBundle(keys: Ed25519Keypair): Record<string, unknown> {
  const unsigned = {
    schema: "dirgha.decision-receipt/1",
    actionId: "action-1",
    actionDigest: `sha256:${"a".repeat(64)}`,
    decision: "ALLOW",
    reasonCode: "test_allow",
    policy: { pack: "test/1", mode: "enforce" },
    approvals: [],
    obligations: [],
    evidenceRefs: [],
    outcomeRef: null,
    issuedAt: "2026-12-08T00:00:00.000Z",
    issuer: `key:sha256:${keys.keyFingerprintSha256}`,
  };
  const signature = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(unsigned), "utf8"),
    createPrivateKey(keys.privateKeyPem),
  ).toString("base64url");
  return {
    schema: "dirgha.evidence-bundle/1",
    bundleId: `bundle-${randomToken(6).toLowerCase()}`,
    createdAt: "2026-12-08T00:00:00.000Z",
    scope: null,
    limitations: [],
    receipts: [{ ...unsigned, signature: { alg: "Ed25519", kid: "evidence-key", value: signature } }],
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test("ingest verifies and stores a canonical signed bundle, then lists and reads it", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const keys = generateEd25519Keypair();
    saveKey(server, workspaceId, keys);
    const bundle = buildBundle(keys);

    const ingested = await api<{
      bundle: { id: string; verified: boolean; receiptCount: number; document: Record<string, unknown> };
      verification: { ok: boolean; verified: number; errors: unknown[] };
      duplicate: boolean;
    }>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle }, cookie, csrf,
    });
    assert.equal(ingested.status, 201);
    assert.equal(ingested.body.verification.ok, true);
    assert.equal(ingested.body.verification.verified, 1);
    assert.equal(ingested.body.bundle.verified, true);
    assert.equal(ingested.body.bundle.receiptCount, 1);
    assert.equal(ingested.body.bundle.document.schema, "dirgha.evidence-bundle/1");
    assert.equal(ingested.body.duplicate, false);
    const stored = server.repo.listEvidenceBundles(workspaceId)[0]!;
    assert.equal(stored.bundleJson, canonicalizeJcs(bundle));
    assert.equal(stored.bundleDigest, sha256Hex(canonicalizeJcs(bundle)));
    assert.equal(stored.publicKeyPem, keys.publicKeyPem);

    const duplicate = await api<{ duplicate: boolean }>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle }, cookie, csrf,
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);

    const listed = await api<{ bundles: Array<{ id: string }> }>(
      server.baseUrl, "GET", `/api/v1/evidence/bundles?workspaceId=${workspaceId}`, { cookie },
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.bundles.length, 1);

    const read = await api<{ bundle: { id: string; document: Record<string, unknown> } }>(
      server.baseUrl, "GET", `/api/v1/evidence/bundles/${ingested.body.bundle.id}?workspaceId=${workspaceId}`, { cookie },
    );
    assert.equal(read.status, 200);
    assert.equal(read.body.bundle.id, ingested.body.bundle.id);
    assert.equal(read.body.bundle.document.schema, "dirgha.evidence-bundle/1");
  } finally {
    await server.close();
  }
});

test("tampered evidence is rejected before persistence", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const keys = generateEd25519Keypair();
    saveKey(server, workspaceId, keys);
    const bundle = clone(buildBundle(keys));
    const receipts = bundle.receipts as Array<Record<string, unknown>>;
    receipts[0]!.decision = "DENY";

    const response = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle }, cookie, csrf,
    });
    assert.equal(response.status, 422);
    assert.equal((response.body.error as { code: string }).code, "evidence_verification_failed");
    assert.equal(server.repo.listEvidenceBundles(workspaceId).length, 0);
  } finally {
    await server.close();
  }
});

test("verify endpoint checks signatures without writing a bundle", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie } = await seed(server);
    const keys = generateEd25519Keypair();
    saveKey(server, workspaceId, keys);
    const bundle = buildBundle(keys);

    const valid = await api<{ ok: boolean; verified: number }>(server.baseUrl, "POST", "/api/v1/evidence/bundles/verify", {
      body: { workspaceId, bundle }, cookie,
    });
    assert.equal(valid.status, 200);
    assert.equal(valid.body.ok, true);
    assert.equal(valid.body.verified, 1);
    assert.equal(server.repo.listEvidenceBundles(workspaceId).length, 0);

    const tampered = clone(bundle);
    (tampered.receipts as Array<Record<string, unknown>>)[0]!.reasonCode = "tampered";
    const invalid = await api<{ ok: boolean }>(server.baseUrl, "POST", "/api/v1/evidence/bundles/verify", {
      body: { workspaceId, bundle: tampered }, cookie,
    });
    assert.equal(invalid.status, 200);
    assert.equal(invalid.body.ok, false);
  } finally {
    await server.close();
  }
});

test("ingest fails closed when the workspace has no trusted signing key", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const bundle = buildBundle(generateEd25519Keypair());
    const response = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle }, cookie, csrf,
    });
    assert.equal(response.status, 400);
    assert.equal((response.body.error as { code: string }).code, "evidence_key_required");
  } finally {
    await server.close();
  }
});

test("a bundle signed by a different key is rejected before persistence", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    saveKey(server, workspaceId, generateEd25519Keypair());
    const bundle = buildBundle(generateEd25519Keypair());
    const response = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle }, cookie, csrf,
    });
    assert.equal(response.status, 422);
    assert.equal((response.body.error as { code: string }).code, "evidence_verification_failed");
    assert.equal(server.repo.listEvidenceBundles(workspaceId).length, 0);
  } finally {
    await server.close();
  }
});

test("ingest requires an authenticated approver and a valid CSRF token", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server, "viewer");
    const keys = generateEd25519Keypair();
    saveKey(server, workspaceId, keys);
    const bundle = buildBundle(keys);

    const anonymous = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle },
    });
    assert.equal(anonymous.status, 401);

    const missingCsrf = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle }, cookie,
    });
    assert.equal(missingCsrf.status, 403);

    const viewer = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle }, cookie, csrf,
    });
    assert.equal(viewer.status, 403);
    assert.equal(server.repo.listEvidenceBundles(workspaceId).length, 0);
  } finally {
    await server.close();
  }
});

test("evidence reads and writes are isolated by workspace", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server);
    const stranger = await seed(server);
    const keys = generateEd25519Keypair();
    saveKey(server, owner.workspaceId, keys);
    const ingested = await api<{ bundle: { id: string } }>(
      server.baseUrl,
      "POST",
      "/api/v1/evidence/bundles/ingest",
      { body: { workspaceId: owner.workspaceId, bundle: buildBundle(keys) }, cookie: owner.cookie, csrf: owner.csrf },
    );
    assert.equal(ingested.status, 201);

    const strangerList = await api<{ bundles: unknown[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/evidence/bundles?workspaceId=${stranger.workspaceId}`,
      { cookie: stranger.cookie },
    );
    assert.equal(strangerList.status, 200);
    assert.deepEqual(strangerList.body.bundles, []);

    const crossTenantRead = await api<Record<string, unknown>>(
      server.baseUrl,
      "GET",
      `/api/v1/evidence/bundles/${ingested.body.bundle.id}?workspaceId=${stranger.workspaceId}`,
      { cookie: stranger.cookie },
    );
    assert.equal(crossTenantRead.status, 404);

    const crossTenantWrite = await api<Record<string, unknown>>(
      server.baseUrl,
      "POST",
      "/api/v1/evidence/bundles/ingest",
      { body: { workspaceId: owner.workspaceId, bundle: buildBundle(keys) }, cookie: stranger.cookie, csrf: stranger.csrf },
    );
    assert.equal(crossTenantWrite.status, 403);
    assert.equal(server.repo.listEvidenceBundles(owner.workspaceId).length, 1);
  } finally {
    await server.close();
  }
});

test("a failed event write rolls back the bundle so a retry ingests it with its event", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const keys = generateEd25519Keypair();
    saveKey(server, workspaceId, keys);
    const bundle = buildBundle(keys);
    const original = server.repo.appendEvent.bind(server.repo);
    server.repo.appendEvent = (
      _input: { id: string; workspaceId: string; type: string; payloadJson: string; createdAt: string },
    ): never => {
      throw new Error("injected event failure");
    };
    const failed = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle }, cookie, csrf,
    });
    server.repo.appendEvent = original;
    assert.equal(failed.status, 500);
    assert.equal(server.repo.listEvidenceBundles(workspaceId).length, 0);
    assert.equal(
      server.repo.listEvents(workspaceId).filter((event) => event.type === "evidence.ingested").length,
      0,
    );

    const retried = await api<{ duplicate: boolean }>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle }, cookie, csrf,
    });
    assert.equal(retried.status, 201);
    assert.equal(retried.body.duplicate, false);
    assert.equal(server.repo.listEvidenceBundles(workspaceId).length, 1);
    assert.equal(
      server.repo.listEvents(workspaceId).filter((event) => event.type === "evidence.ingested").length,
      1,
    );
  } finally {
    await server.close();
  }
});

function signedReceipt(keys: Ed25519Keypair, actionId: string): Record<string, unknown> {
  const unsigned = {
    schema: "dirgha.decision-receipt/1",
    actionId,
    actionDigest: `sha256:${"a".repeat(64)}`,
    decision: "ALLOW",
    reasonCode: "test_allow",
    policy: { pack: "test/1", mode: "enforce" },
    approvals: [],
    obligations: [],
    evidenceRefs: [],
    outcomeRef: null,
    issuedAt: "2026-12-08T00:00:00.000Z",
    issuer: `key:sha256:${keys.keyFingerprintSha256}`,
  };
  const signature = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(unsigned), "utf8"),
    createPrivateKey(keys.privateKeyPem),
  ).toString("base64url");
  return { ...unsigned, signature: { alg: "Ed25519", kid: "evidence-key", value: signature } };
}

function signedCheckpoint(
  keys: Ed25519Keypair,
  receipts: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const unsigned = {
    schema: "dirgha.evidence-checkpoint/1",
    count: receipts.length,
    headDigest: `sha256:${sha256Hex(canonicalizeJcs(receipts[receipts.length - 1]))}`,
    chainDigest: `sha256:${sha256Hex(receipts.map((receipt) => canonicalizeJcs(receipt)).join("\n"))}`,
    createdAt: "2026-12-08T00:00:00.000Z",
    issuer: `key:sha256:${keys.keyFingerprintSha256}`,
  };
  const signature = cryptoSign(
    null,
    Buffer.from(canonicalizeJcs(unsigned), "utf8"),
    createPrivateKey(keys.privateKeyPem),
  ).toString("base64url");
  return { ...unsigned, signature: { alg: "Ed25519", kid: "evidence-key", value: signature } };
}

function checkpointBundle(keys: Ed25519Keypair): Record<string, unknown> {
  const receipts = [signedReceipt(keys, "action-1"), signedReceipt(keys, "action-2")];
  return {
    schema: "dirgha.evidence-bundle/1",
    bundleId: `bundle-${randomToken(6).toLowerCase()}`,
    createdAt: "2026-12-08T00:00:00.000Z",
    scope: null,
    limitations: [],
    receipts,
    checkpoint: signedCheckpoint(keys, receipts),
  };
}

test("a bundle carrying a valid signed checkpoint ingests and reads back with the checkpoint", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const keys = generateEd25519Keypair();
    saveKey(server, workspaceId, keys);
    const bundle = checkpointBundle(keys);

    const ingested = await api<{
      bundle: { id: string; document: Record<string, unknown> };
      verification: { ok: boolean; verified: number };
    }>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle }, cookie, csrf,
    });
    assert.equal(ingested.status, 201);
    assert.equal(ingested.body.verification.ok, true);
    assert.equal(ingested.body.verification.verified, 2);

    // The audit/export read emits the canonical stored document, checkpoint
    // included verbatim, so an auditor can re-verify truncation offline.
    const read = await api<{ bundle: { document: Record<string, unknown> } }>(
      server.baseUrl, "GET", `/api/v1/evidence/bundles/${ingested.body.bundle.id}?workspaceId=${workspaceId}`, { cookie },
    );
    assert.equal(read.status, 200);
    const checkpoint = read.body.bundle.document.checkpoint as Record<string, unknown>;
    assert.equal(checkpoint.schema, "dirgha.evidence-checkpoint/1");
    assert.equal(checkpoint.count, 2);
  } finally {
    await server.close();
  }
});

test("a truncated bundle is rejected at ingest and named truncated by verify", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const keys = generateEd25519Keypair();
    saveKey(server, workspaceId, keys);
    const truncated = clone(checkpointBundle(keys));
    truncated.receipts = (truncated.receipts as unknown[]).slice(0, 1);

    const verified = await api<{ ok: boolean; errors: unknown[] }>(
      server.baseUrl, "POST", "/api/v1/evidence/bundles/verify",
      { body: { workspaceId, bundle: truncated }, cookie },
    );
    assert.equal(verified.status, 200);
    assert.equal(verified.body.ok, false);
    assert.ok(
      JSON.stringify(verified.body.errors).includes("truncated"),
      `expected a truncated error, saw ${JSON.stringify(verified.body.errors)}`,
    );

    const ingested = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle: truncated }, cookie, csrf,
    });
    assert.equal(ingested.status, 422);
    assert.equal(server.repo.listEvidenceBundles(workspaceId).length, 0);
  } finally {
    await server.close();
  }
});

test("a checkpoint edited after signing is rejected before persistence", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const keys = generateEd25519Keypair();
    saveKey(server, workspaceId, keys);
    const tampered = clone(checkpointBundle(keys));
    (tampered.checkpoint as Record<string, unknown>).count = 1;

    const ingested = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/evidence/bundles/ingest", {
      body: { workspaceId, bundle: tampered }, cookie, csrf,
    });
    assert.equal(ingested.status, 422);
    assert.equal(server.repo.listEvidenceBundles(workspaceId).length, 0);
  } finally {
    await server.close();
  }
});
