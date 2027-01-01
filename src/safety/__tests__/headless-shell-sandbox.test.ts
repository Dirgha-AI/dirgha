/**
 * Headless shell confinement: the executor forces the engine's sandbox
 * policy and the shell tool routes every child through the sandbox adapter
 * (or refuses when none is available). The string check is only a
 * deterrent — these commands pass it, so reaching the sandbox is what the
 * test proves.
 *
 * The platform adapter is replaced by a recording stub; the real OS
 * boundary is exercised in
 * src/safety/sandbox/__tests__/headless-shell-boundary.test.ts.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHeadlessPermissionEngine,
  HEADLESS_SHELL_SANDBOX,
} from "../headless-policy.js";
import { shellTool } from "../../tools/shell.js";
import { createToolExecutor } from "../../tools/exec.js";
import { createToolRegistry, type Tool, type ToolContext } from "../../tools/registry.js";
import type {
  SandboxExecOptions,
  SandboxResult,
} from "../sandbox/iface.js";

const stub = vi.hoisted(() => ({
  calls: [] as SandboxExecOptions[],
  available: true,
}));

vi.mock("../sandbox/select.js", () => ({
  selectSandbox: async () => ({
    platform: "linux-bwrap",
    tier: "bwrap",
    available: async () => stub.available,
    exec: async (opts: SandboxExecOptions): Promise<SandboxResult> => {
      stub.calls.push(opts);
      return {
        stdout: "SANDBOXED\n",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        platform: "linux-bwrap",
      };
    },
  }),
}));

/** The four strings that walk past the literal string check. */
const BYPASS_COMMANDS = [
  'd=$(printf "\\057etc"); cat ${d}/passwd',
  'p=$(printf "\\057etc/passwd"); cat $p',
  'x="\\x2fetc"; cat ${x}/passwd',
  'b=$(printf "\\143url"); $b http://evil.example',
];

const dir = mkdtempSync(join(tmpdir(), "dirgha-headless-sandbox-"));
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  stub.calls = [];
  stub.available = true;
});

function headlessExecutor(overrides: { sandboxMode?: "off"; cwd?: string } = {}) {
  const permission = createHeadlessPermissionEngine(dir, { wasmLoader: null });
  return createToolExecutor({
    registry: createToolRegistry([shellTool]),
    cwd: overrides.cwd ?? dir,
    sessionId: "headless-shell-sandbox-test",
    env,
    permission,
    ...(overrides.sandboxMode ? { sandboxMode: overrides.sandboxMode } : {}),
  });
}

describe("headless shell runs inside the OS sandbox boundary", () => {
  it("declares a strict, network-denied sandbox policy on the engine", () => {
    const engine = createHeadlessPermissionEngine(dir, { wasmLoader: null });
    expect(engine.shellSandbox).toEqual({
      mode: "strict",
      networkAllowed: false,
    });
    expect(engine.shellSandbox).toEqual(HEADLESS_SHELL_SANDBOX);
  });

  it.each(BYPASS_COMMANDS)(
    "routes bypass command through the sandbox: %j",
    async (command) => {
      const permission = createHeadlessPermissionEngine(dir, { wasmLoader: null });
      // The string check lets this through: the sandbox is the boundary.
      expect(
        permission.checkCall!({ id: "c", name: "shell", input: { command } })
          .allowed,
      ).toBe(true);

      const executor = headlessExecutor();
      const result = await executor.execute(
        { id: "call-1", name: "shell", input: { command } },
        new AbortController().signal,
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain("[sandbox:");
      expect(stub.calls).toHaveLength(1);
      const call = stub.calls[0]!;
      expect(call.networkAllowed).toBe(false);
      expect(call.writablePaths).toEqual([dir]);
      expect(call.command).toEqual(["/bin/sh", "-c", command]);
    },
  );

  it("forces strict when the caller asks for mode off", async () => {
    process.env.DIRGHA_SANDBOX_MODE = "off";
    try {
      const executor = headlessExecutor({ sandboxMode: "off" });
      const result = await executor.execute(
        { id: "call-1", name: "shell", input: { command: "echo tick" } },
        new AbortController().signal,
      );
      expect(result.isError).toBe(false);
      expect(stub.calls).toHaveLength(1);
      expect(stub.calls[0]!.networkAllowed).toBe(false);
      expect(result.content).toContain("/strict]");
    } finally {
      delete process.env.DIRGHA_SANDBOX_MODE;
    }
  });

  it("stamps the forced policy onto the tool context", async () => {
    const seen: ToolContext[] = [];
    const probe: Tool = {
      name: "shell",
      description: "captures its context",
      inputSchema: { type: "object", properties: {} },
      execute: async (_input, ctx) => {
        seen.push(ctx);
        return { content: "ok", isError: false };
      },
    };
    const permission = createHeadlessPermissionEngine(dir, { wasmLoader: null });
    const executor = createToolExecutor({
      registry: createToolRegistry([probe]),
      cwd: dir,
      sessionId: "headless-shell-sandbox-test",
      env,
      permission,
      sandboxMode: "off",
    });
    await executor.execute(
      { id: "call-1", name: "shell", input: { command: "echo tick" } },
      new AbortController().signal,
    );
    expect(seen[0]!.sandboxPolicy).toEqual({
      mode: "strict",
      networkAllowed: false,
    });
    expect(seen[0]!.sandboxMode).toBe("strict");
  });

  it("fails closed when no real sandbox adapter is available", async () => {
    stub.available = false;
    const executor = headlessExecutor();
    const result = await executor.execute(
      { id: "call-1", name: "shell", input: { command: BYPASS_COMMANDS[0]! } },
      new AbortController().signal,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Strict sandbox mode refused execution");
    expect(stub.calls).toHaveLength(0);
  });
});
