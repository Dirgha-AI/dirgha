/**
 * Chat SSE contract tests. The only stub in this file is a test-only local
 * provider installed on `globalThis.fetch`; it is restored after every test
 * and never appears in the product path.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { afterEach } from "node:test";
import { createWorkspace, registerUser } from "./auth-helpers.ts";
import { api, startTestServer, type TestServer } from "./support.ts";

const STUB_BASE = "http://127.0.0.1:43811";
const realFetch = globalThis.fetch;
let restoreFetch: (() => void) | undefined;

afterEach(() => {
  restoreFetch?.();
  restoreFetch = undefined;
});

interface SseFrame {
  event: string;
  data: Record<string, any>;
  raw: string;
}

function parseFrame(raw: string): SseFrame {
  const event = /^event:\s*(.*)$/m.exec(raw)?.[1] ?? "";
  const json = /^data:\s*(.*)$/m.exec(raw)?.[1] ?? "{}";
  return { event, data: JSON.parse(json) as Record<string, any>, raw };
}

async function* frames(response: Response): AsyncGenerator<SseFrame> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (raw.trim()) yield parseFrame(raw);
    }
  }
}

async function collect(response: Response): Promise<SseFrame[]> {
  const all: SseFrame[] = [];
  for await (const frame of frames(response)) all.push(frame);
  return all;
}

function sse(chunks: string[], signal?: AbortSignal, onAbort?: () => void): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        if (!onAbort) controller.close();
        if (onAbort) {
          signal?.addEventListener("abort", () => {
            try {
              controller.close();
            } catch {
              // already closed
            }
            onAbort();
          });
        }
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function delta(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
}

/** Route only the test provider; every other fetch stays real. */
function installStub(routes: Array<{ prefix: string; handle: (url: string, init?: RequestInit) => Response }>): void {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const route = routes.find((candidate) => url.startsWith(candidate.prefix));
    if (route) return route.handle(url, init);
    return realFetch(input, init);
  };
  restoreFetch = () => {
    globalThis.fetch = realFetch;
  };
}

function tagsHandler(): { prefix: string; handle: () => Response } {
  return {
    prefix: `${STUB_BASE}/api/tags`,
    handle: () => Response.json({ models: [{ name: "stub-model:latest" }] }),
  };
}

async function setup(): Promise<{ server: TestServer; workspaceId: string; csrf: string; cookie: string }> {
  const server = await startTestServer();
  const session = await registerUser(server, `chat-stream-${Date.now()}-${Math.random()}@example.test`);
  const workspace = await createWorkspace(server, session, "Chat Stream Test");
  return { server, workspaceId: workspace.id, csrf: session.csrfToken, cookie: session.cookie };
}

function streamPost(
  baseUrl: string,
  body: Record<string, unknown>,
  csrf: string,
  cookie: string,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${baseUrl}/api/v1/chat/stream`, {
    method: "POST",
    headers: {
      accept: "text/event-stream",
      "content-type": "application/json",
      cookie,
      "x-dirgha-csrf": csrf,
    },
    credentials: "same-origin",
    body: JSON.stringify(body),
    signal,
  });
}

test("stubbed provider emits real token frames over a credentialed SSE stream", async () => {
  const { server, workspaceId, csrf, cookie } = await setup();
  try {
    let completions = 0;
    installStub([
      tagsHandler(),
      {
        prefix: `${STUB_BASE}/v1/chat/completions`,
        handle: () => {
          completions += 1;
          return sse([delta("Hello "), delta("stub world"), "data: [DONE]\n\n"]);
        },
      },
    ]);
    const response = await streamPost(
      server.baseUrl,
      {
        workspaceId,
        message: "Say hello in two words.",
        provider: "ollama",
        model: "stub-model:latest",
        hostTarget: STUB_BASE,
      },
      csrf,
      cookie,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "no-cache");
    assert.equal(response.headers.get("connection"), "keep-alive");
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    const all = await collect(response);
    const tokens = all.filter((frame) => frame.event === "token").map((frame) => frame.data.text);
    assert.deepEqual(tokens, ["Hello ", "stub world"]);
    assert.equal(completions, 1, "the configured provider was actually called");
    assert.equal(all.at(-1)?.event, "done");
    assert.equal(all.at(-1)?.data.status, "completed");
    assert.equal(all.some((frame) => frame.event === "error"), false);
  } finally {
    await server.close();
  }
});

test("provider failure emits a typed error frame and a terminal error done", async () => {
  const { server, workspaceId, csrf, cookie } = await setup();
  try {
    const secret = "sk-SUPERSECRET-1234";
    installStub([
      tagsHandler(),
      {
        prefix: `${STUB_BASE}/v1/chat/completions`,
        handle: () =>
          new Response(JSON.stringify({ error: `bad ${secret}` }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
      },
    ]);
    const response = await streamPost(
      server.baseUrl,
      {
        workspaceId,
        message: "Say hello.",
        provider: "ollama",
        model: "stub-model:latest",
        hostTarget: STUB_BASE,
        apiKey: secret,
      },
      csrf,
      cookie,
    );
    assert.equal(response.status, 200);
    const requestId = response.headers.get("x-request-id");
    const all = await collect(response);
    const error = all.find((frame) => frame.event === "error");
    assert.ok(error, "an event: error frame must be present");
    assert.equal(error.data.code, "provider_unreachable");
    assert.equal(error.data.retryable, true);
    assert.equal(error.data.requestId, requestId);
    assert.match(error.data.message, /HTTP 500/);
    const done = all.at(-1);
    assert.equal(done?.event, "done");
    assert.equal(done?.data.status, "error");
    assert.equal(done?.data.error.code, "provider_unreachable");
    const wire = all.map((frame) => frame.raw).join("\n");
    assert.equal(wire.includes(secret), false, "BYOK key must never appear on the wire");
  } finally {
    await server.close();
  }
});

test("client abort cancels upstream work and closes without an unhandled rejection", async () => {
  const { server, workspaceId, csrf, cookie } = await setup();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    let upstreamSignal: AbortSignal | undefined;
    let closed = false;
    installStub([
      tagsHandler(),
      {
        prefix: `${STUB_BASE}/v1/chat/completions`,
        handle: (_url, init) => {
          upstreamSignal = init?.signal ?? undefined;
          return sse([delta("partial")], upstreamSignal, () => {
            closed = true;
          });
        },
      },
    ]);
    const controller = new AbortController();
    const response = await streamPost(
      server.baseUrl,
      {
        workspaceId,
        message: "Say hello slowly.",
        provider: "ollama",
        model: "stub-model:latest",
        hostTarget: STUB_BASE,
      },
      csrf,
      cookie,
      controller.signal,
    );
    assert.equal(response.status, 200);
    const iterator = frames(response);
    let sawToken = false;
    for await (const frame of iterator) {
      if (frame.event === "token") {
        sawToken = true;
        break;
      }
    }
    assert.equal(sawToken, true);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(upstreamSignal?.aborted, true, "server aborted its upstream fetch");
    assert.equal(closed, true, "upstream stream was closed");
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await server.close();
  }
});

test("quota-blocked turn returns typed HTTP 402 JSON and never opens a stream", async () => {
  const { server, workspaceId, csrf, cookie } = await setup();
  try {
    const sessionUser = server.repo.db
      .prepare("SELECT user_id FROM workspace_members WHERE workspace_id = ? LIMIT 1")
      .get(workspaceId) as { user_id: string };
    server.repo.db
      .prepare(
        "INSERT INTO hosted_message_usage (user_id, count, updated_at) VALUES (?, 10, ?) ON CONFLICT(user_id) DO UPDATE SET count = 10",
      )
      .run(sessionUser.user_id, new Date().toISOString());
    const result = await api<Record<string, any>>(server.baseUrl, "POST", "/api/v1/chat/stream", {
      body: { workspaceId, message: "What is a hash chain?" },
      cookie,
      csrf,
      headers: { accept: "text/event-stream" },
    });
    assert.equal(result.status, 402);
    assert.equal(result.body.error, "free_limit_reached");
    assert.equal(result.body.code, "free_limit_reached");
    assert.equal(result.body.retryable, false);
    assert.equal(result.headers.get("content-type"), "application/json; charset=utf-8");
    assert.notEqual(result.headers.get("content-type"), "text/event-stream; charset=utf-8");
    const quota = await api<Record<string, any>>(
      server.baseUrl,
      "GET",
      `/api/v1/chat/quota?workspaceId=${workspaceId}`,
      { cookie },
    );
    assert.equal(quota.body.used, 10);
    assert.equal(quota.body.remaining, 0);
  } finally {
    await server.close();
  }
});

test("a stalled Ollama preflight does not hold the first token", async () => {
  const { server, workspaceId, csrf, cookie } = await setup();
  try {
    installStub([
      {
        prefix: `${STUB_BASE}/api/tags`,
        // Headers arrive, the body never does. The preflight used to await
        // json() here with no deadline at all.
        handle: () =>
          new Response(new ReadableStream<Uint8Array>({ start() {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
      {
        prefix: `${STUB_BASE}/v1/chat/completions`,
        handle: () => sse([delta("Hello "), "data: [DONE]\n\n"]),
      },
    ]);
    const started = Date.now();
    const response = await streamPost(
      server.baseUrl,
      {
        workspaceId,
        message: "Say hello.",
        provider: "ollama",
        model: "stub-model:latest",
        hostTarget: STUB_BASE,
      },
      csrf,
      cookie,
    );
    const frames = await collect(response);
    const elapsed = Date.now() - started;
    assert.equal(response.status, 200);
    assert.deepEqual(
      frames.filter((frame) => frame.event === "token").map((frame) => frame.data.text),
      ["Hello "],
    );
    // The stalled body is unbounded, so any finite bound at all proves the deadline
    // was applied. 3 s rather than 2 s keeps that proof stable on a loaded machine,
    // where the request itself can take a second before the preflight is even reached.
    assert.ok(elapsed < 3_000, `first token waited ${elapsed}ms on a stalled preflight`);
  } finally {
    await server.close();
  }
});

test("a failed write-behind is reported on `done`, and a retry is idempotent", async () => {
  const { server, workspaceId, csrf, cookie } = await setup();
  const repo = server.repo as unknown as { createMessage: (input: unknown) => unknown };
  const realCreateMessage = repo.createMessage.bind(server.repo);
  try {
    installStub([
      tagsHandler(),
      {
        prefix: `${STUB_BASE}/v1/chat/completions`,
        handle: () => sse([delta("Saved "), delta("work."), "data: [DONE]\n\n"]),
      },
    ]);

    let failUserTurn = true;
    repo.createMessage = (input: unknown) => {
      const record = input as { role?: string };
      if (failUserTurn && record.role === "user") throw new Error("disk full (forced by test)");
      return realCreateMessage(input);
    };

    const body = {
      workspaceId,
      threadId: "thr_write_behind",
      message: "Persist me exactly once.",
      provider: "ollama",
      model: "stub-model:latest",
      hostTarget: STUB_BASE,
      turnId: "turn-write-behind-1",
    };

    const first = await collect(await streamPost(server.baseUrl, body, csrf, cookie));
    assert.deepEqual(
      first.filter((frame) => frame.event === "token").map((frame) => frame.data.text),
      ["Saved ", "work."],
      "the answer reaches the client even when persisting it failed",
    );
    assert.equal(first.some((frame) => frame.event === "error"), false, "a storage failure is not a provider failure");
    const firstDone = first.find((frame) => frame.event === "done");
    assert.equal(firstDone?.data.status, "completed");
    assert.equal(firstDone?.data.storageError?.code, "storage_error");
    assert.match(String(firstDone?.data.storageError?.message), /disk full/);

    const threadId = String(firstDone?.data.threadId);
    const persisted = () =>
      server.repo
        .listThreadMessages(threadId, 100)
        .filter((row) => row.role === "user" && row.content === "Persist me exactly once.");
    assert.equal(persisted().length, 0, "the turn is honestly absent, not silently half-written");

    // The retry carries the same turnId: it must store the turn once.
    failUserTurn = false;
    const retry = await collect(await streamPost(server.baseUrl, body, csrf, cookie));
    const retryDone = retry.find((frame) => frame.event === "done");
    assert.equal(retryDone?.data.storageError, undefined);
    assert.equal(persisted().length, 1);

    const again = await collect(await streamPost(server.baseUrl, body, csrf, cookie));
    assert.equal(again.find((frame) => frame.event === "done")?.data.storageError, undefined);
    assert.equal(persisted().length, 1, "a second retry of the same turn adds no duplicate message");
  } finally {
    repo.createMessage = realCreateMessage;
    await server.close();
  }
});
