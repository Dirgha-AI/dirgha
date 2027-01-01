/**
 * KMS/HSM envelope-key custody and signing-key rotation drill.
 *
 * A local HTTP server implements the AWS KMS JSON 1.1 operations the control
 * plane uses (`Encrypt`, `Decrypt`, `ReEncrypt`) with real random ciphertext
 * blobs, so the client's SigV4 signing, request/response handling and failure
 * paths are exercised over real HTTP with no external network.
 *
 * Proves: KMS config fails closed; the master key unwraps through KMS and a
 * KMS outage refuses startup; workspace key rotation retires the old key while
 * old receipts keep verifying and new writes use the new fingerprint; revoking
 * a retired key makes its receipts fail closed; master-key rotation re-wraps
 * every sealed key so the old master key stops decrypting; and audit exports
 * signed before a rotation still verify offline.
 */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { Repository } from "../src/db/repository.ts";
import { KmsError } from "../src/kms/client.ts";
import { loadKmsConfig, type KmsConfig } from "../src/kms/config.ts";
import {
  resolveMasterKey,
  rotateMasterKey,
  withResolvedMasterKey,
  wrapMasterKey,
} from "../src/kms/master-key.ts";
import {
  canonicalizeJcs,
  decryptSecret,
  encryptSecret,
  generateEd25519Keypair,
  signCanonical,
  verifyCanonical,
} from "../src/lib/crypto.ts";
import {
  getOrCreateKey,
  listWorkspaceKeyVersions,
  loadPrivateKey,
  revokeWorkspaceKey,
  rotateWorkspaceKey,
  verifyWithWorkspaceKeys,
} from "../src/policies/keys.ts";
import { verifyManifest } from "../src/lib/crypto.ts";
import { verifyAuditExportBundle } from "../src/traces/export.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

interface FakeKms {
  endpoint: string;
  requests: Array<{ target: string; authorization: string | undefined; body: Record<string, unknown> }>;
  failMode: boolean;
  blobs: Map<string, { plaintext: Buffer; keyId: string; context: Record<string, string> }>;
  close(): Promise<void>;
}

async function startFakeKms(): Promise<FakeKms> {
  const blobs = new Map<string, { plaintext: Buffer; keyId: string; context: Record<string, string> }>();
  const requests: FakeKms["requests"] = [];
  let counter = 0;
  const state = { failMode: false } as FakeKms;

  const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    const text = Buffer.concat(chunks).toString("utf8");
    return text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
  };

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/x-amz-json-1.1" });
    res.end(payload);
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req);
      const target = String(req.headers["x-amz-target"] ?? "");
      requests.push({
        target,
        authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        body,
      });
      if (state.failMode) {
        send(res, 500, { __type: "KMSInternalException", message: "kms unavailable" });
        return;
      }
      const context = (body.EncryptionContext as Record<string, string> | undefined) ?? {};
      if (target === "TrentService.Encrypt") {
        const plaintext = Buffer.from(String(body.Plaintext ?? ""), "base64");
        const keyId = String(body.KeyId ?? "");
        const id = `kmsblob_${++counter}`;
        blobs.set(id, { plaintext, keyId, context });
        send(res, 200, { CiphertextBlob: Buffer.from(id, "utf8").toString("base64"), KeyId: keyId });
        return;
      }
      if (target === "TrentService.Decrypt") {
        const id = Buffer.from(String(body.CiphertextBlob ?? ""), "base64").toString("utf8");
        const blob = blobs.get(id);
        if (!blob) {
          send(res, 400, { __type: "NotFoundException", message: "unknown ciphertext" });
          return;
        }
        if (JSON.stringify(blob.context) !== JSON.stringify(context)) {
          send(res, 400, { __type: "InvalidCiphertextException", message: "encryption context mismatch" });
          return;
        }
        send(res, 200, { Plaintext: blob.plaintext.toString("base64"), KeyId: blob.keyId });
        return;
      }
      if (target === "TrentService.ReEncrypt") {
        const id = Buffer.from(String(body.CiphertextBlob ?? ""), "base64").toString("utf8");
        const blob = blobs.get(id);
        if (!blob) {
          send(res, 400, { __type: "NotFoundException", message: "unknown ciphertext" });
          return;
        }
        const destination = String(body.DestinationKeyId ?? "");
        const nextId = `kmsblob_${++counter}`;
        blobs.set(nextId, {
          plaintext: blob.plaintext,
          keyId: destination,
          context: (body.DestinationEncryptionContext as Record<string, string> | undefined) ?? {},
        });
        send(res, 200, {
          CiphertextBlob: Buffer.from(nextId, "utf8").toString("base64"),
          SourceKeyId: blob.keyId,
          KeyId: destination,
        });
        return;
      }
      send(res, 400, { __type: "UnknownOperationException", message: `unsupported ${target}` });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  state.endpoint = `http://127.0.0.1:${port}`;
  state.requests = requests;
  state.blobs = blobs;
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return state;
}

const TEST_KMS_ACCESS_KEY_ID = ["AKIA", "FAKEKEY000000001"].join("");

function kmsConfig(endpoint: string, overrides: Partial<KmsConfig> = {}): KmsConfig {
  return {
    provider: "aws-kms",
    endpoint,
    region: "eu-west-1",
    keyId: "alias/dirgha-master",
    wrappedMasterKey: null,
    allowPlaintextFallback: false,
    accessKeyId: TEST_KMS_ACCESS_KEY_ID,
    secretAccessKey: "fake-secret-access-key-for-tests",
    sessionToken: null,
    timeoutMs: 2_000,
    ...overrides,
  };
}

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({ DIRGHA_MASTER_KEY: "master-key-A-0123456789abcdef0123456789abcdef" } as NodeJS.ProcessEnv),
    ...overrides,
  };
}

function tempRepo(): { repo: Repository; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-kms-"));
  const repo = new Repository(join(dir, "test.sqlite"));
  return {
    repo,
    cleanup: () => {
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedWorkspace(repo: Repository, tag: string): string {
  const now = new Date().toISOString();
  const user = repo.createUser({
    id: `usr_${tag}`,
    email: `${tag}@example.test`,
    name: tag,
    passwordHash: "not-used",
    createdAt: now,
  });
  const workspace = repo.createWorkspace({
    id: `wsp_${tag}`,
    name: tag,
    slug: tag,
    createdBy: user.id,
    createdAt: now,
  });
  return workspace.id;
}

test("KMS configuration fails closed on missing or malformed settings", () => {
  assert.equal(loadKmsConfig({} as NodeJS.ProcessEnv), undefined);
  assert.throws(
    () => loadKmsConfig({ DIRGHA_KMS_PROVIDER: "aws-kms" } as NodeJS.ProcessEnv),
    /DIRGHA_KMS_ENDPOINT is required/,
  );
  assert.throws(
    () =>
      loadKmsConfig({
        DIRGHA_KMS_PROVIDER: "aws-kms",
        DIRGHA_KMS_ENDPOINT: "http://kms.example.test",
        DIRGHA_KMS_KEY_ID: "alias/k",
      } as NodeJS.ProcessEnv),
    /must use https/,
    "plain http to a non-loopback KMS endpoint is refused",
  );
  assert.throws(
    () => loadKmsConfig({ DIRGHA_KMS_PROVIDER: "aws-kms", DIRGHA_KMS_ENDPOINT: "https://kms.example.test" } as NodeJS.ProcessEnv),
    /DIRGHA_KMS_KEY_ID is required/,
  );
  assert.throws(
    () => loadKmsConfig({ DIRGHA_KMS_PROVIDER: "vault" } as NodeJS.ProcessEnv),
    /DIRGHA_KMS_PROVIDER must be "aws-kms"/,
  );
  assert.throws(
    () => loadKmsConfig({ DIRGHA_MASTER_KEY_CIPHERTEXT: "abc" } as NodeJS.ProcessEnv),
    /requires DIRGHA_KMS_PROVIDER=aws-kms/,
  );
  assert.throws(
    () =>
      loadKmsConfig({
        DIRGHA_KMS_PROVIDER: "aws-kms",
        DIRGHA_KMS_ENDPOINT: "https://kms.example.test",
        DIRGHA_KMS_KEY_ID: "alias/k",
        DIRGHA_KMS_ACCESS_KEY_ID: "AKIA",
      } as NodeJS.ProcessEnv),
    /must be set together/,
  );
  const parsed = loadKmsConfig({
    DIRGHA_KMS_PROVIDER: "aws-kms",
    DIRGHA_KMS_ENDPOINT: "https://kms.example.test/",
    DIRGHA_KMS_KEY_ID: "alias/k",
    DIRGHA_KMS_REGION: "eu-central-1",
    DIRGHA_MASTER_KEY_CIPHERTEXT: "d3JhcHBlZA==",
  } as NodeJS.ProcessEnv);
  assert.equal(parsed?.endpoint, "https://kms.example.test");
  assert.equal(parsed?.region, "eu-central-1");
  assert.equal(parsed?.wrappedMasterKey, "d3JhcHBlZA==");
  assert.equal(parsed?.allowPlaintextFallback, false);
  const plaintextAllowed = loadKmsConfig({
    DIRGHA_KMS_PROVIDER: "aws-kms",
    DIRGHA_KMS_ENDPOINT: "https://kms.example.test",
    DIRGHA_KMS_KEY_ID: "alias/k",
    DIRGHA_KMS_ALLOW_PLAINTEXT: "1",
  } as NodeJS.ProcessEnv);
  assert.equal(plaintextAllowed?.allowPlaintextFallback, true);
  assert.throws(
    () =>
      loadKmsConfig({
        DIRGHA_KMS_PROVIDER: "aws-kms",
        DIRGHA_KMS_ENDPOINT: "https://kms.example.test",
        DIRGHA_KMS_KEY_ID: "alias/k",
        DIRGHA_KMS_ALLOW_PLAINTEXT: "yes",
      } as NodeJS.ProcessEnv),
    /DIRGHA_KMS_ALLOW_PLAINTEXT must be 1 or true/,
  );
  assert.throws(
    () => loadConfig({ DIRGHA_KMS_PROVIDER: "aws-kms" } as NodeJS.ProcessEnv),
    /DIRGHA_KMS_ENDPOINT is required/,
  );
});

test("the master key wraps and unwraps through KMS with SigV4, and a KMS outage fails closed", async () => {
  const kms = await startFakeKms();
  try {
    const kmsCfg = kmsConfig(kms.endpoint);
    const masterKey = "a".repeat(64);
    const wrapped = await wrapMasterKey(kmsCfg, masterKey);
    assert.ok(wrapped.length > 0);

    const resolved = await resolveMasterKey(baseConfig({ masterKey: null, kms: { ...kmsCfg, wrappedMasterKey: wrapped } }));
    assert.equal(resolved.masterKey, masterKey);
    assert.equal(resolved.source, "kms");
    assert.equal(resolved.kekId, "alias/dirgha-master");

    // Requests were SigV4-signed and targeted the KMS JSON 1.1 operations.
    assert.deepEqual(
      kms.requests.map((request) => request.target),
      ["TrentService.Encrypt", "TrentService.Decrypt"],
    );
    for (const request of kms.requests) {
      assert.match(
        request.authorization ?? "",
        new RegExp(
          `^AWS4-HMAC-SHA256 Credential=${TEST_KMS_ACCESS_KEY_ID}/\\d{8}/eu-west-1/kms/aws4_request, SignedHeaders=`,
        ),
      );
    }

    // A ciphertext the KMS does not know is refused, never silently accepted.
    await assert.rejects(
      () => resolveMasterKey(baseConfig({ masterKey: null, kms: { ...kmsCfg, wrappedMasterKey: Buffer.from("unknown").toString("base64") } })),
      (error: unknown) => error instanceof KmsError && error.code === "NotFoundException",
    );

    // A KMS outage refuses startup (no plaintext fallback).
    kms.failMode = true;
    await assert.rejects(
      () => withResolvedMasterKey(baseConfig({ masterKey: null, kms: { ...kmsCfg, wrappedMasterKey: wrapped } })),
      (error: unknown) => error instanceof KmsError && error.retryable === true,
    );
    kms.failMode = false;

    // With KMS configured but no wrapped key and no plaintext key: refuse.
    await assert.rejects(
      () => resolveMasterKey(baseConfig({ masterKey: null, kms: kmsCfg })),
      /neither DIRGHA_MASTER_KEY_CIPHERTEXT nor DIRGHA_MASTER_KEY/,
    );

    // KMS configured with a plaintext env key and no wrapped ciphertext is a
    // refusal unless the operator explicitly opts in; the resolved source is
    // threaded into the config so the banner never claims KMS custody.
    await assert.rejects(
      () => resolveMasterKey(baseConfig({ masterKey: "b".repeat(64), kms: kmsCfg })),
      /DIRGHA_KMS_ALLOW_PLAINTEXT=1/,
    );
    const plaintext = await resolveMasterKey(
      baseConfig({ masterKey: "b".repeat(64), kms: { ...kmsCfg, allowPlaintextFallback: true } }),
    );
    assert.equal(plaintext.source, "env");
    const plaintextConfig = await withResolvedMasterKey(
      baseConfig({ masterKey: "b".repeat(64), kms: { ...kmsCfg, allowPlaintextFallback: true } }),
    );
    assert.equal(plaintextConfig.masterKeySource, "env");
    const kmsConfigResolved = await withResolvedMasterKey(
      baseConfig({ masterKey: null, kms: { ...kmsCfg, wrappedMasterKey: wrapped } }),
    );
    assert.equal(kmsConfigResolved.masterKeySource, "kms");
  } finally {
    await kms.close();
  }
});

test("workspace key rotation drill: old receipts verify, new writes use the new key, revocation fails closed", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "kms-rotate@example.test");
    const workspace = await createWorkspace(server, session, "KMS rotate workspace");
    const workspaceId = workspace.id;

    // Mint v1 by signing a policy.
    const created = await api<{ policy: { id: string } }>(server.baseUrl, "POST", "/api/v1/policies", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { workspaceId, name: "rotate-policy", starterKey: "developer-safe" },
    });
    assert.equal(created.status, 201);
    const signedV1 = await api<{ policy: { signedManifest: Record<string, unknown>; signerFingerprint: string } }>(
      server.baseUrl,
      "POST",
      `/api/v1/policies/${created.body.policy.id}/sign`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(signedV1.status, 200, JSON.stringify(signedV1.body));
    const fingerprintV1 = signedV1.body.policy.signerFingerprint;
    const manifestV1 = signedV1.body.policy.signedManifest;

    // Sign a canonical payload with v1 for the key-history verifier.
    const privateV1 = loadPrivateKey(server.repo, server.config, workspaceId) as string;
    const payload = { receipt: "r-1", action: "deploy" };
    const signatureV1 = signCanonical(payload, privateV1);

    const listedBefore = await api<{ active: { keyFingerprint: string; version: number }; versions: unknown[] }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/keys`,
      { cookie: session.cookie },
    );
    assert.equal(listedBefore.status, 200);
    assert.equal(listedBefore.body.active.keyFingerprint, fingerprintV1);
    assert.equal(listedBefore.body.active.version, 1);
    assert.equal(listedBefore.body.versions.length, 1);

    // A viewer cannot rotate.
    const viewer = await registerUser(server, "kms-viewer@example.test");
    await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/members`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { email: "kms-viewer@example.test", role: "viewer" },
    });
    const viewerRotate = await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/keys/rotate`, {
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(viewerRotate.status, 403);

    // Rotate: v1 retired, v2 active.
    const rotated = await api<{
      rotated: boolean;
      active: { keyFingerprint: string; version: number; status: string; id: string };
      retired: { keyFingerprint: string; version: number; status: string; id: string };
    }>(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/keys/rotate`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
    });
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    assert.equal(rotated.body.rotated, true);
    assert.equal(rotated.body.active.version, 2);
    assert.equal(rotated.body.active.status, "active");
    assert.equal(rotated.body.retired.version, 1);
    assert.equal(rotated.body.retired.status, "retired");
    assert.notEqual(rotated.body.active.keyFingerprint, fingerprintV1);

    // Old receipt still verifies against the retired key, with or without a fingerprint.
    const verifiedOld = verifyWithWorkspaceKeys(server.repo, workspaceId, payload, signatureV1, fingerprintV1);
    assert.equal(verifiedOld.valid, true);
    assert.equal(verifiedOld.status, "retired");
    assert.equal(verifiedOld.version, 1);
    const verifiedOldNoFingerprint = verifyWithWorkspaceKeys(server.repo, workspaceId, payload, signatureV1);
    assert.equal(verifiedOldNoFingerprint.valid, true);
    assert.equal(verifiedOldNoFingerprint.keyFingerprint, fingerprintV1);

    // New writes use v2.
    const privateV2 = loadPrivateKey(server.repo, server.config, workspaceId) as string;
    const signatureV2 = signCanonical(payload, privateV2);
    assert.notEqual(signatureV2, signatureV1);
    const verifiedNew = verifyWithWorkspaceKeys(server.repo, workspaceId, payload, signatureV2);
    assert.equal(verifiedNew.valid, true);
    assert.equal(verifiedNew.status, "active");
    assert.equal(verifiedNew.keyFingerprint, rotated.body.active.keyFingerprint);

    // A new policy signature carries the v2 fingerprint; the v1 manifest still verifies offline.
    const signedV2 = await api<{ policy: { signedManifest: Record<string, unknown>; signerFingerprint: string } }>(
      server.baseUrl,
      "POST",
      `/api/v1/policies/${created.body.policy.id}/sign`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(signedV2.status, 200);
    assert.equal(signedV2.body.policy.signerFingerprint, rotated.body.active.keyFingerprint);
    const v1PublicKey = (await api<{ versions: Array<{ keyFingerprint: string; publicKeyPem: string }> }>(
      server.baseUrl,
      "GET",
      `/api/v1/workspaces/${workspaceId}/keys`,
      { cookie: session.cookie },
    )).body.versions.find((version) => version.keyFingerprint === fingerprintV1)?.publicKeyPem as string;
    assert.equal(verifyManifest(manifestV1, v1PublicKey).valid, true);

    // The active key cannot be revoked directly.
    const revokeActive = await api<{ error: { code: string } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/keys/${rotated.body.active.id}/revoke`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(revokeActive.status, 409);
    assert.equal(revokeActive.body.error.code, "active_key_not_revocable");

    // Revoking the retired key makes its receipts fail closed.
    const revoked = await api<{ revoked: boolean; version: { status: string } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/keys/${rotated.body.retired.id}/revoke`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal(revoked.body.revoked, true);
    assert.equal(revoked.body.version.status, "revoked");
    const afterRevoke = verifyWithWorkspaceKeys(server.repo, workspaceId, payload, signatureV1, fingerprintV1);
    assert.equal(afterRevoke.valid, false);
    assert.equal(afterRevoke.reason, "signer_key_revoked");
    // The active key is unaffected.
    assert.equal(verifyWithWorkspaceKeys(server.repo, workspaceId, payload, signatureV2).valid, true);

    // Unknown key id is a 404.
    const missing = await api(server.baseUrl, "POST", `/api/v1/workspaces/${workspaceId}/keys/wkv_missing/revoke`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
    });
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});

test("master-key rotation re-wraps every sealed secret so the old master key stops decrypting", async () => {
  const kms = await startFakeKms();
  const { repo, cleanup } = tempRepo();
  try {
    const workspaceId = seedWorkspace(repo, "rewrap");
    const userId = "usr_rewrap";
    const masterA = "master-key-A-0123456789abcdef0123456789abcdef";
    const configA = baseConfig({ masterKey: masterA });
    const key = getOrCreateKey(repo, configA, workspaceId, new Date("2026-12-27T00:00:00.000Z"));
    const ciphertextBefore = repo.workspaceKey(workspaceId)?.privateKeyCiphertext as string;
    const payload = { receipt: "r-rewrap" };
    const signature = signCanonical(payload, loadPrivateKey(repo, configA, workspaceId) as string);

    // Seed every other table that seals a secret under the master key.
    const now = "2026-12-27T00:00:00.000Z";
    const sealed = {
      siem: encryptSecret("siem-hmac-secret", masterA),
      mfa: encryptSecret("totp-secret", masterA),
      oauth: encryptSecret("oauth-access-token", masterA),
      trigger: encryptSecret("automation-signing-secret", masterA),
      mcp: encryptSecret("mcp-env-value", masterA),
    };
    repo.db
      .prepare(
        `INSERT INTO siem_configs (workspace_id, enabled, sink_type, format, url, secret_ciphertext, batch_size, updated_by, updated_at)
         VALUES (?, 1, 'webhook', 'json', 'https://siem.example.test/hook', ?, 100, ?, ?)`,
      )
      .run(workspaceId, sealed.siem, userId, now);
    repo.db
      .prepare(
        `INSERT INTO user_mfa (user_id, secret_encrypted, enabled, recovery_codes_hash, created_at, updated_at)
         VALUES (?, ?, 1, '[]', ?, ?)`,
      )
      .run(userId, sealed.mfa, now, now);
    repo.db
      .prepare(
        `INSERT INTO oauth_tokens (user_id, provider, token_ciphertext, scope, created_at, updated_at)
         VALUES (?, 'github', ?, 'repo', ?, ?)`,
      )
      .run(userId, sealed.oauth, now, now);
    repo.db
      .prepare(
        `INSERT INTO automations (id, workspace_id, name, prompt, trigger_type, created_by, created_at, updated_at)
         VALUES ('aut_rewrap', ?, 'rewrap', 'prompt', 'webhook', ?, ?, ?)`,
      )
      .run(workspaceId, userId, now, now);
    repo.db
      .prepare(
        `INSERT INTO automation_event_triggers (id, automation_id, workspace_id, provider, event_types_json, signing_secret_ciphertext, signing_secret_hash, enabled, created_by, created_at, updated_at)
         VALUES ('aet_rewrap', 'aut_rewrap', ?, 'gitlab', '[]', ?, 'hash', 1, ?, ?, ?)`,
      )
      .run(workspaceId, sealed.trigger, userId, now, now);
    repo.db
      .prepare(
        `INSERT INTO mcp_servers (id, workspace_id, name, command, args_json, env_sealed, created_by, created_at)
         VALUES ('mcp_rewrap', ?, 'rewrap', 'node', '[]', ?, ?, ?)`,
      )
      .run(workspaceId, JSON.stringify({ API_TOKEN: sealed.mcp }), userId, now);

    const kmsCfg = kmsConfig(kms.endpoint);
    const rotated = await rotateMasterKey({ repo, oldMasterKey: masterA, kms: kmsCfg });
    assert.notEqual(rotated.masterKey, masterA);
    assert.ok(rotated.wrappedMasterKey);
    assert.equal(rotated.rewrappedByTable.workspace_key_versions, 1);
    assert.equal(rotated.rewrappedByTable.workspace_keys, 1);
    assert.equal(rotated.rewrappedByTable.siem_configs, 1);
    assert.equal(rotated.rewrappedByTable.user_mfa, 1);
    assert.equal(rotated.rewrappedByTable.oauth_tokens, 1);
    assert.equal(rotated.rewrappedByTable.automation_event_triggers, 1);
    assert.equal(rotated.rewrappedByTable.mcp_servers, 1);
    assert.equal(rotated.rewrapped, 7);

    // The new master key unwraps from KMS and decrypts the workspace key.
    const resolved = await resolveMasterKey(baseConfig({ masterKey: null, kms: { ...kmsCfg, wrappedMasterKey: rotated.wrappedMasterKey } }));
    assert.equal(resolved.masterKey, rotated.masterKey);
    const configB = baseConfig({ masterKey: resolved.masterKey });
    const privateB = loadPrivateKey(repo, configB, workspaceId) as string;
    assert.equal(verifyCanonical(payload, signature, key.publicKeyPem), true);
    assert.equal(signCanonical(payload, privateB).startsWith("ed25519:"), true);

    const read = (sql: string, ...args: string[]): string =>
      (repo.db.prepare(sql).get(...args) as Record<string, string>).v as string;
    const siemAfter = read("SELECT secret_ciphertext AS v FROM siem_configs WHERE workspace_id = ?", workspaceId);
    const mfaAfter = read("SELECT secret_encrypted AS v FROM user_mfa WHERE user_id = ?", userId);
    const oauthAfter = read("SELECT token_ciphertext AS v FROM oauth_tokens WHERE user_id = ?", userId);
    const triggerAfter = read("SELECT signing_secret_ciphertext AS v FROM automation_event_triggers WHERE id = 'aet_rewrap'");
    const mcpAfter = JSON.parse(read("SELECT env_sealed AS v FROM mcp_servers WHERE id = 'mcp_rewrap'")) as Record<string, string>;

    // Every sealed secret decrypts under the new master key...
    assert.equal(decryptSecret(siemAfter, rotated.masterKey), "siem-hmac-secret");
    assert.equal(decryptSecret(mfaAfter, rotated.masterKey), "totp-secret");
    assert.equal(decryptSecret(oauthAfter, rotated.masterKey), "oauth-access-token");
    assert.equal(decryptSecret(triggerAfter, rotated.masterKey), "automation-signing-secret");
    assert.equal(decryptSecret(mcpAfter.API_TOKEN as string, rotated.masterKey), "mcp-env-value");
    // ...and none of them decrypt under the old master key.
    assert.throws(() => decryptSecret(siemAfter, masterA));
    assert.throws(() => decryptSecret(mfaAfter, masterA));
    assert.throws(() => decryptSecret(oauthAfter, masterA));
    assert.throws(() => decryptSecret(triggerAfter, masterA));
    assert.throws(() => decryptSecret(mcpAfter.API_TOKEN as string, masterA));

    // The old master key no longer decrypts the re-wrapped key.
    assert.throws(() => loadPrivateKey(repo, configA, workspaceId), /cannot be decrypted/);

    // Both the active pointer and the version history were re-wrapped.
    const version = repo.listWorkspaceKeyVersions(workspaceId)[0];
    assert.ok(version);
    const ciphertextAfter = repo.workspaceKey(workspaceId)?.privateKeyCiphertext as string;
    assert.notEqual(ciphertextAfter, ciphertextBefore);
    assert.equal(version.privateKeyCiphertext, ciphertextAfter);
    assert.equal(verifyWithWorkspaceKeys(repo, workspaceId, payload, signature).valid, true);

    // Rotating to the same key is refused.
    await assert.rejects(
      () => rotateMasterKey({ repo, oldMasterKey: rotated.masterKey, newMasterKey: rotated.masterKey }),
      /must differ/,
    );
  } finally {
    cleanup();
    await kms.close();
  }
});

test("audit exports signed before a rotation still verify offline; new exports use the new key", async () => {
  const server = await startTestServer();
  try {
    const session = await registerUser(server, "kms-export@example.test");
    const workspace = await createWorkspace(server, session, "KMS export workspace");
    const workspaceId = workspace.id;

    // Mint the workspace key (by signing a policy) and ingest one trace.
    const policy = await api<{ policy: { id: string } }>(server.baseUrl, "POST", "/api/v1/policies", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { workspaceId, name: "export-policy", starterKey: "developer-safe" },
    });
    assert.equal(policy.status, 201);
    const signedPolicy = await api(server.baseUrl, "POST", `/api/v1/policies/${policy.body.policy.id}/sign`, {
      cookie: session.cookie,
      csrf: session.csrfToken,
    });
    assert.equal(signedPolicy.status, 200);
    const keys = generateEd25519Keypair();
    const unsigned = {
      seq: 1,
      ts: "2026-12-27T12:00:00.000Z",
      kind: "policy_decision",
      subject: "deploy",
      verdict: "ALLOW",
      reason: "allowed",
      detail: { rule: "rule-1" },
      prevHash: "GENESIS",
    };
    const entry = { ...unsigned, hash: (await import("../src/lib/crypto.ts")).sha256Hex(canonicalizeJcs(unsigned)) };
    const { signManifest } = await import("../src/lib/crypto.ts");
    const trace = signManifest(
      {
        schemaVersion: "dirgha.lokahi-trace.v1",
        traceId: "trace-export-1",
        createdAt: "2026-12-27T12:00:00.000Z",
        workspace: workspaceId,
        entryCount: 1,
        chainHead: entry.hash,
        entries: [entry],
      },
      keys.privateKeyPem,
    ).signedManifest;
    const ingested = await api(server.baseUrl, "POST", "/api/v1/traces/ingest", {
      cookie: session.cookie,
      csrf: session.csrfToken,
      body: { workspaceId, source: "cli", trace, publicKeyPem: keys.publicKeyPem },
    });
    assert.equal(ingested.status, 201, JSON.stringify(ingested.body));

    const exportV1 = await api<Record<string, unknown>>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${workspaceId}`,
      { cookie: session.cookie },
    );
    assert.equal(exportV1.status, 200);
    assert.equal(exportV1.body.signatureStatus, "signed");
    const fingerprintV1 = exportV1.body.signerKeyFingerprint as string;
    assert.equal(verifyAuditExportBundle(exportV1.body).valid, true);

    const rotated = await api<{ active: { keyFingerprint: string } }>(
      server.baseUrl,
      "POST",
      `/api/v1/workspaces/${workspaceId}/keys/rotate`,
      { cookie: session.cookie, csrf: session.csrfToken },
    );
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.active.keyFingerprint, fingerprintV1);

    // The old bundle still verifies offline with the public key it carries.
    assert.equal(verifyAuditExportBundle(exportV1.body).valid, true);
    assert.equal(verifyAuditExportBundle(exportV1.body).signatureValid, true);

    const exportV2 = await api<Record<string, unknown>>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/export?workspaceId=${workspaceId}`,
      { cookie: session.cookie },
    );
    assert.equal(exportV2.status, 200);
    assert.equal(exportV2.body.signatureStatus, "signed");
    assert.equal(exportV2.body.signerKeyFingerprint, rotated.body.active.keyFingerprint);
    assert.equal(verifyAuditExportBundle(exportV2.body).valid, true);
  } finally {
    await server.close();
  }
});

test("key version listing backfills a pre-versioning workspace key", () => {
  const { repo, cleanup } = tempRepo();
  try {
    const workspaceId = seedWorkspace(repo, "backfill");
    const config = baseConfig();
    const key = getOrCreateKey(repo, config, workspaceId, new Date("2026-12-27T00:00:00.000Z"));
    // Simulate a key row written before versioning existed.
    repo.db.prepare("DELETE FROM workspace_key_versions WHERE workspace_id = ?").run(workspaceId);
    const versions = listWorkspaceKeyVersions(repo, workspaceId);
    assert.equal(versions.length, 1);
    assert.equal(versions[0]?.keyFingerprint, key.keyFingerprint);
    assert.equal(versions[0]?.status, "active");
    assert.equal(versions[0]?.custody, "local");
    // A backfilled row records the configured custody, not a hardcoded "local".
    repo.db.prepare("DELETE FROM workspace_key_versions WHERE workspace_id = ?").run(workspaceId);
    const kmsBacked = listWorkspaceKeyVersions(repo, workspaceId, {
      ...config,
      kms: { ...kmsConfig("https://kms.example.test"), wrappedMasterKey: "d3JhcHBlZA==" },
    });
    assert.equal(kmsBacked[0]?.custody, "kms-envelope");
    // Rotating from a backfilled key still retires it cleanly.
    const rotated = rotateWorkspaceKey(repo, config, workspaceId, new Date("2026-12-27T01:00:00.000Z"));
    assert.equal(rotated.rotated, true);
    assert.equal(rotated.retired?.keyFingerprint, key.keyFingerprint);
    assert.equal(rotated.active.version, 2);
    const revoked = revokeWorkspaceKey(repo, workspaceId, key.keyFingerprint, new Date("2026-12-27T02:00:00.000Z"));
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.version?.status, "revoked");
  } finally {
    cleanup();
  }
});

test("the key-custody runbook documents the rotation drill and every sealed secret table", () => {
  const runbook = readFileSync(new URL("../../../docs/security/KEY-CUSTODY.md", import.meta.url), "utf8");
  assert.match(runbook, /Master-key rotation drill \(offline, implemented\)/);
  for (const table of [
    "workspace_keys",
    "workspace_key_versions",
    "siem_configs.secret_ciphertext",
    "user_mfa.secret_encrypted",
    "oauth_tokens.token_ciphertext",
    "automation_event_triggers.signing_secret_ciphertext",
    "mcp_servers.env_sealed",
  ]) {
    assert.ok(runbook.includes(table), `runbook should name ${table}`);
  }
  assert.ok(runbook.includes("DIRGHA_KMS_ALLOW_PLAINTEXT"));
});


test("the key-version and passkey-login migration upgrades an existing database", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { MIGRATIONS } = await import("../src/db/schema.ts");
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-kms-upgrade-"));
  const dbPath = join(dir, "legacy.sqlite");
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec("PRAGMA journal_mode = WAL");
    legacy.exec("PRAGMA synchronous = OFF");
    legacy.exec("PRAGMA foreign_keys = ON");
    legacy.exec("BEGIN");
    for (const migration of MIGRATIONS.slice(0, MIGRATIONS.length - 1)) legacy.exec(migration);
    legacy.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
    legacy.exec("COMMIT");
    legacy.exec(`
      INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u_legacy', 'legacy@example.com', 'Legacy', 'x', '2026-01-01T00:00:00.000Z');
      INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES ('ws_legacy', 'Legacy', 'legacy', 'u_legacy', '2026-01-01T00:00:00.000Z');
      INSERT INTO workspace_keys (workspace_id, public_key_pem, private_key_ciphertext, key_fingerprint, algorithm, created_at)
        VALUES ('ws_legacy', 'pem', 'cipher', 'fp-legacy', 'ed25519', '2026-01-01T00:00:00.000Z');
      INSERT INTO webauthn_challenges (token_hash, user_id, purpose, expires_at, created_at)
        VALUES ('hash-old', 'u_legacy', 'register', '2026-01-01T00:05:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacy.close();

    const repo = new Repository(dbPath);
    try {
      assert.equal(
        Number((repo.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version),
        MIGRATIONS.length,
        "the migration is a separate appended entry",
      );
      const version = repo.db
        .prepare("SELECT version, status, key_fingerprint FROM workspace_key_versions WHERE workspace_id = 'ws_legacy'")
        .get() as { version: number; status: string; key_fingerprint: string };
      assert.equal(version.version, 1);
      assert.equal(version.status, "active");
      assert.equal(version.key_fingerprint, "fp-legacy");

      repo.db
        .prepare("INSERT INTO webauthn_challenges (token_hash, user_id, purpose, expires_at, created_at) VALUES ('hash-login', NULL, 'login', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z')")
        .run();
      const kept = repo.db
        .prepare("SELECT COUNT(*) AS total FROM webauthn_challenges WHERE token_hash = 'hash-old'")
        .get() as { total: number };
      assert.equal(kept.total, 1, "existing challenges are preserved by the table rebuild");
    } finally {
      repo.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
