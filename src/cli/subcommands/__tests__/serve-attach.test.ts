/**
 * `dirgha server` / `dirgha attach` — the shared control-plane service and its
 * client: a second `server` reuses the running service (single writer), and
 * `attach` follows a session's SSE events until `agent_end`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startControlPlaneServer, type ControlPlaneServer } from "../../../daemon/server.js";
import type { DaemonRequest, DaemonResponse, EventNotification } from "../../../daemon/protocol.js";
import { attachSubcommand, serverSubcommand, readServiceDescriptor } from "../server.js";

const servers: ControlPlaneServer[] = [];
let dirs: string[] = [];
let prevDescriptor: string | undefined;

function tempDescriptor(): string {
  return join(dirs[0]!, "serve.json");
}

beforeEach(() => {
  prevDescriptor = process.env.DIRGHA_SERVE_DESCRIPTOR;
  const dir = mkdtempSync(join(tmpdir(), "dirgha-serve-cmd-"));
  dirs.push(dir);
  process.env.DIRGHA_SERVE_DESCRIPTOR = join(dir, "serve.json");
});

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  if (prevDescriptor === undefined) delete process.env.DIRGHA_SERVE_DESCRIPTOR;
  else process.env.DIRGHA_SERVE_DESCRIPTOR = prevDescriptor;
});

function stubDispatch(): (req: DaemonRequest) => Promise<DaemonResponse> {
  return async (req) => ({ jsonrpc: "2.0", id: req.id, result: { ok: true } });
}

function captureStdout() {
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
  return { out, err, restore: () => { so.mockRestore(); se.mockRestore(); } };
}

async function waitFor(cond: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("dirgha serve / attach", () => {
  it("reuses the single running service instead of starting a second one", async () => {
    const server = await startControlPlaneServer({
      dispatch: stubDispatch(),
      descriptorPath: tempDescriptor(),
    });
    servers.push(server);
    const cap = captureStdout();
    try {
      const code = await serverSubcommand.run([], { cwd: dirs[0]! });
      expect(code).toBe(0);
      expect(cap.out.join("")).toContain("already running");
      expect(cap.out.join("")).toContain(server.url);
    } finally {
      cap.restore();
    }
    // The descriptor still points at the first service: no second writer started.
    expect(readServiceDescriptor()?.token).toBe(server.token);
  });

  it("attaches to a session's SSE event stream until agent_end", async () => {
    const listeners = new Set<(n: EventNotification) => void>();
    const server = await startControlPlaneServer({
      dispatch: stubDispatch(),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      descriptorPath: tempDescriptor(),
    });
    servers.push(server);
    const cap = captureStdout();
    try {
      const pending = attachSubcommand.run(["s1", "--json"], { cwd: dirs[0]! });
      await waitFor(() => listeners.size > 0, "attach to subscribe");
      for (const l of listeners) {
        l({ streamId: "st1", sessionId: "s1", event: { type: "text_delta", delta: "hello" } });
        l({ streamId: "st1", sessionId: "s1", event: { type: "agent_end", stopReason: "end_turn" } });
      }
      const code = await pending;
      expect(code).toBe(0);
      expect(cap.out.join("")).toContain('"delta":"hello"');
    } finally {
      cap.restore();
    }
  });

  it("attach fails cleanly when no service is running", async () => {
    const cap = captureStdout();
    try {
      const code = await attachSubcommand.run(["s1"], { cwd: dirs[0]! });
      expect(code).toBe(1);
      expect(cap.err.join("")).toContain("no running dirgha server");
    } finally {
      cap.restore();
    }
  });

  it("server refuses a non-loopback host", async () => {
    const cap = captureStdout();
    try {
      const code = await serverSubcommand.run(["--host", "0.0.0.0"], { cwd: dirs[0]! });
      expect(code).toBe(1);
      expect(cap.err.join("")).toMatch(/loopback/i);
    } finally {
      cap.restore();
    }
  });
});
