import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startControlPlaneServer, type ControlPlaneServer } from "../../daemon/server.js";
import type { DaemonRequest, DaemonResponse, EventNotification } from "../../daemon/protocol.js";
import { resolveAttachTarget, runAttached } from "../run-attach.js";
import { runSubcommand } from "../subcommands/run.js";

const servers: ControlPlaneServer[] = [];
const dirs: string[] = [];
let prevDescriptor: string | undefined;

beforeEach(() => {
  prevDescriptor = process.env.DIRGHA_SERVE_DESCRIPTOR;
  const dir = mkdtempSync(join(tmpdir(), "dirgha-run-attach-"));
  dirs.push(dir);
  process.env.DIRGHA_SERVE_DESCRIPTOR = join(dir, "serve.json");
});

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  if (prevDescriptor === undefined) delete process.env.DIRGHA_SERVE_DESCRIPTOR;
  else process.env.DIRGHA_SERVE_DESCRIPTOR = prevDescriptor;
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    out: () => out.join(""),
    err: () => err.join(""),
    restore: () => {
      so.mockRestore();
      se.mockRestore();
    },
  };
}

async function waitFor(cond: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function startFakePlane(): Promise<{ server: ControlPlaneServer; listeners: Set<(n: EventNotification) => void> }> {
  const listeners = new Set<(n: EventNotification) => void>();
  return startControlPlaneServer({
    dispatch: async (req: DaemonRequest): Promise<DaemonResponse> => {
      if (req.method === "session.start") {
        return { jsonrpc: "2.0", id: req.id, result: { sessionId: "sess-1" } };
      }
      if (req.method === "prompt.submit") {
        const deadline = Date.now() + 2000;
        while (listeners.size === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5));
        }
        for (const listener of listeners) {
          listener({
            streamId: "st1",
            sessionId: "sess-1",
            event: { type: "text_delta", delta: "hello from server" },
          } as EventNotification);
          listener({
            streamId: "st1",
            sessionId: "sess-1",
            event: { type: "agent_end", stopReason: "end_turn" },
          } as EventNotification);
        }
        return { jsonrpc: "2.0", id: req.id, result: { streamId: "st1" } };
      }
      return { jsonrpc: "2.0", id: req.id, result: {} };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    descriptorPath: process.env.DIRGHA_SERVE_DESCRIPTOR!,
  }).then((server) => ({ server, listeners }));
}

describe("dirgha run --attach", () => {
  it("resolves --attach, --port, and flags errors", () => {
    expect(resolveAttachTarget({ attach: "http://127.0.0.1:4096" }).target?.url).toBe("http://127.0.0.1:4096");
    expect(resolveAttachTarget({ attach: "localhost:4096" }).target?.url).toBe("http://localhost:4096");
    expect(resolveAttachTarget({ port: "4096" }).target?.url).toBe("http://127.0.0.1:4096");
    expect(resolveAttachTarget({ attach: "localhost", port: "5000" }).target?.url).toBe("http://localhost:5000");
    expect(resolveAttachTarget({ attach: "x", port: "abc" }).error).toBe(
      "--port must be an integer between 1 and 65535",
    );
    expect(resolveAttachTarget({ attach: "x", username: "alice" }).error).toBe(
      "--username and --password must be given together",
    );
    expect(resolveAttachTarget({}).error).toBe("no attach target");
  });

  it("submits the prompt to a running control plane and streams the reply", async () => {
    const { server } = await startFakePlane();
    servers.push(server);
    const cap = capture();
    try {
      const result = await runAttached({
        target: { url: server.url, token: server.token },
        prompt: "say hi",
        format: "text",
      });
      expect(result.code).toBe(0);
      expect(result.sessionId).toBe("sess-1");
      expect(result.text).toBe("hello from server");
      expect(cap.out()).toContain("hello from server");
    } finally {
      cap.restore();
    }
  });

  it("rejects wrong credentials with a non-zero exit and no traceback", async () => {
    const { server } = await startFakePlane();
    servers.push(server);
    const cap = capture();
    try {
      const result = await runAttached({
        target: { url: server.url, token: "wrong-token" },
        prompt: "hi",
        format: "text",
      });
      expect(result.code).toBe(3);
      expect(result.error).toContain("401");
    } finally {
      cap.restore();
    }
  });

  it("returns exit 2 from the run subcommand when no credentials are available", async () => {
    const cap = capture();
    try {
      const code = await runSubcommand.run(["hi", "--attach", "http://127.0.0.1:1"], { cwd: dirs[0]! });
      expect(code).toBe(2);
      expect(cap.err()).toContain("credentials");
    } finally {
      cap.restore();
    }
  });

  it("lists --attach in the run usage text", async () => {
    const cap = capture();
    try {
      const code = await runSubcommand.run(["--help"], { cwd: dirs[0]! });
      expect(code).toBe(0);
      expect(cap.out()).toContain("--attach <url|host:port>");
    } finally {
      cap.restore();
    }
  });
});
