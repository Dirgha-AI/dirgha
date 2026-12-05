/**
 * Zero-key demo slice: runs the real `dirgha demo` CLI, re-verifies its trace
 * bundle here, persists it, and proves the endpoint refuses to fake a result
 * when the CLI cannot run.
 *
 * DIRGHA_CLI_ROOT points at a built dirgha checkout (`dist/` present).
 */

import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { newId, randomToken, sha256Hex } from "../src/lib/crypto.ts";
import { api, startTestServer, type TestServer } from "./support.ts";
import { ensureBuiltCli, skipUnlessBuilt } from "./built-cli.ts";

/**
 * The CLI checkout that ships `bin/dirgha.mjs`. An explicit DIRGHA_CLI_ROOT
 * wins; otherwise this repository is used so the slice runs on Windows and
 * Linux without a hard-coded drive letter.
 */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REAL_CLI_ROOT = process.env.DIRGHA_CLI_ROOT?.trim() || REPO_ROOT;

// Build the real CLI during file load when dist/ is missing; if that is
// impossible the two tests that run it named-skip with needs_built_cli.
await ensureBuiltCli();

interface Seeded {
  userId: string;
  workspaceId?: string;
  cookie: string;
  csrf: string;
}

async function seed(server: TestServer, withWorkspace: boolean): Promise<Seeded> {
  const now = new Date().toISOString();
  const user = server.repo.createUser({
    id: newId("usr"),
    email: `${randomToken(6).toLowerCase()}@example.test`,
    name: "Demo Tester",
    passwordHash: "not-used-in-this-slice",
    createdAt: now,
  });
  let workspaceId: string | undefined;
  if (withWorkspace) {
    const workspace = server.repo.createWorkspace({
      id: newId("wsp"),
      name: "Demo proof workspace",
      slug: `demo-${randomToken(6).toLowerCase()}`,
      createdBy: user.id,
      createdAt: now,
    });
    workspaceId = workspace.id;
  }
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
    workspaceId,
    cookie: `dirgha_session=${sessionToken}; dirgha_csrf=${csrf}`,
    csrf,
  };
}

interface DemoRunBody {
  run: { id: string; traceId: string; createdAt: string; status: "PASS" | "FAIL" };
  manifest: Record<string, unknown>;
  approver: Record<string, unknown>;
  scenarios: Array<{ verdict: "ALLOW" | "REFUSE" | "ESCALATE"; title: string }>;
  escalation: Record<string, unknown>;
  trace: {
    id: string;
    traceId: string;
    entryCount: number;
    chainHead: string;
    publicKeyPem: string;
    entries: Array<Record<string, unknown>>;
  };
  verification: { valid: boolean; chainValid: boolean; signatureValid: boolean; checkedCount: number };
}

test("demo run executes the real CLI, passes, and persists its trace", async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const previous = process.env.DIRGHA_CLI_ROOT;
  process.env.DIRGHA_CLI_ROOT = REAL_CLI_ROOT;
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server, true);
    const response = await api<DemoRunBody>(server.baseUrl, "POST", "/api/v1/demo/run", {
      body: { workspaceId },
      cookie,
      csrf,
    });

    assert.equal(response.status, 200);
    const body = response.body;
    assert.equal(body.run.status, "PASS");
    assert.equal(body.verification.valid, true);
    assert.equal(body.verification.chainValid, true);
    assert.equal(body.verification.signatureValid, true);
    assert.ok(body.trace.entryCount >= 5);
    assert.equal(body.trace.entries.length, body.trace.entryCount);
    assert.ok(body.trace.publicKeyPem.includes("BEGIN PUBLIC KEY"));

    const verdicts = new Set(body.scenarios.map((scenario) => scenario.verdict));
    assert.ok(verdicts.has("ALLOW"));
    assert.ok(verdicts.has("REFUSE"));
    assert.ok(verdicts.has("ESCALATE"));

    const traces = await api<{ traces: Array<Record<string, unknown>>; counts: Record<string, number> }>(
      server.baseUrl,
      "GET",
      `/api/v1/traces?workspaceId=${String(workspaceId)}`,
      { cookie },
    );
    assert.equal(traces.status, 200);
    assert.equal(traces.body.traces.length, 1);
    const stored = traces.body.traces[0] as Record<string, unknown>;
    assert.equal(stored.source, "demo");
    assert.equal(stored.valid, true);
    assert.equal(stored.traceId, body.trace.traceId);

    const detail = await api<{ trace: { entries: unknown[] } }>(
      server.baseUrl,
      "GET",
      `/api/v1/traces/${String(stored.id)}`,
      { cookie },
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.body.trace.entries.length, body.trace.entryCount);
  } finally {
    await server.close();
    if (previous === undefined) delete process.env.DIRGHA_CLI_ROOT;
    else process.env.DIRGHA_CLI_ROOT = previous;
  }
});

test("a caller with no workspace gets a Demo workspace for the trace", async (t) => {
  if (await skipUnlessBuilt(t)) return;
  const previous = process.env.DIRGHA_CLI_ROOT;
  process.env.DIRGHA_CLI_ROOT = REAL_CLI_ROOT;
  const server = await startTestServer();
  try {
    const { userId, cookie, csrf } = await seed(server, false);
    const response = await api<DemoRunBody>(server.baseUrl, "POST", "/api/v1/demo/run", {
      body: {},
      cookie,
      csrf,
    });

    assert.equal(response.status, 200);
    assert.equal(response.body.run.status, "PASS");

    const workspaces = server.repo.listWorkspacesForUser(userId);
    assert.equal(workspaces.length, 1);
    assert.equal(workspaces[0]?.name, "Demo workspace");
    assert.equal(server.repo.listTraces(workspaces[0]?.id as string).length, 1);
  } finally {
    await server.close();
    if (previous === undefined) delete process.env.DIRGHA_CLI_ROOT;
    else process.env.DIRGHA_CLI_ROOT = previous;
  }
});

test("an unusable CLI returns 503 with the captured stderr instead of a fake PASS", async () => {
  const previous = process.env.DIRGHA_CLI_ROOT;
  process.env.DIRGHA_CLI_ROOT = "D:/Projects/Public/release/suite-launch-2026-11-28/cp-slices/s3-traces/no-such-cli";
  const server = await startTestServer();
  try {
    const { workspaceId, cookie, csrf } = await seed(server, true);
    const response = await api<{ error: { code: string; message: string; details?: { stderr?: string } } }>(
      server.baseUrl,
      "POST",
      "/api/v1/demo/run",
      { body: { workspaceId }, cookie, csrf },
    );

    assert.equal(response.status, 503);
    assert.equal(response.body.error.code, "demo_cli_unavailable");
    assert.ok((response.body.error.details?.stderr ?? "").length > 0);
    assert.equal(server.repo.listTraces(String(workspaceId)).length, 0);
  } finally {
    await server.close();
    if (previous === undefined) delete process.env.DIRGHA_CLI_ROOT;
    else process.env.DIRGHA_CLI_ROOT = previous;
  }
});
