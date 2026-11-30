/**
 * Run records: create, read, list, share (scope, redaction, expiry,
 * revocation), export, and offline re-verification of the exported trace.
 *
 * The trace is rebuilt here exactly as the CLI builds it, so the verifier is
 * exercised against the real wire format.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { verifyTraceBundle } from "../src/traces/verify.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { registerUser, type AuthSession } from "./auth-helpers.ts";
import {
  buildSignedTrace,
  createRun,
  generateEd25519Keypair,
  addTeammate,
  seedTeam,
  tamperTrace,
  uniqueEmail,
  type Ed25519Keypair,
  type Team,
} from "./team-helpers.ts";

interface RunShape {
  id: string;
  title: string;
  outcome: "pass" | "fail";
  counts: { total: number; pass: number; fail: number; skip: number; blocked: number };
  verdicts: Array<{ id: string; status: string; detail: string | null }>;
  artifacts: Array<{ name: string; path: string | null }>;
  transcript: string | null;
  trace?: {
    document: Record<string, unknown> | null;
    publicKeyPem: string | null;
    verification: { valid: boolean; chainValid: boolean; signatureValid: boolean; checkedCount: number; failedIndex?: number; reason?: string };
  } | null;
  comments?: unknown[];
}

const VERDICTS = [
  { id: "typecheck", status: "pass", detail: "tsc --noEmit exited 0" },
  { id: "unit", status: "pass", detail: "128 tests" },
  { id: "trace-verify", status: "fail", detail: "chain broken at index 2" },
];

function runBody(team: Team, keys?: Ed25519Keypair, overrides: Record<string, unknown> = {}) {
  const body: Record<string, unknown> = {
    workspaceId: team.workspaceId,
    title: "Ship the token drawer",
    verdicts: VERDICTS,
    transcript: "author: fix the drawer\nagent: done, 2 files",
    artifacts: [{ name: "trace.json", path: "/tmp/e2e/trace.json" }],
  };
  if (keys) {
    const document = buildSignedTrace(keys);
    body.trace = document;
    body.publicKeyPem = keys.publicKeyPem;
  }
  return { ...body, ...overrides };
}

async function mintShare(
  server: TestServer,
  session: AuthSession,
  runId: string,
  body: Record<string, unknown> = {},
): Promise<{ token: string; share: Record<string, unknown>; url: string }> {
  const result = await api<{ token: string; share: Record<string, unknown>; url: string }>(
    server.baseUrl,
    "POST",
    `/api/v1/runs/${runId}/share`,
    { body, cookie: session.cookie, csrf: session.csrfToken },
  );
  assert.equal(result.status, 201, JSON.stringify(result.body));
  return result.body;
}

test("run record", async (t) => {
  const server = await startTestServer();
  const team = await seedTeam(server);
  const keys = generateEd25519Keypair();

  t.after(async () => {
    await server.close();
  });

  await t.test("stores a run with a verifiable trace and derives its counts", async () => {
    const created = await createRun(server, team, runBody(team, keys));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const run = created.body.run as unknown as RunShape;
    assert.equal(run.counts.total, 3);
    assert.equal(run.counts.pass, 2);
    assert.equal(run.counts.fail, 1);
    assert.equal(run.outcome, "fail");
    assert.equal(run.trace?.verification.valid, true);
    assert.equal(run.trace?.verification.checkedCount, 3);
    assert.ok(run.trace?.document, "the signed bundle is returned with the record");

    const read = await api<{ run: RunShape }>(server.baseUrl, "GET", `/api/v1/runs/${run.id}`, {
      cookie: team.owner.cookie,
    });
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.run.counts, run.counts);
  });

  await t.test("stores a tampered trace with its true verdict instead of rejecting it", async () => {
    const document = tamperTrace(buildSignedTrace(keys));
    const created = await createRun(server, team, {
      ...runBody(team),
      trace: document,
      publicKeyPem: keys.publicKeyPem,
    });
    assert.equal(created.status, 201);
    const run = created.body.run as unknown as RunShape;
    assert.equal(run.trace?.verification.valid, false);
    assert.equal(run.trace?.verification.chainValid, false);
    assert.equal(run.trace?.verification.failedIndex, 1);
    assert.match(String(run.trace?.verification.reason), /chain_broken_at_index_1/);
  });

  await t.test("rejects a trace when neither a key nor a workspace key exists", async () => {
    const bare = await seedTeam(server, "No key workspace");
    const created = await createRun(server, bare, {
      ...runBody(bare),
      trace: buildSignedTrace(keys),
    });
    assert.equal(created.status, 400);
    assert.equal((created.body as unknown as { error: { code: string } }).error.code, "public_key_required");
  });

  await t.test("refuses creation for a viewer and listing for a non-member", async () => {
    const viewer = await addTeammate(server, team, "viewer", "viewer");
    const denied = await api(server.baseUrl, "POST", "/api/v1/runs", {
      body: runBody(team),
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(denied.status, 403);

    const outsider = await registerUser(server, uniqueEmail("outsider"));
    const listed = await api(server.baseUrl, "GET", `/api/v1/runs?workspaceId=${team.workspaceId}`, {
      cookie: outsider.cookie,
    });
    assert.equal(listed.status, 403);
  });

  await t.test("lists runs with counts and no bundle bodies", async () => {
    const listed = await api<{
      runs: Array<RunShape & { commentCount: number; shareCount: number; artifactCount: number }>;
      counts: { total: number; passing: number; failing: number; shared: number };
    }>(server.baseUrl, "GET", `/api/v1/runs?workspaceId=${team.workspaceId}`, { cookie: team.owner.cookie });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.counts.total, 2);
    assert.equal(listed.body.counts.passing, 0);
    assert.equal(listed.body.counts.failing, 2);
    for (const run of listed.body.runs) {
      assert.equal(run.trace?.document, null, "a list entry never carries the bundle body");
      assert.equal(run.trace?.verification.valid !== undefined, true);
    }
  });

  await t.test("mints a share that reads without a cookie and redacts on request", async () => {
    const created = await createRun(server, team, runBody(team, keys));
    const runId = (created.body.run as unknown as RunShape).id;
    const viewer = await addTeammate(server, team, "viewer", "sharer");

    const refused = await api(server.baseUrl, "POST", `/api/v1/runs/${runId}/share`, {
      body: {},
      cookie: viewer.cookie,
      csrf: viewer.csrfToken,
    });
    assert.equal(refused.status, 403, "a viewer may not mint a share token");

    const minted = await mintShare(server, team.owner, runId, { redact: true, expiresInSeconds: 3600 });
    assert.equal(minted.share.scope, "run:read");
    assert.equal(minted.share.redact, true);
    assert.match(minted.token, /^drs_[0-9A-Za-z]{32}$/);
    assert.match(minted.url, /\/api\/v1\/share\/drs_/);

    // No cookie, no bearer token: the token is the only credential.
    const shared = await api<{ shared: Record<string, unknown>; record: RunShape & { workspaceId?: string } }>(
      server.baseUrl,
      "GET",
      `/api/v1/share/${minted.token}`,
    );
    assert.equal(shared.status, 200);
    assert.equal(shared.body.shared.redact, true);
    assert.equal(shared.body.record.transcript, null, "redaction strips the transcript");
    assert.equal(shared.body.record.artifacts[0]?.path, null, "redaction strips artifact paths");
    assert.equal(shared.body.record.counts.fail, 1, "verdicts survive redaction");
    assert.equal(shared.body.record.trace?.verification.valid, true, "the trace and its verdict survive");
    assert.equal(shared.body.record.workspaceId, undefined, "no workspace metadata leaks");

    const full = await mintShare(server, team.owner, runId, { redact: false });
    const fullShared = await api<{ record: RunShape }>(server.baseUrl, "GET", `/api/v1/share/${full.token}`);
    assert.equal(fullShared.body.record.transcript, "author: fix the drawer\nagent: done, 2 files");
    assert.equal(fullShared.body.record.artifacts[0]?.path, "/tmp/e2e/trace.json");
  });

  await t.test("answers one indistinguishable 404 for unknown, expired and revoked tokens", async () => {
    const created = await createRun(server, team, runBody(team));
    const runId = (created.body.run as unknown as RunShape).id;
    const { token, share } = await mintShare(server, team.owner, runId);

    const unknown = await api(server.baseUrl, "GET", "/api/v1/share/drs_doesNotExistAtAll000000000000000");
    assert.equal(unknown.status, 404);
    assert.equal((unknown.body as unknown as { error: { code: string } }).error.code, "share_unavailable");

    server.repo.db
      .prepare("UPDATE run_shares SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), share.id as string);
    const expired = await api(server.baseUrl, "GET", `/api/v1/share/${token}`);
    assert.equal(expired.status, 404);
    assert.equal((expired.body as unknown as { error: { code: string } }).error.code, "share_unavailable");

    const fresh = await mintShare(server, team.owner, runId);
    const revoked = await api(server.baseUrl, "DELETE", `/api/v1/runs/${runId}/share/${fresh.share.id as string}`, {
      cookie: team.owner.cookie,
      csrf: team.owner.csrfToken,
    });
    assert.equal(revoked.status, 204);
    const afterRevoke = await api(server.baseUrl, "GET", `/api/v1/share/${fresh.token}`);
    assert.equal(afterRevoke.status, 404);
    assert.equal((afterRevoke.body as unknown as { error: { code: string } }).error.code, "share_unavailable");

    const listed = await api<{ shares: Array<{ id: string; revokedAt: string | null }> }>(
      server.baseUrl,
      "GET",
      `/api/v1/runs/${runId}/shares`,
      { cookie: team.owner.cookie },
    );
    assert.equal(listed.status, 200);
    const revokedRow = listed.body.shares.find((entry) => entry.id === fresh.share.id);
    assert.ok(revokedRow?.revokedAt, "the revoke is recorded");
  });

  await t.test("exports self-contained HTML with verdicts in words", async () => {
    const created = await createRun(server, team, runBody(team, keys));
    const runId = (created.body.run as unknown as RunShape).id;
    const exported = await api<string>(server.baseUrl, "GET", `/api/v1/runs/${runId}/export?format=html`, {
      cookie: team.owner.cookie,
    });
    assert.equal(exported.status, 200);
    assert.match(String(exported.headers.get("content-type")), /text\/html/);
    const html = exported.body as unknown as string;
    assert.match(html, /PASS/);
    assert.match(html, /FAIL/);
    assert.match(html, /VERIFIED/);
    assert.match(html, /1 failed/);
    assert.doesNotMatch(html, /<link/);
    assert.doesNotMatch(html, /<script/);
    assert.doesNotMatch(html, /src=/);
    assert.doesNotMatch(html, /https?:\/\//);
  });

  await t.test("exports JSON whose trace re-verifies offline, and fails once tampered", async () => {
    const created = await createRun(server, team, runBody(team, keys));
    const runId = (created.body.run as unknown as RunShape).id;
    const exported = await api<{
      schemaVersion: string;
      run: RunShape;
      trace: { document: Record<string, unknown>; publicKeyPem: string };
      verify: { method: string; body: Record<string, unknown> };
    }>(server.baseUrl, "GET", `/api/v1/runs/${runId}/export?format=json`, { cookie: team.owner.cookie });

    assert.equal(exported.status, 200);
    assert.equal(exported.body.schemaVersion, "dirgha.run-record.v1");
    assert.equal(exported.body.verify.method, "POST /api/v1/traces/verify");

    const replayed = verifyTraceBundle(exported.body.trace.document, exported.body.trace.publicKeyPem);
    assert.equal(replayed.valid, true, "the export is the evidence, not a picture of it");
    assert.equal(replayed.checkedCount, 3);

    const tampered = tamperTrace(exported.body.trace.document);
    const rejected = verifyTraceBundle(tampered, exported.body.trace.publicKeyPem);
    assert.equal(rejected.valid, false);
    assert.equal(rejected.failedIndex, 1);
  });

  await t.test("deleting a run deletes its shares and its comments", async () => {
    const created = await createRun(server, team, runBody(team, keys));
    const runId = (created.body.run as unknown as RunShape).id;
    const { token } = await mintShare(server, team.owner, runId);
    const comment = await api(server.baseUrl, "POST", `/api/v1/runs/${runId}/comments`, {
      body: { targetKind: "run", body: "first pass" },
      cookie: team.owner.cookie,
      csrf: team.owner.csrfToken,
    });
    assert.equal(comment.status, 201);

    const removed = await api(server.baseUrl, "DELETE", `/api/v1/runs/${runId}`, {
      cookie: team.owner.cookie,
      csrf: team.owner.csrfToken,
    });
    assert.equal(removed.status, 204);
    assert.equal(server.repo.listRunComments(runId).length, 0);
    assert.equal(server.repo.listRunShares(runId).length, 0);

    const gone = await api(server.baseUrl, "GET", `/api/v1/share/${token}`);
    assert.equal(gone.status, 404);
    const missing = await api(server.baseUrl, "GET", `/api/v1/runs/${runId}`, { cookie: team.owner.cookie });
    assert.equal(missing.status, 404);
  });
});
