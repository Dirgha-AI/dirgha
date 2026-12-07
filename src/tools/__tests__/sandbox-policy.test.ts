/**
 * Sandbox-policy enforcement in the tool execution path.
 *
 * Covers the deployability contract for whole-process containment of
 * spawning tools (shell, git), with the platform sandbox MOCKED — a
 * recording adapter stands in for bwrap/Seatbelt, so no real sandboxed
 * process is ever spawned (this suite runs on a Windows host):
 *
 *   - enabled policy + available adapter  -> runs through the adapter,
 *     cwd writable, network denied by default, env passed verbatim;
 *   - enabled policy + no/unavailable/noop adapter -> REFUSED, the
 *     adapter is never called and the command never spawns directly
 *     (fail closed — `auto` used to fall back to unsandboxed);
 *   - network opens only on the explicit auto-mode opt-in; strict
 *     ignores the opt-in;
 *   - default (no policy anywhere) is unchanged: direct spawn, the
 *     sandbox adapter untouched;
 *   - the executor resolves policy from explicit options over
 *     DIRGHA_SANDBOX_MODE/DIRGHA_SANDBOX_NETWORK and stamps it (and only
 *     the intended env) onto the tool context.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { shellTool } from "../shell.js";
import { gitTool } from "../git.js";
import { createToolExecutor } from "../exec.js";
import {
  createToolRegistry,
  type SandboxMode,
  type SandboxPolicy,
  type Tool,
  type ToolContext,
} from "../registry.js";
import type {
  SandboxAdapter,
  SandboxExecOptions,
  SandboxResult,
} from "../../safety/sandbox/iface.js";

class RecordingSandbox implements SandboxAdapter {
  readonly platform = "linux-bwrap" as const;
  calls: SandboxExecOptions[] = [];
  available_returns = true;
  async available(): Promise<boolean> {
    return this.available_returns;
  }
  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    this.calls.push(opts);
    return {
      stdout: "OK\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      platform: "linux-bwrap",
    };
  }
}

const INTENDED_ENV = { PATH: "/usr/bin:/bin", MARKER: "only-this-env" };

/** Env with a resolvable PATH (plus Windows system roots) for the direct-spawn path. */
function hostEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
  for (const key of ["SystemRoot", "ComSpec", "windir", "TEMP", "TMP", "USERPROFILE", "HOME"]) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }
  return env;
}

function makeCtx(
  sandbox: SandboxAdapter | null,
  opts: {
    mode?: SandboxMode;
    policy?: SandboxPolicy;
    cwd?: string;
    env?: Record<string, string>;
  } = {},
): ToolContext {
  return {
    cwd: opts.cwd ?? "/some/cwd",
    env: opts.env ?? { ...INTENDED_ENV },
    sessionId: "sandbox-policy-test",
    signal: new AbortController().signal,
    sandbox,
    sandboxMode: opts.mode ?? opts.policy?.mode ?? "off",
    ...(opts.policy ? { sandboxPolicy: opts.policy } : {}),
  };
}

describe("shell tool — enabled policy runs through the sandbox", () => {
  it("auto + available adapter: sandboxed, network DENIED by default", async () => {
    const sb = new RecordingSandbox();
    const ctx = makeCtx(sb, { policy: { mode: "auto", networkAllowed: false } });
    const result = await shellTool.execute({ command: "echo OK" }, ctx);
    expect(result.isError).toBe(false);
    expect(sb.calls).toHaveLength(1);
    expect(sb.calls[0]!.networkAllowed).toBe(false);
    expect(sb.calls[0]!.writablePaths).toEqual(["/some/cwd"]);
    expect(result.content).toContain("[sandbox: linux-bwrap/auto]");
  });

  it("auto + network opt-in: networkAllowed is true", async () => {
    const sb = new RecordingSandbox();
    const ctx = makeCtx(sb, { policy: { mode: "auto", networkAllowed: true } });
    await shellTool.execute({ command: "npm ping" }, ctx);
    expect(sb.calls).toHaveLength(1);
    expect(sb.calls[0]!.networkAllowed).toBe(true);
  });

  it("strict ignores the network opt-in: still denied", async () => {
    const sb = new RecordingSandbox();
    const ctx = makeCtx(sb, {
      policy: { mode: "strict", networkAllowed: true },
    });
    await shellTool.execute({ command: "curl https://example.com" }, ctx);
    expect(sb.calls).toHaveLength(1);
    expect(sb.calls[0]!.networkAllowed).toBe(false);
  });

  it("legacy ctx (sandboxMode only, no policy): auto still sandboxes with network denied", async () => {
    const sb = new RecordingSandbox();
    const ctx = makeCtx(sb, { mode: "auto" });
    await shellTool.execute({ command: "echo OK" }, ctx);
    expect(sb.calls).toHaveLength(1);
    expect(sb.calls[0]!.networkAllowed).toBe(false);
  });

  it("sandboxed command receives exactly the intended env — nothing from process.env leaks in", async () => {
    const sb = new RecordingSandbox();
    const secretKey = "DIRGHA_TEST_ONLY_SECRET";
    process.env[secretKey] = "must-not-reach-the-child";
    try {
      const ctx = makeCtx(sb, {
        policy: { mode: "auto", networkAllowed: false },
      });
      await shellTool.execute({ command: "echo OK" }, ctx);
      expect(sb.calls).toHaveLength(1);
      expect(sb.calls[0]!.env).toEqual(INTENDED_ENV);
      expect(sb.calls[0]!.env).not.toHaveProperty(secretKey);
    } finally {
      delete process.env[secretKey];
    }
  });
});

describe("shell tool — enabled policy fails closed", () => {
  it("auto + null adapter: refused, never spawned directly", async () => {
    const ctx = makeCtx(null, {
      policy: { mode: "auto", networkAllowed: false },
      cwd: process.cwd(),
    });
    const result = await shellTool.execute({ command: "echo OK" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Sandbox mode refused execution");
    expect(result.content).toContain('"auto"');
    // A direct spawn of `echo OK` would have succeeded and returned OK;
    // a refusal proves the unsandboxed path was not taken.
    expect(result.content).not.toContain("OK");
  });

  it("auto + adapter reporting unavailable: refused, adapter never called", async () => {
    const sb = new RecordingSandbox();
    sb.available_returns = false;
    const ctx = makeCtx(sb, {
      policy: { mode: "auto", networkAllowed: false },
      cwd: process.cwd(),
    });
    const result = await shellTool.execute({ command: "echo OK" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Sandbox mode refused execution");
    expect(result.content).toContain("linux-bwrap");
    expect(sb.calls).toHaveLength(0);
  });

  it("auto + noop adapter: refused even though noop reports available", async () => {
    const calls: SandboxExecOptions[] = [];
    const noopLike: SandboxAdapter = {
      platform: "noop",
      available: async () => true,
      exec: async (opts) => {
        calls.push(opts);
        return {
          stdout: "",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          platform: "noop",
        };
      },
    };
    const ctx = makeCtx(noopLike, {
      policy: { mode: "auto", networkAllowed: false },
      cwd: process.cwd(),
    });
    const result = await shellTool.execute({ command: "echo OK" }, ctx);
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("strict + windows adapter (no containment helper): refused, clear message", async () => {
    const calls: SandboxExecOptions[] = [];
    const windowsLike: SandboxAdapter = {
      platform: "windows",
      available: async () => false,
      exec: async (opts) => {
        calls.push(opts);
        return {
          stdout: "",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          platform: "windows",
        };
      },
    };
    const ctx = makeCtx(windowsLike, {
      policy: { mode: "strict", networkAllowed: false },
      cwd: process.cwd(),
    });
    const result = await shellTool.execute({ command: "echo OK" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Strict sandbox mode refused execution");
    expect(result.content).toContain("windows");
    expect(calls).toHaveLength(0);
  });
});

describe("shell tool — default off is unchanged", () => {
  it("no policy + no mode (legacy ctx shape): direct spawn, adapter untouched", async () => {
    const sb = new RecordingSandbox();
    const ctx = makeCtx(sb, { cwd: process.cwd(), env: hostEnv() });
    const result = await shellTool.execute({ command: "echo OK" }, ctx);
    expect(sb.calls).toHaveLength(0);
    expect(result.isError).toBe(false);
    expect(result.content).toContain("OK");
  });

  it("explicit off policy bypasses an available adapter", async () => {
    const sb = new RecordingSandbox();
    const ctx = makeCtx(sb, {
      policy: { mode: "off", networkAllowed: false },
      cwd: process.cwd(),
      env: hostEnv(),
    });
    const result = await shellTool.execute({ command: "echo OK" }, ctx);
    expect(sb.calls).toHaveLength(0);
    expect(result.isError).toBe(false);
  });
});

describe("git tool — sandbox policy applies", () => {
  it("auto + available adapter: git runs sandboxed, network denied", async () => {
    const sb = new RecordingSandbox();
    const ctx = makeCtx(sb, { policy: { mode: "auto", networkAllowed: false } });
    const result = await gitTool.execute({ op: "status" }, ctx);
    expect(result.isError).toBe(false);
    expect(sb.calls).toHaveLength(1);
    expect(sb.calls[0]!.command[0]).toBe("git");
    expect(sb.calls[0]!.command).toContain("status");
    expect(sb.calls[0]!.networkAllowed).toBe(false);
    expect(sb.calls[0]!.env).toEqual(INTENDED_ENV);
  });

  it("auto + unavailable adapter: refused, git never spawned", async () => {
    const sb = new RecordingSandbox();
    sb.available_returns = false;
    const ctx = makeCtx(sb, {
      policy: { mode: "auto", networkAllowed: false },
    });
    const result = await gitTool.execute({ op: "status" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Sandbox mode refused execution");
    expect(sb.calls).toHaveLength(0);
  });

  it("strict + null adapter: refused", async () => {
    const ctx = makeCtx(null, {
      policy: { mode: "strict", networkAllowed: false },
    });
    const result = await gitTool.execute({ op: "log" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Strict sandbox mode refused execution");
  });
});

describe("tool executor — policy resolution and context stamping", () => {
  let savedMode: string | undefined;
  let savedNetwork: string | undefined;

  beforeEach(() => {
    savedMode = process.env.DIRGHA_SANDBOX_MODE;
    savedNetwork = process.env.DIRGHA_SANDBOX_NETWORK;
    delete process.env.DIRGHA_SANDBOX_MODE;
    delete process.env.DIRGHA_SANDBOX_NETWORK;
  });

  afterEach(() => {
    if (savedMode === undefined) delete process.env.DIRGHA_SANDBOX_MODE;
    else process.env.DIRGHA_SANDBOX_MODE = savedMode;
    if (savedNetwork === undefined) delete process.env.DIRGHA_SANDBOX_NETWORK;
    else process.env.DIRGHA_SANDBOX_NETWORK = savedNetwork;
  });

  function capturingTool(): { tool: Tool; seen: ToolContext[] } {
    const seen: ToolContext[] = [];
    const tool: Tool = {
      name: "probe",
      description: "captures its context",
      inputSchema: { type: "object", properties: {} },
      execute: async (_input: unknown, ctx: ToolContext) => {
        seen.push(ctx);
        return { content: "ok", isError: false };
      },
    };
    return { tool, seen };
  }

  async function runProbe(
    executorOpts: { sandboxMode?: SandboxMode; sandboxPolicy?: SandboxPolicy } = {},
  ) {
    const { tool, seen } = capturingTool();
    const executor = createToolExecutor({
      registry: createToolRegistry([tool]),
      cwd: "/some/cwd",
      sessionId: "sandbox-policy-executor-test",
      env: { ...INTENDED_ENV },
      ...executorOpts,
    });
    const result = await executor.execute(
      { id: "call-1", name: "probe", input: {} } as never,
      new AbortController().signal,
    );
    expect(result.isError).toBeFalsy();
    expect(seen).toHaveLength(1);
    return seen[0]!;
  }

  it("defaults: policy off, network denied, env exactly as injected", async () => {
    const ctx = await runProbe({});
    expect(ctx.sandboxPolicy).toEqual({ mode: "off", networkAllowed: false });
    expect(ctx.sandboxMode).toBe("off");
    expect(ctx.env).toEqual(INTENDED_ENV);
  });

  it("explicit sandboxPolicy is stamped (and normalised: strict denies network)", async () => {
    const ctx = await runProbe({
      sandboxPolicy: { mode: "strict", networkAllowed: true },
    });
    expect(ctx.sandboxPolicy).toEqual({ mode: "strict", networkAllowed: false });
    expect(ctx.sandboxMode).toBe("strict");
  });

  it("explicit sandboxMode auto + env network allow: opt-in honoured", async () => {
    process.env.DIRGHA_SANDBOX_NETWORK = "allow";
    const ctx = await runProbe({ sandboxMode: "auto" });
    expect(ctx.sandboxPolicy).toEqual({ mode: "auto", networkAllowed: true });
  });

  it("env layer applies when no explicit option is given; strict still denies network", async () => {
    process.env.DIRGHA_SANDBOX_MODE = "strict";
    process.env.DIRGHA_SANDBOX_NETWORK = "allow";
    const ctx = await runProbe({});
    expect(ctx.sandboxPolicy).toEqual({ mode: "strict", networkAllowed: false });
    expect(ctx.sandboxMode).toBe("strict");
  });

  it("explicit mode beats the env mode", async () => {
    process.env.DIRGHA_SANDBOX_MODE = "strict";
    const ctx = await runProbe({ sandboxMode: "off" });
    expect(ctx.sandboxPolicy).toEqual({ mode: "off", networkAllowed: false });
  });
});
