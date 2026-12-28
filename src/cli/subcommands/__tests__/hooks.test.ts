import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHooks } from "../hooks.js";

const savedHome = process.env.HOME;
let home: string;
let cwd: string;
const servers: Array<ReturnType<typeof createServer>> = [];

async function startServer(handler: (body: string, res: ServerResponse) => void): Promise<{
  url: string;
  requests: Array<{ headers: Record<string, unknown>; body: string }>;
}> {
  const requests: Array<{ headers: Record<string, unknown>; body: string }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      requests.push({ headers: req.headers as Record<string, unknown>, body });
      handler(body, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}/hook`, requests };
}

function capture(): { out: string[]; err: string[]; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    out,
    err,
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

async function writeUserConfig(hooks: Record<string, unknown>): Promise<void> {
  await mkdir(join(home, ".dirgha"), { recursive: true });
  await writeFile(join(home, ".dirgha", "config.json"), JSON.stringify({ hooks }), "utf8");
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dirgha-hooks-cli-home-"));
  cwd = await mkdtemp(join(tmpdir(), "dirgha-hooks-cli-cwd-"));
  process.env.HOME = home;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

afterAll(async () => {
  process.env.HOME = savedHome;
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

describe("dirgha hooks CLI", () => {
  it("lists command and http hooks with secrets and query strings hidden", async () => {
    await writeUserConfig({
      pre_tool: [
        { command: "node ./guard.mjs", matcher: "^shell$", timeout: 2000 },
        {
          type: "http",
          url: "https://hooks.example.com/dirgha?token=abc123",
          headers: { Authorization: "Bearer secret-token" },
          secret: "signing-secret",
        },
      ],
    });
    const cap = capture();
    try {
      const code = await runHooks(["list", "--json"], { cwd });
      expect(code).toBe(0);
      const text = cap.out.join("");
      expect(text).not.toContain("abc123");
      expect(text).not.toContain("secret-token");
      expect(text).not.toContain("signing-secret");
      const parsed = JSON.parse(text) as {
        hooks: Array<Record<string, unknown>>;
        events: string[];
      };
      expect(parsed.hooks).toHaveLength(2);
      expect(parsed.hooks[0]).toMatchObject({
        event: "pre_tool",
        transport: "command",
        target: "node ./guard.mjs",
        matcher: "^shell$",
        timeoutMs: 2000,
      });
      expect(parsed.hooks[1]).toMatchObject({
        event: "pre_tool",
        transport: "http",
        target: "https://hooks.example.com/dirgha?<redacted>",
        headerNames: ["Authorization"],
        signed: true,
      });
      expect(parsed.events).toContain("pre_tool");
    } finally {
      cap.restore();
    }
  });

  it("dry-runs an http hook without sending and redacts credentials", async () => {
    const { url, requests } = await startServer((_body, res) => {
      res.writeHead(200);
      res.end("{}");
    });
    await writeUserConfig({
      pre_tool: [
        {
          type: "http",
          url: `${url}?token=abc123`,
          headers: { Authorization: "Bearer secret-token", "X-Trace": "t-1" },
          secret: "signing-secret",
        },
      ],
    });
    const cap = capture();
    try {
      const code = await runHooks(["test", "pre_tool", "--dry-run", "--json"], { cwd });
      expect(code).toBe(0);
      expect(requests).toHaveLength(0);
      const text = cap.out.join("");
      expect(text).not.toContain("secret-token");
      expect(text).not.toContain("signing-secret");
      expect(text).not.toContain("abc123");
      const parsed = JSON.parse(text) as {
        dryRun: boolean;
        hooks: Array<{ transport: string; request: { method: string; url: string; headers: Record<string, string>; body: string } }>;
      };
      expect(parsed.dryRun).toBe(true);
      expect(parsed.hooks[0]!.request.method).toBe("POST");
      expect(parsed.hooks[0]!.request.url).toBe(`${url}?<redacted>`);
      expect(parsed.hooks[0]!.request.headers.authorization).toBe("<redacted>");
      expect(parsed.hooks[0]!.request.headers["x-dirgha-signature"]).toBe("<redacted>");
      expect(parsed.hooks[0]!.request.headers["x-trace"]).toBe("t-1");
      expect(JSON.parse(parsed.hooks[0]!.request.body)).toMatchObject({
        event: "pre_tool",
        hookEvent: "pre_tool",
      });
    } finally {
      cap.restore();
    }
  });

  it("runs an http hook, passes the payload and tool name, and exits 0 on 2xx", async () => {
    const { url, requests } = await startServer((_body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await writeUserConfig({
      pre_tool: [{ type: "http", url, matcher: "^fs_write$" }],
    });
    const cap = capture();
    try {
      const code = await runHooks(
        ["test", "pre_tool", "--tool=fs_write", '--payload={"ticket":"SANC-355"}', "--json"],
        { cwd },
      );
      expect(code).toBe(0);
      expect(requests).toHaveLength(1);
      const body = JSON.parse(requests[0]!.body) as Record<string, unknown>;
      expect(body).toMatchObject({
        event: "pre_tool",
        hookEvent: "pre_tool",
        ticket: "SANC-355",
        call: { id: "hook-test", name: "fs_write" },
      });
      const parsed = JSON.parse(cap.out.join("")) as { ok: boolean; blocked: boolean; results: unknown[] };
      expect(parsed.ok).toBe(true);
      expect(parsed.blocked).toBe(false);
      expect(parsed.results).toHaveLength(1);
    } finally {
      cap.restore();
    }
  });

  it("exits 1 and reports blocked when a fail-closed http hook returns 500", async () => {
    const { url } = await startServer((_body, res) => {
      res.writeHead(500);
      res.end("downstream failed");
    });
    await writeUserConfig({ pre_tool: [{ type: "http", url }] });
    const cap = capture();
    try {
      const code = await runHooks(["test", "pre_tool"], { cwd });
      expect(code).toBe(1);
      const text = cap.out.join("");
      expect(text).toContain("[failed]");
      expect(text).toContain("HTTP 500");
      expect(text).toContain("Blocked:");
    } finally {
      cap.restore();
    }
  });

  it("redacts the query token in live JSON output and exits 1 on a veto", async () => {
    const { url } = await startServer((_body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ block: true, reason: "no writes today" }));
    });
    await writeUserConfig({ pre_tool: [{ type: "http", url: `${url}?token=abc123` }] });
    const cap = capture();
    try {
      const code = await runHooks(["test", "pre_tool", "--json"], { cwd });
      expect(code).toBe(1);
      const text = cap.out.join("");
      expect(text).not.toContain("abc123");
      const parsed = JSON.parse(text) as {
        ok: boolean;
        blocked: boolean;
        reason: string;
        results: Array<{ command: string; block?: { reason: string } }>;
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.blocked).toBe(true);
      expect(parsed.reason).toBe("no writes today");
      expect(parsed.results[0]!.command).toBe(`POST ${url}?<redacted>`);
      expect(parsed.results[0]!.block).toEqual({ reason: "no writes today" });
    } finally {
      cap.restore();
    }
  });

  it("rejects unknown events and invalid payloads with exit 2", async () => {
    const cap = capture();
    try {
      expect(await runHooks(["test", "nope"], { cwd })).toBe(2);
      expect(await runHooks(["test", "pre_tool", "--payload=not-json"], { cwd })).toBe(2);
      expect(await runHooks(["test", "pre_tool", "--payload=[1,2]"], { cwd })).toBe(2);
      expect(await runHooks(["bogus"], { cwd })).toBe(2);
      expect(cap.err.join("")).toContain("unknown hook event");
    } finally {
      cap.restore();
    }
  });

  it("accepts legacy event aliases and reports no hooks cleanly", async () => {
    await writeUserConfig({});
    const cap = capture();
    try {
      const code = await runHooks(["test", "before_tool_call", "--dry-run"], { cwd });
      expect(code).toBe(0);
      expect(cap.out.join("")).toContain("No hooks configured for pre_tool");
    } finally {
      cap.restore();
    }
  });
});
