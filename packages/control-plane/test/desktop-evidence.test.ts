/**
 * Desktop checkpoint and browser-proof evidence sync.
 *
 * One server boot; five subtests share it: ingest both kinds, list /
 * filter / read, viewer can read but not ingest, anonymous and invalid
 * shapes are rejected, and a member of another workspace is denied.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { newId, randomToken, sha256Hex } from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

interface Account {
  userId: string;
  cookie: string;
  csrf: string;
}

interface EvidenceItem {
  id: string;
  workspaceId: string;
  threadId: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface ListBody {
  items: EvidenceItem[];
}

interface ItemBody {
  item: EvidenceItem;
}

function makeAccount(server: TestServer): Account {
  const now = new Date().toISOString();
  const user = server.repo.createUser({
    id: newId("usr"),
    email: `${randomToken(8).toLowerCase()}@example.test`,
    name: "Desktop Evidence Tester",
    passwordHash: "not-used-in-this-slice",
    createdAt: now,
  });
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
    cookie: `dirgha_session=${sessionToken}; dirgha_csrf=${csrf}`,
    csrf,
  };
}

function makeWorkspace(server: TestServer, account: Account, label: string): string {
  const workspace = server.repo.createWorkspace({
    id: newId("wsp"),
    name: `Desktop evidence ${label}`,
    slug: `desktop-evidence-${label}-${randomToken(6).toLowerCase()}`,
    createdBy: account.userId,
    createdAt: new Date().toISOString(),
  });
  return workspace.id;
}

test("desktop evidence — ingest, list, read and authorisation", async (t) => {
  const server = await startTestServer();
  try {
    const owner = makeAccount(server);
    const workspaceId = makeWorkspace(server, owner, "main");
    const approver = makeAccount(server);
    server.repo.addMember({
      workspaceId,
      userId: approver.userId,
      role: "approver",
      createdAt: new Date().toISOString(),
    });
    const viewer = makeAccount(server);
    server.repo.addMember({
      workspaceId,
      userId: viewer.userId,
      role: "viewer",
      createdAt: new Date().toISOString(),
    });
    const outsider = makeAccount(server);
    const otherWorkspaceId = makeWorkspace(server, outsider, "other");

    const threadId = `thr_${randomToken(6).toLowerCase()}`;
    const otherThreadId = `thr_${randomToken(6).toLowerCase()}`;
    const checkpointPayload = { sessionId: "sess-1", step: 3, summary: "checkpoint" };
    const proofPayload = { url: "https://example.test/proof", hash: "abc123" };
    let checkpointId = "";
    let proofId = "";

    await t.test("approver ingests both kinds", async () => {
      const checkpoint = await api<ItemBody>(server.baseUrl, "POST", "/api/v1/desktop/evidence/ingest", {
        body: { workspaceId, threadId, kind: "checkpoint", payload: checkpointPayload },
        cookie: approver.cookie,
        csrf: approver.csrf,
      });
      assert.equal(checkpoint.status, 201, JSON.stringify(checkpoint.body));
      assert.equal(checkpoint.body.item.workspaceId, workspaceId);
      assert.equal(checkpoint.body.item.threadId, threadId);
      assert.equal(checkpoint.body.item.kind, "checkpoint");
      assert.deepEqual(checkpoint.body.item.payload, checkpointPayload);
      assert.equal(typeof checkpoint.body.item.createdAt, "string");
      assert.deepEqual(Object.keys(checkpoint.body.item).sort(), [
        "createdAt",
        "id",
        "kind",
        "payload",
        "threadId",
        "workspaceId",
      ]);
      checkpointId = checkpoint.body.item.id;
      assert.ok(checkpointId.length > 0);

      const proof = await api<ItemBody>(server.baseUrl, "POST", "/api/v1/desktop/evidence/ingest", {
        body: { workspaceId, threadId, kind: "browser-proof", payload: proofPayload },
        cookie: approver.cookie,
        csrf: approver.csrf,
      });
      assert.equal(proof.status, 201, JSON.stringify(proof.body));
      assert.equal(proof.body.item.kind, "browser-proof");
      assert.deepEqual(proof.body.item.payload, proofPayload);
      proofId = proof.body.item.id;
      assert.ok(proofId.length > 0);
      assert.notEqual(checkpointId, proofId);
    });

    await t.test("viewer can list, filter and read", async () => {
      const all = await api<ListBody>(
        server.baseUrl,
        "GET",
        `/api/v1/desktop/evidence?workspaceId=${workspaceId}`,
        { cookie: viewer.cookie },
      );
      assert.equal(all.status, 200, JSON.stringify(all.body));
      assert.equal(all.body.items.length, 2);
      assert.deepEqual(
        all.body.items.map((item) => item.id).sort(),
        [checkpointId, proofId].sort(),
      );

      const checkpoints = await api<ListBody>(
        server.baseUrl,
        "GET",
        `/api/v1/desktop/evidence?workspaceId=${workspaceId}&kind=checkpoint`,
        { cookie: viewer.cookie },
      );
      assert.equal(checkpoints.status, 200);
      assert.equal(checkpoints.body.items.length, 1);
      assert.equal(checkpoints.body.items[0]?.id, checkpointId);

      const filtered = await api<ListBody>(
        server.baseUrl,
        "GET",
        `/api/v1/desktop/evidence?workspaceId=${workspaceId}&threadId=${otherThreadId}`,
        { cookie: viewer.cookie },
      );
      assert.equal(filtered.status, 200);
      assert.equal(filtered.body.items.length, 0);

      const limited = await api<ListBody>(
        server.baseUrl,
        "GET",
        `/api/v1/desktop/evidence?workspaceId=${workspaceId}&limit=1`,
        { cookie: viewer.cookie },
      );
      assert.equal(limited.status, 200);
      assert.equal(limited.body.items.length, 1);

      const one = await api<ItemBody>(server.baseUrl, "GET", `/api/v1/desktop/evidence/${checkpointId}`, {
        cookie: viewer.cookie,
      });
      assert.equal(one.status, 200, JSON.stringify(one.body));
      assert.equal(one.body.item.id, checkpointId);
      assert.deepEqual(one.body.item.payload, checkpointPayload);

      const missing = await api(
        server.baseUrl,
        "GET",
        "/api/v1/desktop/evidence/dev_notfound000",
        { cookie: viewer.cookie },
      );
      assert.equal(missing.status, 404);
    });

    await t.test("viewer cannot ingest", async () => {
      const denied = await api(server.baseUrl, "POST", "/api/v1/desktop/evidence/ingest", {
        body: { workspaceId, threadId, kind: "checkpoint", payload: { summary: "nope" } },
        cookie: viewer.cookie,
        csrf: viewer.csrf,
      });
      assert.equal(denied.status, 403, JSON.stringify(denied.body));
    });

    await t.test("anonymous is rejected and invalid kind is 400", async () => {
      const anonList = await api(server.baseUrl, "GET", `/api/v1/desktop/evidence?workspaceId=${workspaceId}`);
      assert.equal(anonList.status, 401);
      const anonOne = await api(server.baseUrl, "GET", `/api/v1/desktop/evidence/${checkpointId}`);
      assert.equal(anonOne.status, 401);
      const anonPost = await api(server.baseUrl, "POST", "/api/v1/desktop/evidence/ingest", {
        body: { workspaceId, threadId, kind: "checkpoint", payload: { a: 1 } },
      });
      assert.equal(anonPost.status, 401);

      const badKind = await api(server.baseUrl, "POST", "/api/v1/desktop/evidence/ingest", {
        body: { workspaceId, threadId, kind: "unknown", payload: { a: 1 } },
        cookie: approver.cookie,
        csrf: approver.csrf,
      });
      assert.equal(badKind.status, 400, JSON.stringify(badKind.body));

      const badKindList = await api<ListBody>(
        server.baseUrl,
        "GET",
        `/api/v1/desktop/evidence?workspaceId=${workspaceId}&kind=unknown`,
        { cookie: viewer.cookie },
      );
      assert.equal(badKindList.status, 400);
    });

    await t.test("cross-workspace access is denied", async () => {
      const listAsOutsider = await api<ListBody>(
        server.baseUrl,
        "GET",
        `/api/v1/desktop/evidence?workspaceId=${workspaceId}`,
        { cookie: outsider.cookie },
      );
      assert.equal(listAsOutsider.status, 403);

      const readAsOutsider = await api(
        server.baseUrl,
        "GET",
        `/api/v1/desktop/evidence/${checkpointId}`,
        { cookie: outsider.cookie },
      );
      assert.equal(readAsOutsider.status, 403);

      const ingestAsOutsider = await api(server.baseUrl, "POST", "/api/v1/desktop/evidence/ingest", {
        body: { workspaceId, threadId, kind: "checkpoint", payload: { a: 1 } },
        cookie: outsider.cookie,
        csrf: outsider.csrf,
      });
      assert.equal(ingestAsOutsider.status, 403);

      const ownList = await api<ListBody>(
        server.baseUrl,
        "GET",
        `/api/v1/desktop/evidence?workspaceId=${otherWorkspaceId}`,
        { cookie: outsider.cookie },
      );
      assert.equal(ownList.status, 200);
      assert.equal(ownList.body.items.length, 0);
      assert.ok(!ownList.body.items.some((item) => item.id === checkpointId || item.id === proofId));
    });
  } finally {
    await server.close();
  }
});
