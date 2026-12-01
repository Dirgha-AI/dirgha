/**
 * Bidirectional device task queue: queue (Lokahi-gated) → outbound poll →
 * scoped execution → Ed25519-signed verdict, all through the real HTTP app and
 * a throwaway SQLite database.
 *
 * Run with:
 *   node --experimental-sqlite --experimental-strip-types --test \
 *     packages/control-plane/test/devices-tasks.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  canonicalizeJcs,
  fingerprintOfPublicKey,
  generateEd25519Keypair,
  sha256Hex,
  signCanonical,
  verifyCanonical,
} from "../src/lib/crypto.ts";
import { createWorkspace, mintTokenOrFail, registerUser, type AuthSession } from "./auth-helpers.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

let server: TestServer;

before(async () => {
  server = await startTestServer();
});

after(async () => {
  await server.close();
});

interface TaskDto {
  id: string;
  workspaceId: string;
  deviceId: string;
  action: string;
  args: Record<string, unknown>;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  verdict: string | null;
  output: string | null;
  reason: string | null;
  signedTrace: Record<string, unknown> | null;
  signerPublicKeyPem: string | null;
}

interface Fixture {
  owner: AuthSession;
  token: string;
  workspaceId: string;
  deviceId: string;
}

async function fixture(label: string): Promise<Fixture> {
  const email = `${label}@example.com`;
  const owner = await registerUser(server, email);
  const workspace = await createWorkspace(server, owner, `Device Tasks ${label}`);
  const { token } = await mintTokenOrFail(server, owner, workspace.id, `${label}-cli`, "approver");
  const deviceId = `dev-${label}`;
  const registered = await api(server.baseUrl, "POST", "/api/v1/devices/register", {
    token,
    body: {
      workspaceId: workspace.id,
      deviceId,
      hostname: `${label}-host`,
      platform: "linux",
      repo: "dirgha",
      branch: "main",
      models: [],
    },
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  return { owner, token, workspaceId: workspace.id, deviceId };
}

function queuePath(fx: Fixture): string {
  return `/api/v1/workspaces/${fx.workspaceId}/devices/${fx.deviceId}/tasks`;
}

function nextPath(fx: Fixture): string {
  return `/api/v1/devices/${fx.deviceId}/tasks/next`;
}

function resultPath(fx: Fixture, taskId: string): string {
  return `/api/v1/devices/${fx.deviceId}/tasks/${taskId}/result`;
}

/** Mirror the bridge's RFC-8785 + Ed25519 signed trace entry. */
function signedTrace(
  keys: { privateKeyPem: string; publicKeyPem: string },
  fields: {
    action: string;
    target: string | null;
    verdict: "ALLOW" | "REFUSE";
    reason: string;
    outputSha256: string | null;
  },
) {
  const body = {
    seq: 1,
    ts: "2026-11-30T00:00:00.000Z",
    action: fields.action,
    target: fields.target,
    verdict: fields.verdict,
    reason: fields.reason,
    output_sha256: fields.outputSha256,
    prev_hash: "GENESIS",
    signature_algorithm: "RFC8785-Ed25519",
  };
  const entry = {
    ...body,
    sha256: sha256Hex(canonicalizeJcs(body)),
    signer_key_fingerprint: fingerprintOfPublicKey(keys.publicKeyPem),
    signature: signCanonical(body, keys.privateKeyPem),
  };
  return { body, entry };
}

test("queue → poll → signed result lifecycle; Lokahi refuses secret reads before queueing", async () => {
  const fx = await fixture("lifecycle");
  const keys = generateEd25519Keypair();

  const secret = await api(server.baseUrl, "POST", queuePath(fx), {
    token: fx.token,
    body: { action: "read_file", args: { path: ".env.local." } },
  });
  assert.equal(secret.status, 403);
  assert.match(JSON.stringify(secret.body), /secret/i);

  const traversal = await api(server.baseUrl, "POST", queuePath(fx), {
    token: fx.token,
    body: { action: "read_file", args: { path: "../outside.txt" } },
  });
  assert.equal(traversal.status, 403);
  assert.match(JSON.stringify(traversal.body), /path escapes/i);

  const queued = await api<{ task: TaskDto }>(server.baseUrl, "POST", queuePath(fx), {
    token: fx.token,
    body: { action: "git_status", args: {} },
  });
  assert.equal(queued.status, 201, JSON.stringify(queued.body));
  assert.equal(queued.body.task.status, "pending");
  assert.equal(queued.body.task.action, "git_status");
  assert.deepEqual(queued.body.task.args, {});

  const anonymous = await api(server.baseUrl, "GET", nextPath(fx));
  assert.equal(anonymous.status, 401);

  const polled = await api<{ task: TaskDto | null }>(server.baseUrl, "GET", nextPath(fx), { token: fx.token });
  assert.equal(polled.status, 200);
  assert.equal(polled.body.task?.id, queued.body.task.id);
  assert.equal(polled.body.task?.status, "running");
  assert.ok(polled.body.task?.startedAt);

  const empty = await api<{ task: TaskDto | null }>(server.baseUrl, "GET", nextPath(fx), { token: fx.token });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.task, null);

  const output = "On branch main\nnothing to commit, working tree clean\n";
  const trace = signedTrace(keys, {
    action: "check",
    target: "git status",
    verdict: "ALLOW",
    reason: "check-executed",
    outputSha256: sha256Hex(output),
  });
  assert.equal(verifyCanonical(trace.body, trace.entry.signature, keys.publicKeyPem), true);

  const result = await api<{ task: TaskDto }>(server.baseUrl, "POST", resultPath(fx, queued.body.task.id), {
    token: fx.token,
    body: {
      status: "completed",
      output,
      reason: "check-executed",
      publicKeyPem: keys.publicKeyPem,
      signedTrace: trace.entry,
    },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.task.status, "completed");
  assert.equal(result.body.task.verdict, "ALLOW");
  assert.equal(result.body.task.output, output);
  assert.equal(result.body.task.signedTrace?.signature, trace.entry.signature);
  assert.equal(result.body.task.signerPublicKeyPem?.trim(), keys.publicKeyPem.trim());

  const replay = await api(server.baseUrl, "POST", resultPath(fx, queued.body.task.id), {
    token: fx.token,
    body: {
      status: "completed",
      output,
      publicKeyPem: keys.publicKeyPem,
      signedTrace: trace.entry,
    },
  });
  assert.equal(replay.status, 409);

  const listed = await api<{ tasks: TaskDto[] }>(
    server.baseUrl,
    "GET",
    `/api/v1/workspaces/${fx.workspaceId}/devices/${fx.deviceId}/tasks`,
    { token: fx.token },
  );
  assert.equal(listed.status, 200);
  // The two Lokahi-refused reads were never persisted.
  assert.equal(listed.body.tasks.length, 1);
  assert.equal(listed.body.tasks[0]?.verdict, "ALLOW");
  assert.equal(listed.body.tasks[0]?.signedTrace?.verdict, "ALLOW");
});

test("a REFUSE verdict from the local bridge is persisted as refused with its signed trace", async () => {
  const fx = await fixture("refusal");
  const keys = generateEd25519Keypair();

  // Lokahi allows a plain workspace file; the bridge guard may still refuse it.
  const queued = await api<{ task: TaskDto }>(server.baseUrl, "POST", queuePath(fx), {
    token: fx.token,
    body: { action: "read_file", args: { path: "README.md" } },
  });
  assert.equal(queued.status, 201);
  assert.deepEqual(queued.body.task.args, { path: "README.md" });

  const polled = await api<{ task: TaskDto | null }>(server.baseUrl, "GET", nextPath(fx), { token: fx.token });
  assert.equal(polled.body.task?.id, queued.body.task.id);

  const trace = signedTrace(keys, {
    action: "read_file",
    target: "README.md",
    verdict: "REFUSE",
    reason: "secret-isolation:.env",
    outputSha256: null,
  });
  const result = await api<{ task: TaskDto }>(server.baseUrl, "POST", resultPath(fx, queued.body.task.id), {
    token: fx.token,
    body: {
      status: "refused",
      output: null,
      reason: "secret-isolation:.env",
      publicKeyPem: keys.publicKeyPem,
      signedTrace: trace.entry,
    },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.task.status, "refused");
  assert.equal(result.body.task.verdict, "REFUSE");
  assert.equal(result.body.task.output, null);
  assert.equal(result.body.task.signedTrace?.verdict, "REFUSE");
  assert.equal(verifyCanonical(trace.body, trace.entry.signature, keys.publicKeyPem), true);
});

test("tampered or mismatched signed traces fail closed and leave the task running", async () => {
  const fx = await fixture("tamper");
  const keys = generateEd25519Keypair();
  const queued = await api<{ task: TaskDto }>(server.baseUrl, "POST", queuePath(fx), {
    token: fx.token,
    body: { action: "git_diff", args: {} },
  });
  assert.equal(queued.status, 201);
  const polled = await api<{ task: TaskDto | null }>(server.baseUrl, "GET", nextPath(fx), { token: fx.token });
  assert.equal(polled.body.task?.id, queued.body.task.id);

  const good = signedTrace(keys, {
    action: "check", target: "git diff", verdict: "ALLOW", reason: "check-executed", outputSha256: null,
  });
  const tampered = await api(server.baseUrl, "POST", resultPath(fx, queued.body.task.id), {
    token: fx.token,
    body: {
      status: "completed",
      publicKeyPem: keys.publicKeyPem,
      signedTrace: { ...good.entry, reason: "tampered-after-signing" },
    },
  });
  assert.equal(tampered.status, 400);
  assert.match(JSON.stringify(tampered.body), /sha256_mismatch/);
  assert.equal(server.repo.deviceTaskById(queued.body.task.id)?.status, "running");

  const wrongAction = signedTrace(keys, {
    action: "read_file", target: "README.md", verdict: "ALLOW", reason: "check-executed", outputSha256: null,
  });
  const mismatched = await api(server.baseUrl, "POST", resultPath(fx, queued.body.task.id), {
    token: fx.token,
    body: {
      status: "completed",
      publicKeyPem: keys.publicKeyPem,
      signedTrace: wrongAction.entry,
    },
  });
  assert.equal(mismatched.status, 400);
  assert.match(JSON.stringify(mismatched.body), /action does not match/);

  const wrongVerdict = await api(server.baseUrl, "POST", resultPath(fx, queued.body.task.id), {
    token: fx.token,
    body: {
      status: "refused",
      publicKeyPem: keys.publicKeyPem,
      signedTrace: good.entry,
    },
  });
  assert.equal(wrongVerdict.status, 400);
  assert.match(JSON.stringify(wrongVerdict.body), /verdict does not match/);
  assert.equal(server.repo.deviceTaskById(queued.body.task.id)?.status, "running");
});

test("device registration cannot overwrite a device owned by another workspace", async () => {
  const fx = await fixture("device-owner");
  const outsider = await registerUser(server, "device-registration-outsider@example.com");
  const otherWorkspace = await createWorkspace(server, outsider, "Other Device Registration Workspace");
  const { token: otherToken } = await mintTokenOrFail(server, outsider, otherWorkspace.id, "other-cli", "approver");
  const before = server.repo.deviceById(fx.deviceId);

  const crossed = await api(server.baseUrl, "POST", "/api/v1/devices/register", {
    token: otherToken,
    body: {
      workspaceId: otherWorkspace.id,
      deviceId: fx.deviceId,
      hostname: "attacker-host",
      platform: "windows",
      repo: "attacker-repo",
      branch: "attacker-branch",
      models: [],
    },
  });

  assert.equal(crossed.status, 404);
  assert.equal(server.repo.deviceById(fx.deviceId)?.hostname, before?.hostname);
  assert.equal(server.repo.deviceById(fx.deviceId)?.workspaceId, fx.workspaceId);
});

test("task endpoints fail closed across workspaces, devices and roles", async () => {
  const fx = await fixture("scope");
  const outsider = await registerUser(server, "device-tasks-outsider@example.com");
  const otherWorkspace = await createWorkspace(server, outsider, "Other Device Tasks Workspace");
  const { token: otherToken } = await mintTokenOrFail(server, outsider, otherWorkspace.id, "other-cli", "approver");

  const crossPoll = await api(server.baseUrl, "GET", nextPath(fx), { token: otherToken });
  assert.equal(crossPoll.status, 403);

  const crossQueue = await api(server.baseUrl, "POST", `/api/v1/workspaces/${otherWorkspace.id}/devices/${fx.deviceId}/tasks`, {
    token: otherToken,
    body: { action: "git_status", args: {} },
  });
  assert.equal(crossQueue.status, 404);

  const badAction = await api(server.baseUrl, "POST", queuePath(fx), {
    token: fx.token,
    body: { action: "rm_rf", args: {} },
  });
  assert.equal(badAction.status, 400);

  const queued = await api<{ task: TaskDto }>(server.baseUrl, "POST", queuePath(fx), {
    token: fx.token,
    body: { action: "npm_test", args: {} },
  });
  assert.equal(queued.status, 201);
  const polled = await api<{ task: TaskDto | null }>(server.baseUrl, "GET", nextPath(fx), { token: fx.token });
  assert.equal(polled.body.task?.id, queued.body.task.id);

  const keys = generateEd25519Keypair();
  const trace = signedTrace(keys, {
    action: "check", target: "npm test", verdict: "ALLOW", reason: "check-executed", outputSha256: null,
  });
  const crossResult = await api(server.baseUrl, "POST", resultPath(fx, queued.body.task.id), {
    token: otherToken,
    body: {
      status: "completed",
      publicKeyPem: keys.publicKeyPem,
      signedTrace: trace.entry,
    },
  });
  assert.equal(crossResult.status, 403);
  assert.equal(server.repo.deviceTaskById(queued.body.task.id)?.status, "running");

  const { token: viewerToken } = await mintTokenOrFail(
    server, fx.owner, fx.workspaceId, "viewer-cli", "viewer",
  );
  const viewerList = await api(server.baseUrl, "GET",
    `/api/v1/workspaces/${fx.workspaceId}/devices/${fx.deviceId}/tasks`, { token: viewerToken });
  assert.equal(viewerList.status, 200);
  const viewerQueue = await api(server.baseUrl, "POST", queuePath(fx), {
    token: viewerToken,
    body: { action: "git_status", args: {} },
  });
  assert.equal(viewerQueue.status, 403);
});
