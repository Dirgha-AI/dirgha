/**
 * Phase-1 HTTP/SSE control plane over the DaemonServer JSON-RPC seam:
 * bearer-token auth, REST session routes, per-session SSE events, loopback
 * binding only and the per-user service descriptor.
 */

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startControlPlaneServer, type ControlPlaneServer } from "../server.js";
import type { DaemonRequest, DaemonResponse, EventNotification } from "../protocol.js";

function stubRpc() {
  const calls: Array<{ method: string; params?: unknown }> = [];
  const dispatch = async (req: DaemonRequest): Promise<DaemonResponse> => {
    calls.push({ method: req.method, params: req.params });
    switch (req.method) {
      case "daemon.health":
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: { uptimeMs: 1, sessionsActive: 0, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 } },
        };
      case "session.start":
        return { jsonrpc: "2.0", id: req.id, result: { sessionId: "s1", model: "test/model" } };
      case "session.list":
        return { jsonrpc: "2.0", id: req.id, result: { sessions: [] } };
      case "session.messages":
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: { sessionId: (req.params as { sessionId: string }).sessionId, messages: [] },
        };
      case "session.resume":
        return { jsonrpc: "2.0", id: req.id, result: { sessionId: "s1", turns: 1 } };
      case "prompt.submit":
        return { jsonrpc: "2.0", id: req.id, result: { streamId: "st1" } };
      default:
        return { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "Method not found" } };
    }
  };
  return { calls, dispatch };
}

const servers: ControlPlaneServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-control-plane-"));
  dirs.push(dir);
  return dir;
}

describe("HTTP/SSE control plane", () => {
  it("requires the bearer token on every route", async () => {
    const { dispatch } = stubRpc();
    const server = await startControlPlaneServer({ dispatch });
    servers.push(server);
    expect((await fetch(`${server.url}/health`)).status).toBe(401);
    expect(
      (await fetch(`${server.url}/health`, { headers: { authorization: "Bearer wrong" } })).status,
    ).toBe(401);
    const ok = await fetch(`${server.url}/health`, {
      headers: { authorization: `Bearer ${server.token}` },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ sessionsActive: 0 });
  });

  it("maps REST session routes onto the JSON-RPC seam", async () => {
    const { calls, dispatch } = stubRpc();
    const server = await startControlPlaneServer({ dispatch });
    servers.push(server);
    const auth = { authorization: `Bearer ${server.token}`, "content-type": "application/json" };

    const started = await fetch(`${server.url}/sessions`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "test/model" }),
    });
    expect(started.status).toBe(200);
    expect(await started.json()).toMatchObject({ sessionId: "s1" });

    const listed = await fetch(`${server.url}/sessions`, { headers: auth });
    expect(await listed.json()).toMatchObject({ sessions: [] });

    const messages = await fetch(`${server.url}/sessions/s1`, { headers: auth });
    expect(await messages.json()).toMatchObject({ sessionId: "s1", messages: [] });

    const prompt = await fetch(`${server.url}/sessions/s1/prompt`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ prompt: "hello" }),
    });
    expect(await prompt.json()).toMatchObject({ streamId: "st1" });

    const badPrompt = await fetch(`${server.url}/sessions/s1/prompt`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({}),
    });
    expect(badPrompt.status).toBe(400);

    expect(calls.map((c) => c.method)).toEqual([
      "session.start",
      "session.list",
      "session.messages",
      "prompt.submit",
    ]);
    expect(calls[0]!.params).toMatchObject({ model: "test/model" });
    expect(calls[3]!.params).toMatchObject({ sessionId: "s1", prompt: "hello" });
  });

  it("streams only the requested session's events as SSE", async () => {
    const { dispatch } = stubRpc();
    const listeners = new Set<(n: EventNotification) => void>();
    const server = await startControlPlaneServer({
      dispatch,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    servers.push(server);
    const abort = new AbortController();
    const res = await fetch(`${server.url}/sessions/s1/events`, {
      headers: { authorization: `Bearer ${server.token}` },
      signal: abort.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    expect(text).toContain(": connected");

    const emit = (n: EventNotification) => {
      for (const l of listeners) l(n);
    };
    emit({
      streamId: "st-other",
      sessionId: "s2",
      event: { type: "text_delta", delta: "other-session" },
    });
    emit({
      streamId: "st1",
      sessionId: "s1",
      event: { type: "text_delta", delta: "hello-session-1" },
    });
    while (!text.includes("hello-session-1")) {
      const next = await reader.read();
      if (next.done) break;
      text += decoder.decode(next.value);
    }
    expect(text).toContain("hello-session-1");
    expect(text).not.toContain("other-session");
    abort.abort();
    await reader.cancel().catch(() => undefined);
  });

  it("refuses a non-loopback bind", async () => {
    const { dispatch } = stubRpc();
    await expect(
      startControlPlaneServer({ dispatch, host: "0.0.0.0" }),
    ).rejects.toThrow(/loopback/i);
  });

  it("writes a 0600 service descriptor and removes it on close", async () => {
    const { dispatch } = stubRpc();
    const descriptorPath = join(tempDir(), "serve.json");
    const server = await startControlPlaneServer({
      dispatch,
      descriptorPath,
      cwd: "/tmp/workspace",
    });
    servers.push(server);
    expect(existsSync(descriptorPath)).toBe(true);
    expect(statSync(descriptorPath).mode & 0o777).toBe(0o600);
    const info = JSON.parse(readFileSync(descriptorPath, "utf8"));
    expect(info).toMatchObject({
      schema: "dirgha.control-plane.service.v1",
      url: server.url,
      port: server.port,
      token: server.token,
      cwd: "/tmp/workspace",
    });
    await server.close();
    servers.pop();
    expect(existsSync(descriptorPath)).toBe(false);
  });
});
