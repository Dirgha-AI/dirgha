/**
 * Control Plane canonical receipt signer and ledger routes.
 *
 * POST /v1/receipts:append signs dirgha.receipt/v1 with the workspace Ed25519
 * key and appends it to a per-root hash chain; GET /v1/receipts:verify
 * re-verifies the stored chain. These tests boot the real HTTP app and drive
 * both routes with a bearer token.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, mintTokenOrFail, registerUser } from "./auth-helpers.ts";
import { revokeWorkspaceKey, rotateWorkspaceKey } from "../src/policies/keys.ts";

const GENESIS = "0".repeat(64);

interface Receipt {
  schema: string; kind: string; key_id: string; algorithm: string; payload: Record<string, unknown>;
  payload_sha256: string; issued_at: string; nonce: string; signature: string;
}
interface AppendBody {
  receipt: Receipt; seq: number; prevHash: string; receiptHash: string; chainHead: string; eventId: string;
  rootDagId: string; keyId: string; publicKeyPem: string; idempotent: boolean;
}
interface VerifyBody {
  ok: boolean; workspaceId: string; rootDagId: string; count: number; head: string | null; keyId: string;
  publicKeyPem: string; errors: Array<{ seq: number; eventId: string; reason: string }>;
  receipts?: Array<{ seq: number; eventId: string; prevHash: string; receiptHash: string; receipt: Receipt }>;
}

function verifySignature(receipt: Receipt, publicKeyPem: string): boolean {
  const { signature, ...unsigned } = receipt;
  return cryptoVerify(
    null,
    Buffer.from(canonicalizeJcs(unsigned), "utf8"),
    createPublicKey(publicKeyPem),
    Buffer.from(signature, "base64"),
  );
}

function verifyUrl(workspaceId: string, rootDagId: string): string {
  return "/v1/receipts:verify?workspaceId=" + encodeURIComponent(workspaceId) + "&root_dag_id=" + encodeURIComponent(rootDagId);
}

async function seed(server: TestServer) {
  const tag = Math.random().toString(16).slice(2);
  const owner = await registerUser(server, "receipts-owner-" + tag + "@example.test");
  const workspace = await createWorkspace(server, owner, "Receipts Workspace");
  const approver = await mintTokenOrFail(server, owner, workspace.id, "dag-approver", "approver");
  const viewer = await mintTokenOrFail(server, owner, workspace.id, "dag-viewer", "viewer");
  const other = await createWorkspace(server, owner, "Other Workspace");
  const otherToken = await mintTokenOrFail(server, owner, other.id, "other-approver", "approver");
  return { workspace, approverToken: approver.token, viewerToken: viewer.token, other, otherToken: otherToken.token };
}

test("POST /v1/receipts:append signs a canonical dirgha.receipt/v1 with the workspace key", async () => {
  const server = await startTestServer();
  try {
    const { workspace, approverToken } = await seed(server);
    const payload = { node_id: "node-1", attempt_id: "attempt-1", epoch: 1, evidence: ["sha256:abc"] };
    const res = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { workspaceId: workspace.id, rootDagId: "root-1", eventId: "evt-1", kind: "claim", payload },
    });
    assert.equal(res.status, 201);
    const body = res.body;
    assert.equal(body.idempotent, false);
    assert.equal(body.seq, 1);
    assert.equal(body.prevHash, GENESIS);
    assert.equal(body.receipt.schema, "dirgha.receipt/v1");
    assert.equal(body.receipt.kind, "claim");
    assert.equal(body.receipt.algorithm, "Ed25519");
    assert.equal(body.receipt.key_id, body.keyId);
    assert.deepEqual(body.receipt.payload, payload);
    assert.equal(body.receipt.payload_sha256, sha256Hex(canonicalizeJcs(payload)));
    assert.ok(body.receipt.nonce.length >= 16);
    assert.equal(body.receipt.signature.length, 88);
    assert.equal(body.receiptHash, sha256Hex(canonicalizeJcs(body.receipt)));
    assert.equal(body.chainHead, body.receiptHash);
    assert.equal(verifySignature(body.receipt, body.publicKeyPem), true);
    const derived = sha256Hex(Buffer.from(createPublicKey(body.publicKeyPem).export({ type: "spki", format: "der" }) as Uint8Array));
    assert.equal(body.keyId, derived);
  } finally {
    await server.close();
  }
});

test("POST /v1/receipts:append is idempotent on event_id and conflicts on changed content", async () => {
  const server = await startTestServer();
  try {
    const { workspace, approverToken } = await seed(server);
    const body = { workspaceId: workspace.id, rootDagId: "root-idem", eventId: "evt-same", kind: "claim", payload: { a: 1 } };
    const first = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", { token: approverToken, body });
    assert.equal(first.status, 201);
    const replay = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", { token: approverToken, body });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotent, true);
    assert.equal(replay.body.seq, 1);
    assert.deepEqual(replay.body.receipt, first.body.receipt);
    assert.equal(replay.body.receiptHash, first.body.receiptHash);

    const conflict = await api<{ error: { code: string } }>(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { ...body, payload: { a: 2 } },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "receipt_event_conflict");

    const otherRoot = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { ...body, rootDagId: "root-other" },
    });
    assert.equal(otherRoot.status, 201);
    assert.equal(otherRoot.body.seq, 1);
    assert.equal(otherRoot.body.prevHash, GENESIS);
  } finally {
    await server.close();
  }
});

test("receipts hash-chain per root and GET /v1/receipts:verify re-verifies the chain", async () => {
  const server = await startTestServer();
  try {
    const { workspace, approverToken, viewerToken } = await seed(server);
    const first = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { workspaceId: workspace.id, rootDagId: "root-chain", eventId: "evt-1", kind: "claim", payload: { step: 1 } },
    });
    assert.equal(first.status, 201);
    const second = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { workspaceId: workspace.id, rootDagId: "root-chain", eventId: "evt-2", kind: "lease.renewed", payload: { step: 2 } },
    });
    assert.equal(second.status, 201);
    assert.equal(second.body.seq, 2);
    assert.equal(second.body.prevHash, first.body.receiptHash);

    const verified = await api<VerifyBody>(server.baseUrl, "GET", verifyUrl(workspace.id, "root-chain"), { token: viewerToken });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.ok, true);
    assert.equal(verified.body.count, 2);
    assert.equal(verified.body.head, second.body.receiptHash);
    assert.deepEqual(verified.body.errors, []);
    assert.equal(verified.body.receipts, undefined);

    const withReceipts = await api<VerifyBody>(server.baseUrl, "GET", verifyUrl(workspace.id, "root-chain") + "&include=receipts", { token: approverToken });
    assert.equal(withReceipts.status, 200);
    assert.equal(withReceipts.body.receipts?.length, 2);
    assert.equal(withReceipts.body.receipts?.[0]?.receipt.kind, "claim");
    assert.equal(withReceipts.body.receipts?.[1]?.prevHash, first.body.receiptHash);
  } finally {
    await server.close();
  }
});

test("GET /v1/receipts:verify fails closed on a tampered receipt or broken chain link", async () => {
  const server = await startTestServer();
  try {
    const { workspace, approverToken, viewerToken } = await seed(server);
    const appended = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { workspaceId: workspace.id, rootDagId: "root-tamper", eventId: "evt-1", kind: "claim", payload: { amount: 1 } },
    });
    assert.equal(appended.status, 201);
    const tampered = { ...appended.body.receipt, payload: { amount: 999 } };
    server.repo.db
      .prepare("UPDATE dag_receipt_ledger SET receipt_json = ?, payload_sha256 = ? WHERE workspace_id = ? AND root_dag_id = ? AND event_id = ?")
      .run(canonicalizeJcs(tampered), sha256Hex(canonicalizeJcs(tampered.payload)), workspace.id, "root-tamper", "evt-1");
    const res = await api<VerifyBody>(server.baseUrl, "GET", verifyUrl(workspace.id, "root-tamper"), { token: viewerToken });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, false);
    assert.ok(res.body.errors.some((e) => ["signature_invalid", "receipt_hash_mismatch", "payload_hash_mismatch"].includes(e.reason)));

    const first = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { workspaceId: workspace.id, rootDagId: "root-link", eventId: "evt-1", kind: "claim", payload: { step: 1 } },
    });
    assert.equal(first.status, 201);
    const second = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { workspaceId: workspace.id, rootDagId: "root-link", eventId: "evt-2", kind: "claim", payload: { step: 2 } },
    });
    assert.equal(second.status, 201);
    server.repo.db
      .prepare("UPDATE dag_receipt_ledger SET prev_hash = ? WHERE workspace_id = ? AND root_dag_id = ? AND seq = 2")
      .run(GENESIS, workspace.id, "root-link");
    const broken = await api<VerifyBody>(server.baseUrl, "GET", verifyUrl(workspace.id, "root-link"), { token: viewerToken });
    assert.equal(broken.status, 200);
    assert.equal(broken.body.ok, false);
    assert.ok(broken.body.errors.some((e) => e.reason === "prev_hash_mismatch"));
  } finally {
    await server.close();
  }
});

test("receipt routes enforce bearer auth, workspace role and input validation", async () => {
  const server = await startTestServer();
  try {
    const { workspace, other, approverToken, viewerToken, otherToken } = await seed(server);
    const body = { workspaceId: workspace.id, rootDagId: "root-auth", eventId: "evt-auth", kind: "claim", payload: { ok: true } };
    assert.equal((await api(server.baseUrl, "POST", "/v1/receipts:append", { body })).status, 401);
    assert.equal((await api(server.baseUrl, "POST", "/v1/receipts:append", { token: viewerToken, body })).status, 403);
    assert.equal((await api(server.baseUrl, "POST", "/v1/receipts:append", { token: otherToken, body })).status, 403);
    const cases: Array<[string, Record<string, unknown>]> = [
      ["bad kind", { kind: "Claim" }],
      ["missing payload", { payload: undefined }],
      ["payload not object", { payload: ["x"] }],
      ["short nonce", { nonce: "short" }],
      ["bad schema", { schema: "other/v1" }],
      ["bad algorithm", { algorithm: "HMAC" }],
      ["wrong payload hash", { payload_sha256: "f".repeat(64) }],
    ];
    for (const [label, patch] of cases) {
      const res = await api(server.baseUrl, "POST", "/v1/receipts:append", { token: approverToken, body: { ...body, ...patch } });
      assert.equal(res.status, 400, label);
    }
    const first = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", { token: approverToken, body });
    assert.equal(first.status, 201);
    const wrongKey = await api(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { ...body, eventId: "evt-key", key_id: "not-the-workspace-key" },
    });
    assert.equal(wrongKey.status, 400);

    assert.equal((await api(server.baseUrl, "GET", "/v1/receipts:verify?root_dag_id=root-auth", { token: viewerToken })).status, 400);
    assert.equal((await api(server.baseUrl, "GET", "/v1/receipts:verify?workspaceId=" + workspace.id, { token: viewerToken })).status, 400);
    assert.equal((await api(server.baseUrl, "GET", verifyUrl(workspace.id, "root-auth"))).status, 401);
    assert.equal((await api(server.baseUrl, "GET", verifyUrl(workspace.id, "root-auth"), { token: otherToken })).status, 403);
    const noKey = await api<{ error: { code: string } }>(server.baseUrl, "GET", verifyUrl(other.id, "root-other"), { token: otherToken });
    assert.equal(noKey.status, 400);
    assert.equal(noKey.body.error.code, "receipt_key_required");
    const verifyOk = await api<VerifyBody>(server.baseUrl, "GET", verifyUrl(workspace.id, "root-auth"), { token: viewerToken });
    assert.equal(verifyOk.status, 200);
    assert.equal(verifyOk.body.ok, true);
    assert.equal(verifyOk.body.count, 1);
  } finally {
    await server.close();
  }
});

test("POST /v1/receipts:append fails closed with 503 when DIRGHA_MASTER_KEY is unset", async () => {
  const server = await startTestServer({ masterKey: null });
  try {
    const owner = await registerUser(server, "receipts-nokey@example.test");
    const workspace = await createWorkspace(server, owner, "No Key Workspace");
    const { token } = await mintTokenOrFail(server, owner, workspace.id, "dag-approver", "approver");
    const res = await api<{ error: { code: string } }>(server.baseUrl, "POST", "/v1/receipts:append", {
      token,
      body: { workspaceId: workspace.id, rootDagId: "root-nokey", eventId: "evt-nokey", kind: "claim", payload: {} },
    });
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, "master_key_unconfigured");
  } finally {
    await server.close();
  }
});

test("GET /v1/receipts:verify accepts a chain spanning a key rotation and refuses a revoked key", async () => {
  const server = await startTestServer();
  try {
    const { workspace, approverToken, viewerToken } = await seed(server);
    const first = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { workspaceId: workspace.id, rootDagId: "root-rot", eventId: "evt-1", kind: "claim", payload: { a: 1 } },
    });
    assert.equal(first.status, 201);
    const rotated = rotateWorkspaceKey(server.repo, server.config, workspace.id, new Date());
    assert.equal(rotated.rotated, true);
    const second = await api<AppendBody>(server.baseUrl, "POST", "/v1/receipts:append", {
      token: approverToken,
      body: { workspaceId: workspace.id, rootDagId: "root-rot", eventId: "evt-2", kind: "claim", payload: { a: 2 } },
    });
    assert.equal(second.status, 201);
    assert.notEqual(second.body.keyId, first.body.keyId);

    const verified = await api<VerifyBody>(server.baseUrl, "GET", verifyUrl(workspace.id, "root-rot"), { token: viewerToken });
    assert.equal(verified.status, 200);
    assert.equal(verified.body.ok, true, JSON.stringify(verified.body));

    revokeWorkspaceKey(server.repo, workspace.id, first.body.keyId, new Date());
    const afterRevoke = await api<VerifyBody>(server.baseUrl, "GET", verifyUrl(workspace.id, "root-rot"), { token: viewerToken });
    assert.equal(afterRevoke.body.ok, false);
    assert.ok(
      afterRevoke.body.errors.some((error) => error.reason === "signer_key_revoked"),
      JSON.stringify(afterRevoke.body),
    );
  } finally {
    await server.close();
  }
});
