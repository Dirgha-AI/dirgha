import { afterAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  buildHookHttpRequest,
  createLifecycleHookRunner,
  describeHookRequest,
  normalizeHookDefinitions,
  runHookHttp,
  type HookDefinition,
} from "../lifecycle.js";

interface Captured {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

type Handler = (req: Captured, res: ServerResponse) => void;

const servers: Array<ReturnType<typeof createServer>> = [];

async function startServer(handler: Handler): Promise<{ url: string; requests: Captured[] }> {
  const requests: Captured[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      const captured: Captured = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
      };
      requests.push(captured);
      handler(captured, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/hook`, requests };
}

afterAll(async () => {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

function httpDef(overrides: Partial<HookDefinition> = {}): HookDefinition {
  return {
    event: "pre_tool",
    sourceEvent: "pre_tool",
    transport: "http",
    command: "POST http://127.0.0.1:1/hook",
    url: "http://127.0.0.1:1/hook",
    timeoutMs: 2_000,
    ...overrides,
  };
}

describe("http hook config normalization", () => {
  it("infers http from url and from type=http, and keeps command hooks", () => {
    const defs = normalizeHookDefinitions({
      pre_tool: [
        { command: "node ./guard.mjs", matcher: "^shell$" },
        { type: "http", url: "https://hooks.example.com/dirgha", timeout: 1500 },
        { url: "http://127.0.0.1:9000/hook", headers: { Authorization: "Bearer t" }, secret: "s3cret" },
      ],
    });
    expect(defs).toHaveLength(3);
    expect(defs[0]).toMatchObject({ transport: "command", command: "node ./guard.mjs", matcher: "^shell$" });
    expect(defs[1]).toMatchObject({
      transport: "http",
      url: "https://hooks.example.com/dirgha",
      timeoutMs: 1500,
      command: "POST https://hooks.example.com/dirgha",
    });
    expect(defs[2]).toMatchObject({
      transport: "http",
      url: "http://127.0.0.1:9000/hook",
      headers: { Authorization: "Bearer t" },
      secret: "s3cret",
    });
  });

  it("keeps a command hook when both command and url are set without an explicit type", () => {
    const defs = normalizeHookDefinitions({
      pre_tool: [{ command: "node ./guard.mjs", url: "https://hooks.example.com/dirgha" }],
    });
    expect(defs).toHaveLength(1);
    expect(defs[0]).toMatchObject({ transport: "command", command: "node ./guard.mjs" });
    expect(defs[0]!.url).toBeUndefined();
  });

  it("marks invalid http entries instead of dropping them silently", () => {
    const defs = normalizeHookDefinitions({
      session_start: [
        { type: "http", url: "ftp://example.com/hook" },
        { type: "http", url: "https://user:pass@example.com/hook" },
        { type: "http", url: "not a url" },
        { type: "http" },
      ],
    });
    expect(defs).toHaveLength(4);
    for (const def of defs) {
      expect(def.transport).toBe("http");
      expect(def.invalid).toBeTruthy();
    }
    expect(defs[0]!.invalid).toContain("http or https");
    expect(defs[1]!.invalid).toContain("credentials");
    expect(defs[3]!.invalid).toContain("requires a url");
  });

  it("redacts query tokens and userinfo in the invalid-url message", () => {
    const defs = normalizeHookDefinitions({
      session_start: [
        { type: "http", url: "https://user:pass@example.com:abc/hook?token=abc123" },
        { type: "http", url: "ftp://user:pass@example.com/hook?token=abc123" },
      ],
    });
    for (const def of defs) {
      expect(def.invalid).toBeTruthy();
      expect(def.invalid).not.toContain("abc123");
      expect(def.invalid).not.toContain("pass");
    }
    expect(defs[0]!.invalid).toContain("invalid http hook url");
    expect(defs[0]!.invalid).toContain("https://<redacted>@example.com:abc/hook?<redacted>");
    expect(defs[1]!.invalid).toContain("http or https");
  });

  it("redacts query tokens in the display command even for invalid URLs", () => {
    const defs = normalizeHookDefinitions({
      pre_tool: [
        { type: "http", url: "ftp://example.com/hook?token=abc123" },
        { type: "http", url: "not a url?token=abc123" },
        { type: "http", url: "https://hooks.example.com/dirgha?token=abc123#frag" },
      ],
    });
    for (const def of defs) {
      expect(def.command).not.toContain("abc123");
      expect(def.command).not.toContain("frag");
    }
    expect(defs[0]!.command).toBe("POST ftp://example.com/hook?<redacted>");
    expect(defs[1]!.command).toBe("POST not a url?<redacted>");
    expect(defs[2]!.command).toBe("POST https://hooks.example.com/dirgha?<redacted>#<redacted>");
  });

  it("drops header names/values that could inject headers", () => {
    const defs = normalizeHookDefinitions({
      turn_end: [
        {
          type: "http",
          url: "https://hooks.example.com/x",
          headers: {
            "X-Good": "ok",
            "Bad Name": "x",
            "X-Inject": "a\r\nX-Evil: 1",
            "X-Number": 5 as unknown as string,
          },
        },
      ],
    });
    expect(defs[0]!.headers).toEqual({ "X-Good": "ok" });
  });
});

describe("http hook request building", () => {
  it("builds a deterministic POST with event headers and an HMAC signature", () => {
    const def = httpDef({ secret: "top-secret", headers: { Authorization: "Bearer abc" } });
    const payload = { sessionId: "s1", call: { id: "c1", name: "shell", input: { cmd: "ls" } } };
    const first = buildHookHttpRequest(def, payload);
    const second = buildHookHttpRequest(def, payload);
    expect(first).toEqual(second);
    expect(first.method).toBe("POST");
    expect(first.headers["content-type"]).toBe("application/json");
    expect(first.headers["x-dirgha-hook-event"]).toBe("pre_tool");
    expect(first.headers["x-dirgha-hook-event-canonical"]).toBe("pre_tool");
    expect(first.headers["x-dirgha-hook-id"]).toMatch(/^[0-9a-f]{16}$/);
    expect(first.headers.authorization).toBe("Bearer abc");
    const expected = createHmac("sha256", "top-secret").update(first.body).digest("hex");
    expect(first.headers["x-dirgha-signature"]).toBe(`sha256=${expected}`);
    const body = JSON.parse(first.body) as Record<string, unknown>;
    expect(body).toMatchObject({ event: "pre_tool", hookEvent: "pre_tool", sessionId: "s1" });
  });

  it("redacts credentials and the signature for dry-run output", () => {
    const def = httpDef({
      url: "https://hooks.example.com/dirgha?token=abc123",
      secret: "top-secret",
      headers: { Authorization: "Bearer abc", "X-Trace": "1" },
    });
    const request = buildHookHttpRequest(def, { sessionId: "s1" }, { redact: true });
    expect(request.url).toBe("https://hooks.example.com/dirgha?<redacted>");
    expect(request.headers.authorization).toBe("<redacted>");
    expect(request.headers["x-dirgha-signature"]).toBe("<redacted>");
    expect(request.headers["x-trace"]).toBe("1");
    expect(JSON.stringify(request)).not.toContain("top-secret");
    expect(JSON.stringify(request)).not.toContain("Bearer abc");
    expect(JSON.stringify(request)).not.toContain("abc123");

    const described = describeHookRequest(def, { sessionId: "s1" });
    expect(described.transport).toBe("http");
    expect(described.request?.url).toBe("https://hooks.example.com/dirgha?<redacted>");
    expect(described.request?.headers.authorization).toBe("<redacted>");
    expect(described.request?.body).toContain('"event":"pre_tool"');
  });
});

describe("http hook execution", () => {
  it("posts the payload and treats a 2xx JSON acknowledgement as ok", async () => {
    const { url, requests } = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const def = httpDef({ url, command: `POST ${url}`, secret: "k" });
    const result = await runHookHttp(def, { sessionId: "s1", call: { id: "c1", name: "shell", input: {} } });
    expect(result.ok).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.exitCode).toBe(0);
    expect(result.transport).toBe("http");
    expect(result.block).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.headers["x-dirgha-hook-event"]).toBe("pre_tool");
    expect(requests[0]!.headers["x-dirgha-signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);
    const body = JSON.parse(requests[0]!.body) as Record<string, unknown>;
    expect(body).toMatchObject({ event: "pre_tool", hookEvent: "pre_tool", sessionId: "s1" });
  });

  it("lets a 2xx response veto with block:true or decision:block", async () => {
    const { url } = await startServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url.endsWith("/block")) res.end(JSON.stringify({ block: true, reason: "policy says no" }));
      else res.end(JSON.stringify({ decision: "block", reason: "decision says no" }));
    });
    const first = await runHookHttp(httpDef({ url: `${url}/block` }), {});
    expect(first.ok).toBe(true);
    expect(first.block).toEqual({ reason: "policy says no" });

    const second = await runHookHttp(httpDef({ url: `${url}/decision` }), {});
    expect(second.ok).toBe(true);
    expect(second.block).toEqual({ reason: "decision says no" });
  });

  it("treats a non-2xx status as a failure with the status as exit code", async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("upstream down");
    });
    const result = await runHookHttp(httpDef({ url }), {});
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(503);
    expect(result.exitCode).toBe(503);
    expect(result.stderr).toContain("upstream down");
  });

  it("does not follow redirects", async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" });
      res.end();
    });
    const result = await runHookHttp(httpDef({ url }), {});
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(302);
  });

  it("times out deterministically with exit 124", async () => {
    const { url } = await startServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.end("late");
      }, 300);
    });
    const result = await runHookHttp(httpDef({ url, timeoutMs: 50 }), {});
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(124);
    expect(result.stderr).toContain("timed out");
  });

  it("caps a large response body at 64 KiB", async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(200 * 1024));
    });
    const result = await runHookHttp(httpDef({ url }), {});
    expect(result.ok).toBe(true);
    expect(result.stdout.length).toBe(64 * 1024);
  });

  it("fails closed for an invalid definition without sending", async () => {
    const def = normalizeHookDefinitions({
      pre_tool: [{ type: "http", url: "ftp://example.com/hook" }],
    })[0]!;
    const result = await runHookHttp(def, {});
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain("http or https");
  });
});

describe("http hooks in the lifecycle runner", () => {
  it("blocks pre_tool on a 500 under the developer default and audits transport/status", async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });
    const audits: Array<Record<string, unknown>> = [];
    const runner = createLifecycleHookRunner({
      hooks: { pre_tool: [{ type: "http", url }] },
      profile: "developer",
      sessionId: "s1",
      audit: (entry) => {
        audits.push(entry);
      },
      onLog: () => {},
    });
    const outcome = await runner.preTool({ id: "c1", name: "shell", input: { cmd: "rm -rf /" } });
    expect(outcome.blocked).toBe(true);
    expect(outcome.reason).toContain("exit 500");
    expect(runner.failClosedViolations).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      kind: "hook",
      event: "pre_tool",
      transport: "http",
      url,
      statusCode: 500,
      exitCode: 500,
      policy: "fail_closed",
      outcome: "blocked",
    });
  });

  it("blocks on an explicit veto and audits outcome vetoed", async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ block: true, reason: "no writes today" }));
    });
    const audits: Array<Record<string, unknown>> = [];
    const runner = createLifecycleHookRunner({
      hooks: { pre_tool: [{ type: "http", url }] },
      profile: "developer",
      sessionId: "s1",
      audit: (entry) => {
        audits.push(entry);
      },
      onLog: () => {},
    });
    const outcome = await runner.preTool({ id: "c1", name: "fs_write", input: {} });
    expect(outcome.blocked).toBe(true);
    expect(outcome.reason).toBe("no writes today");
    expect(runner.failClosedViolations).toHaveLength(0);
    expect(audits[0]).toMatchObject({ transport: "http", statusCode: 200, outcome: "vetoed" });
  });

  it("warns instead of blocking post_tool under developer, and strict profiles fail closed", async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(502);
      res.end("bad gateway");
    });
    const logs: string[] = [];
    const dev = createLifecycleHookRunner({
      hooks: { post_tool: [{ type: "http", url }] },
      profile: "developer",
      sessionId: "s1",
      onLog: (line) => logs.push(line),
    });
    const devOutcome = await dev.postTool({ id: "c1", name: "shell", input: {} }, { content: "ok" });
    expect(devOutcome.blocked).toBe(false);
    expect(logs.some((line) => line.includes("policy=warn"))).toBe(true);

    const strict = createLifecycleHookRunner({
      hooks: { post_tool: [{ type: "http", url }] },
      profile: "team",
      sessionId: "s1",
      onLog: () => {},
    });
    const strictOutcome = await strict.postTool({ id: "c1", name: "shell", input: {} }, { content: "ok" });
    expect(strictOutcome.blocked).toBe(true);
  });

  it("redacts query tokens in audit entries and the result command", async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const audits: Array<Record<string, unknown>> = [];
    const runner = createLifecycleHookRunner({
      hooks: { pre_tool: [{ type: "http", url: `${url}?token=abc123` }] },
      profile: "developer",
      sessionId: "s1",
      audit: (entry) => {
        audits.push(entry);
      },
      onLog: () => {},
    });
    const outcome = await runner.preTool({ id: "c1", name: "shell", input: {} });
    expect(outcome.blocked).toBe(false);
    expect(outcome.results[0]!.command).toBe(`POST ${url}?<redacted>`);
    expect(JSON.stringify(audits)).not.toContain("abc123");
    expect(audits[0]).toMatchObject({ transport: "http", url: `${url}?<redacted>`, outcome: "ok" });
  });

  it("respects tool matchers for http hooks", async () => {
    const { url, requests } = await startServer((_req, res) => {
      res.writeHead(200);
      res.end("{}");
    });
    const runner = createLifecycleHookRunner({
      hooks: { pre_tool: [{ type: "http", url, matcher: "^fs_write$" }] },
      profile: "developer",
      sessionId: "s1",
      onLog: () => {},
    });
    const skipped = await runner.preTool({ id: "c1", name: "shell", input: {} });
    expect(skipped.blocked).toBe(false);
    expect(requests).toHaveLength(0);
    const matched = await runner.preTool({ id: "c2", name: "fs_write", input: {} });
    expect(matched.blocked).toBe(false);
    expect(requests).toHaveLength(1);
  });
});
