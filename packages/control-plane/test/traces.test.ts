/**
 * Trace ledger slice: ingest, offline verification, list/get.
 *
 * Bundles are built here the way the real CLI builds them — RFC 8785 canonical
 * entries chained from GENESIS and Ed25519-signed with node:crypto — so the
 * verifier is exercised against the actual wire format, not a mock.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalizeJcs,
  fingerprintOfPublicKey,
  generateEd25519Keypair,
  newId,
  randomToken,
  sha256Hex,
  signCanonical,
  signManifest,
  type Ed25519Keypair,
} from "../src/lib/crypto.ts";
import { verifyTraceBundle } from "../src/traces/verify.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

const SCHEMA = "dirgha.lokahi-trace.v1";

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
    name: "Trace Tester",
    passwordHash: "not-used-in-this-slice",
    createdAt: now,
  });
  const workspace = server.repo.createWorkspace({
    id: newId("wsp"),
    name: "Trace workspace",
    slug: `trace-${randomToken(6).toLowerCase()}`,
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

const VERDICTS = ["ALLOW", "REFUSE", "ESCALATE"] as const;

/** Build and sign a trace exactly like `dirgha demo` does. */
function buildTrace(
  workspace: string,
  keys: Ed25519Keypair,
  reasons: string[] = ["workspace edit allowed", "destructive shell refused"],
): Record<string, unknown> {
  let prev = "GENESIS";
  const entries: Array<Record<string, unknown>> = [];
  reasons.forEach((reason, index) => {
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

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test("ingest stores a CLI-format bundle as valid", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const keys = generateEd25519Keypair();
    const trace = buildTrace(workspaceId, keys, ["allow", "refuse", "escalate"]);

    const response = await api<{ trace: Record<string, unknown>; verification: Record<string, unknown> }>(
      server.baseUrl,
      "POST",
      "/api/v1/traces/ingest",
      { body: { workspaceId, source: "cli", trace, publicKeyPem: keys.publicKeyPem }, cookie, csrf },
    );

    assert.equal(response.status, 201);
    assert.equal(response.body.verification.valid, true);
    assert.equal(response.body.verification.chainValid, true);
    assert.equal(response.body.verification.signatureValid, true);
    assert.equal(response.body.verification.checkedCount, 3);
    assert.equal(response.body.trace.valid, true);
    assert.equal(response.body.trace.source, "cli");
    assert.equal(response.body.trace.traceId, trace.traceId);
    assert.equal((response.body.trace.entries as unknown[]).length, 3);
    assert.equal(response.body.trace.publicKeyPem, keys.publicKeyPem.trim());
  } finally {
    await server.close();
  }
});

test("a tampered entry fails the chain at the edited index", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const keys = generateEd25519Keypair();
    const tampered = clone(buildTrace(workspaceId, keys));
    const entries = tampered.entries as Array<Record<string, unknown>>;
    (entries[1] as Record<string, unknown>).reason = "destructive shell allowed";

    const response = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/traces/verify", {
      body: { trace: tampered, publicKeyPem: keys.publicKeyPem },
      cookie,
      csrf,
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.valid, false);
    assert.equal(response.body.chainValid, false);
    assert.equal(response.body.failedIndex, 1);
    assert.equal(response.body.checkedCount, 2);
    assert.equal(response.body.reason, "chain_broken_at_index_1");

    const ingest = await api<{ trace: Record<string, unknown> }>(server.baseUrl, "POST", "/api/v1/traces/ingest", {
      body: { workspaceId, source: "api", trace: tampered, publicKeyPem: keys.publicKeyPem },
      cookie,
      csrf,
    });
    assert.equal(ingest.status, 201);
    assert.equal(ingest.body.trace.valid, false);
    assert.match(String(ingest.body.trace.verificationReason), /^chain_broken_at_index_1$/);
  } finally {
    await server.close();
  }
});

test("a wrong public key fails only the signature", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId } = await seed(server);
    const signingKeys = generateEd25519Keypair();
    const otherKeys = generateEd25519Keypair();
    const trace = buildTrace(workspaceId, signingKeys);

    const { cookie, csrf } = await seed(server);
    const response = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/traces/verify", {
      body: { trace, publicKeyPem: otherKeys.publicKeyPem },
      cookie,
      csrf,
    });

    assert.equal(response.body.valid, false);
    assert.equal(response.body.chainValid, true);
    assert.equal(response.body.signatureValid, false);
    assert.match(String(response.body.reason), /^signature_invalid:/);
  } finally {
    await server.close();
  }
});

test("verification fails closed without a key and resolves the workspace key when asked", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const keys = generateEd25519Keypair();
    const trace = buildTrace(workspaceId, keys);

    const bare = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/traces/verify", {
      body: { trace },
      cookie,
      csrf,
    });
    assert.equal(bare.body.valid, false);
    assert.equal(bare.body.signatureValid, false);
    assert.equal(bare.body.chainValid, true);
    assert.equal(bare.body.reason, "public_key_required");

    server.repo.saveWorkspaceKey({
      workspaceId,
      publicKeyPem: keys.publicKeyPem,
      privateKeyCiphertext: "test-only-placeholder",
      keyFingerprint: keys.keyFingerprintSha256,
      algorithm: "ed25519",
      createdAt: new Date().toISOString(),
    });
    const withWorkspace = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/traces/verify", {
      body: { trace, workspaceId },
      cookie,
      csrf,
    });
    assert.equal(withWorkspace.body.valid, true);
    assert.equal(withWorkspace.body.signatureValid, true);
  } finally {
    await server.close();
  }
});

test("unsupported schemas and empty bundles are rejected", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId } = await seed(server);
    const keys = generateEd25519Keypair();
    const { cookie, csrf } = await seed(server);

    const wrongSchema = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/traces/verify", {
      body: {
        trace: { schemaVersion: "dirgha.other.v9", entries: [{}], entryCount: 1, chainHead: "x" },
        publicKeyPem: keys.publicKeyPem,
      },
      cookie,
      csrf,
    });
    assert.equal(wrongSchema.body.valid, false);
    assert.equal(wrongSchema.body.reason, "unsupported_trace_schema:dirgha.other.v9");

    const empty = await api<Record<string, unknown>>(server.baseUrl, "POST", "/api/v1/traces/verify", {
      body: {
        trace: {
          schemaVersion: SCHEMA,
          traceId: "t",
          createdAt: new Date().toISOString(),
          workspace: workspaceId,
          entryCount: 0,
          chainHead: "GENESIS",
          entries: [],
        },
        publicKeyPem: keys.publicKeyPem,
      },
      cookie,
      csrf,
    });
    assert.equal(empty.body.valid, false);
    assert.equal(empty.body.reason, "trace_has_no_entries");
  } finally {
    await server.close();
  }
});

test("list reports total/valid/invalid counts and get returns the bundle", async () => {
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server);
    const keys = generateEd25519Keypair();
    const good = buildTrace(workspaceId, keys);
    const tampered = clone(good);
    ((tampered.entries as Array<Record<string, unknown>>)[0] as Record<string, unknown>).verdict = "ALLOW";
    ((tampered.entries as Array<Record<string, unknown>>)[0] as Record<string, unknown>).reason = "edited";

    for (const trace of [good, tampered]) {
      const ingest = await api(server.baseUrl, "POST", "/api/v1/traces/ingest", {
        body: { workspaceId, source: "lokahi", trace, publicKeyPem: keys.publicKeyPem },
        cookie,
        csrf,
      });
      assert.equal(ingest.status, 201);
    }

    const list = await api<{
      traces: Array<Record<string, unknown>>;
      counts: { total: number; valid: number; invalid: number };
    }>(server.baseUrl, "GET", `/api/v1/traces?workspaceId=${workspaceId}`, { cookie });

    assert.equal(list.status, 200);
    assert.deepEqual(list.body.counts, { total: 2, valid: 1, invalid: 1 });
    const stored = list.body.traces.find((entry) => entry.valid === true);
    assert.ok(stored);
    assert.equal((stored.entries as unknown[]).length, 2);

    const detail = await api<{ trace: Record<string, unknown> }>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/${String(stored.id)}`,
      { cookie },
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.body.trace.chainHead, good.chainHead);
    assert.equal((detail.body.trace.entries as unknown[]).length, 2);
    assert.ok(String(detail.body.trace.publicKeyPem).includes("BEGIN PUBLIC KEY"));
  } finally {
    await server.close();
  }
});

test("ingest requires the approver role and a resolvable key", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server, "owner");
    const keys = generateEd25519Keypair();
    const trace = buildTrace(owner.workspaceId, keys);

    const viewer = await seed(server, "viewer");
    server.repo.addMember({
      workspaceId: owner.workspaceId,
      userId: viewer.userId,
      role: "viewer",
      createdAt: new Date().toISOString(),
    });
    const denied = await api(server.baseUrl, "POST", "/api/v1/traces/ingest", {
      body: { workspaceId: owner.workspaceId, source: "cli", trace, publicKeyPem: keys.publicKeyPem },
      cookie: viewer.cookie,
      csrf: viewer.csrf,
    });
    assert.equal(denied.status, 403);

    const noKey = await api<{ error: { code: string; message: string } }>(
      server.baseUrl,
      "POST",
      "/api/v1/traces/ingest",
      { body: { workspaceId: owner.workspaceId, source: "cli", trace }, cookie: owner.cookie, csrf: owner.csrf },
    );
    assert.equal(noKey.status, 400);
    assert.equal(noKey.body.error.code, "public_key_required");

    const unknown = await api(server.baseUrl, "GET", "/api/v1/traces/trc_missing", { cookie: owner.cookie });
    assert.equal(unknown.status, 404);
  } finally {
    await server.close();
  }
});

test("a self-signed bundle verifies against the key it records, not the workspace key", async () => {
  const server = await startTestServer();
  try {
    const owner = await seed(server, "owner");
    const signer = generateEd25519Keypair();
    const workspaceKeys = generateEd25519Keypair();
    // The workspace holds a current key that this bundle's signer never used.
    server.repo.saveWorkspaceKey({
      workspaceId: owner.workspaceId,
      publicKeyPem: workspaceKeys.publicKeyPem,
      privateKeyCiphertext: "not-used-in-this-test",
      keyFingerprint: fingerprintOfPublicKey(workspaceKeys.publicKeyPem),
      algorithm: "ed25519",
      createdAt: new Date().toISOString(),
    });

    const trace = buildTrace(owner.workspaceId, signer);
    trace.publicKeyPem = signer.publicKeyPem;
    // Re-sign so the recorded key is covered by the signature itself.
    const selfSigned = signManifest(trace, signer.privateKeyPem).signedManifest;

    const verified = await api<{ valid: boolean; signatureValid: boolean; checkedCount: number }>(
      server.baseUrl,
      "POST",
      "/api/v1/traces/verify",
      { body: { trace: selfSigned, workspaceId: owner.workspaceId }, cookie: owner.cookie, csrf: owner.csrf },
    );
    assert.equal(verified.status, 200);
    assert.equal(verified.body.valid, true, "the bundle's own key must be the one used");
    assert.equal(verified.body.signatureValid, true);
    assert.equal(verified.body.checkedCount, 2);

    const tampered = clone(selfSigned);
    (tampered.entries as Array<Record<string, unknown>>)[1]!.reason = "destructive shell allowed";
    const rejected = await api<{ valid: boolean; failedIndex?: number; reason?: string }>(
      server.baseUrl,
      "POST",
      "/api/v1/traces/verify",
      { body: { trace: tampered, workspaceId: owner.workspaceId }, cookie: owner.cookie, csrf: owner.csrf },
    );
    assert.equal(rejected.status, 200);
    assert.equal(rejected.body.valid, false);
    assert.equal(rejected.body.failedIndex, 1);
    assert.equal(rejected.body.reason, "chain_broken_at_index_1");

    // Ingest resolves the same way, so a per-record bundle is not stored as invalid.
    const ingest = await api<{ trace: { valid: boolean } }>(server.baseUrl, "POST", "/api/v1/traces/ingest", {
      body: { workspaceId: owner.workspaceId, source: "api", trace: selfSigned },
      cookie: owner.cookie,
      csrf: owner.csrf,
    });
    assert.equal(ingest.status, 201);
    assert.equal(ingest.body.trace.valid, true);
  } finally {
    await server.close();
  }
});

test("the signed `alg` field dispatches fail-closed and legacy bundles without it still verify", () => {
  const keys = generateEd25519Keypair();
  const trace = buildTrace("wsp-alg", keys);

  // Round-trip: new bundles name their algorithm inside the signed bytes and verify.
  assert.equal(trace.alg, "ed25519");
  const ok = verifyTraceBundle(trace, keys.publicKeyPem);
  assert.equal(ok.valid, true);
  assert.equal(ok.signatureValid, true);

  // Reserved ML-DSA identifiers: recognised, explicitly unimplemented, never a fallback.
  for (const alg of ["ml-dsa-44", "ml-dsa-65"]) {
    const res = verifyTraceBundle({ ...trace, alg }, keys.publicKeyPem);
    assert.equal(res.valid, false);
    assert.equal(res.chainValid, true);
    assert.equal(res.signatureValid, false);
    assert.equal(res.reason, `signature_alg_unimplemented:${alg}`);
  }

  // Unknown algorithms are rejected fail-closed.
  const unknown = verifyTraceBundle({ ...trace, alg: "rsa-2048" }, keys.publicKeyPem);
  assert.equal(unknown.valid, false);
  assert.equal(unknown.reason, "unsupported_signature_alg:rsa-2048");

  // `alg` is covered by the signature: stripping it changes the canonical signed bytes.
  const stripped = clone(trace) as Record<string, unknown>;
  delete stripped.alg;
  const strippedRes = verifyTraceBundle(stripped, keys.publicKeyPem);
  assert.equal(strippedRes.valid, false);
  assert.match(String(strippedRes.reason), /^signature_invalid:/);

  // Legacy: a bundle signed before `alg` existed (signed bytes carry no `alg`) verifies.
  const unsigned = {
    seq: 1,
    ts: new Date(Date.UTC(2026, 10, 29, 12, 0, 0)).toISOString(),
    kind: "policy_decision",
    subject: "legacy-entry",
    verdict: "ALLOW",
    reason: "legacy bundle",
    detail: null,
    prevHash: "GENESIS",
  };
  const entryHash = sha256Hex(canonicalizeJcs(unsigned));
  const legacyBody: Record<string, unknown> = {
    schemaVersion: SCHEMA,
    traceId: "trace-legacy",
    createdAt: new Date(Date.UTC(2026, 10, 29, 12, 0, 0)).toISOString(),
    workspace: "wsp-alg",
    entryCount: 1,
    chainHead: entryHash,
    entries: [{ ...unsigned, hash: entryHash }],
    signature_algorithm: "RFC8785-Ed25519",
    signer_key_fingerprint: fingerprintOfPublicKey(keys.publicKeyPem),
  };
  const legacy = { ...legacyBody, signature: signCanonical(legacyBody, keys.privateKeyPem) };
  assert.equal("alg" in legacy, false);
  const legacyRes = verifyTraceBundle(legacy, keys.publicKeyPem);
  assert.equal(legacyRes.valid, true);
  assert.equal(legacyRes.signatureValid, true);
});
