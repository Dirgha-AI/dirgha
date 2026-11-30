/**
 * Execution specs, the plain chat endpoint, and the Google callback path.
 *
 * The model is a local stub on a real socket, so the spec and chat routes run
 * their real HTTP call and real parsing; only the upstream conversation is
 * replaced.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { api, startTestServer, type TestServer } from "./support.ts";
import { createWorkspace, registerUser, type AuthSession } from "./auth-helpers.ts";

interface StubModel {
  baseUrl: string;
  calls: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

const REPLY = "# Plan\n\n1. Read the file.\n2. Change one line.\n3. Run the tests.\n";

async function startStubModel(): Promise<StubModel> {
  const state: StubModel = { baseUrl: "", calls: [], async close() {} };
  const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  };
  const json = (res: ServerResponse, status: number, body: unknown): void => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      state.calls.push(parsed);
      if (!new URL(req.url ?? "/", "http://127.0.0.1").pathname.endsWith("/v1/chat/completions")) {
        json(res, 404, { error: "not_found" });
        return;
      }
      if (parsed.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: REPLY } }] })}\n\ndata: [DONE]\n\n`);
        return;
      }
      json(res, 200, {
        id: "chatcmpl-stub",
        choices: [{ index: 0, message: { role: "assistant", content: REPLY }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return state;
}

interface Fixture {
  server: TestServer;
  owner: AuthSession;
  workspaceId: string;
  model: StubModel;
}

async function fixture(): Promise<Fixture> {
  const model = await startStubModel();
  const server = await startTestServer();
  const owner = await registerUser(server, "owner@example.com");
  const workspace = await createWorkspace(server, owner, "Specs");
  return { server, owner, workspaceId: workspace.id, model };
}

async function close(fx: Fixture): Promise<void> {
  await fx.server.close();
  await fx.model.close();
}

describe("specs", () => {
  it("lists an empty spec set for a fresh workspace", async () => {
    const fx = await fixture();
    const listed = await api<{ specs: unknown[]; quests: unknown[] }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/specs`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.specs, []);
    assert.deepEqual(listed.body.quests, [], "the quests alias mirrors specs");

    await close(fx);
  });

  it("drafts a spec from a prompt through the configured model", async () => {
    const fx = await fixture();
    const drafted = await api<{ spec?: { id: string; status: string; title: string } }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/specs`,
      {
        body: {
          prompt: "Add a retry to the webhook sender",
          provider: "ollama",
          model: "stub-model:latest",
          hostTarget: fx.model.baseUrl,
        },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(drafted.status, 201, `draft returned ${drafted.status}: ${JSON.stringify(drafted.body)}`);
    assert.equal(fx.model.calls.length, 1, "the model was actually called");
    assert.equal(fx.model.calls[0]?.stream, false, "the spec path asks for one complete answer");

    const listed = await api<{ specs: Array<{ id: string; status: string }> }>(
      fx.server.baseUrl,
      "GET",
      `/api/v1/workspaces/${fx.workspaceId}/specs`,
      { cookie: fx.owner.cookie },
    );
    assert.equal(listed.body.specs.length, 1);
    assert.equal(listed.body.specs[0]?.status, "draft");

    await close(fx);
  });

  it("approves a spec once, then reports it as already approved", async () => {
    const fx = await fixture();
    const seeded = fx.server.repo.createSpec({
      id: "spec_seeded",
      workspaceId: fx.workspaceId,
      title: "Seeded plan",
      prompt: "do the thing",
      planMarkdown: "# Plan\n",
      targetFilesJson: JSON.stringify(["src/index.ts"]),
      createdAt: new Date().toISOString(),
    });

    const approved = await api<{ spec: { status: string }; traceId: string }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/specs/${seeded.id}/approve`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(approved.status, 200, `approve returned ${approved.status}: ${JSON.stringify(approved.body)}`);
    assert.equal(approved.body.spec.status, "approved");
    assert.match(approved.body.traceId, /^trc_/);

    const again = await api<{ alreadyApproved: boolean }>(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/specs/${seeded.id}/approve`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(again.status, 200);
    assert.equal(again.body.alreadyApproved, true);

    const unknown = await api(
      fx.server.baseUrl,
      "POST",
      `/api/v1/workspaces/${fx.workspaceId}/specs/spec_missing/approve`,
      { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
    );
    assert.equal(unknown.status, 404);

    await close(fx);
  });

  it("rejects a request with no prompt", async () => {
    const fx = await fixture();
    const empty = await api(fx.server.baseUrl, "POST", `/api/v1/workspaces/${fx.workspaceId}/specs`, {
      body: { provider: "ollama" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(empty.status, 400);

    await close(fx);
  });
});

describe("chat endpoint", () => {
  it("answers a turn through the configured provider", async () => {
    const fx = await fixture();
    const result = await api<{ reply: string; model: string; traceId: string; mode: string }>(
      fx.server.baseUrl,
      "POST",
      "/api/v1/chat",
      {
        body: {
          workspaceId: fx.workspaceId,
          message: "Summarise the plan",
          provider: "ollama",
          model: "stub-model:latest",
          hostTarget: fx.model.baseUrl,
        },
        cookie: fx.owner.cookie,
        csrf: fx.owner.csrfToken,
      },
    );
    assert.equal(result.status, 201, `chat returned ${result.status}: ${JSON.stringify(result.body)}`);
    assert.match(result.body.reply, /Plan/, "the model reply reached the client");
    assert.match(result.body.traceId, /^trc_/);

    await close(fx);
  });

  it("needs CSRF, a message and workspace membership", async () => {
    const fx = await fixture();
    const noCsrf = await api(fx.server.baseUrl, "POST", "/api/v1/chat", {
      body: { workspaceId: fx.workspaceId, message: "hi" },
      cookie: fx.owner.cookie,
    });
    assert.equal(noCsrf.status, 403);

    const noMessage = await api(fx.server.baseUrl, "POST", "/api/v1/chat", {
      body: { workspaceId: fx.workspaceId },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    });
    assert.equal(noMessage.status, 400);

    const outsider = await registerUser(fx.server, "outsider@example.com");
    const refused = await api(fx.server.baseUrl, "POST", "/api/v1/chat", {
      body: { workspaceId: fx.workspaceId, message: "hi" },
      cookie: outsider.cookie,
      csrf: outsider.csrfToken,
    });
    assert.equal(refused.status, 403);

    await close(fx);
  });
});

describe("oauth callbacks", () => {
  it("serves the Google callback path and rejects a callback with no code", async () => {
    const server = await startTestServer();
    const noCode = await api<{ error: { code: string } }>(
      server.baseUrl,
      "GET",
      "/api/auth/callback/google?state=abc",
    );
    assert.equal(noCode.status, 400);
    assert.equal(noCode.body.error.code, "invalid_request");

    const unconfigured = await api<{ error: { code: string } }>(server.baseUrl, "GET", "/api/auth/callback/google");
    assert.equal(unconfigured.status, 400);

    await server.close();
  });
});
