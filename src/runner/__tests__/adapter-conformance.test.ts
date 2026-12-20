/**
 * Adapter conformance suite, run against the in-process and sandbox
 * adapters: descriptor shape, stdout/stderr/exit mapping, env/cwd
 * propagation, abort and timeout. Real short-lived children are used
 * (the suite is Linux/POSIX-friendly); nothing touches the network.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NoopSandbox } from "../../safety/sandbox/noop.js";
import type { SandboxAdapter as PlatformSandbox, SandboxExecOptions, SandboxResult } from "../../safety/sandbox/iface.js";
import { InProcessAdapter } from "../in-process-adapter.js";
import { SandboxAdapter, SandboxUnavailableError } from "../sandbox-adapter.js";
import type { AdapterContext, AdapterJob, RunnerAdapter } from "../iface.js";

const tmpDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-conformance-"));
  tmpDirs.push(dir);
  return realpathSync(dir);
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  MARKER: "marker-value",
};

function job(overrides: Partial<AdapterJob> = {}): AdapterJob {
  return {
    runId: "run_conf",
    runKey: "key_conf",
    attempt: 1,
    command: ["/bin/sh", "-c", "printf out; printf err >&2; exit 0"],
    cwd: tempDir(),
    env: ENV,
    timeoutMs: 5_000,
    checkpoint: undefined,
    writablePaths: [],
    readOnlyPaths: [],
    networkAllowed: false,
    ...overrides,
  };
}

function context(signal = new AbortController().signal): AdapterContext & {
  output: { stream: string; text: string }[];
} {
  const output: { stream: string; text: string }[] = [];
  return {
    signal,
    output,
    onOutput: (chunk) => output.push(chunk),
    checkpoint: async () => undefined,
    waitForSignal: async () => {
      throw new Error("waitForSignal not used by exec adapters");
    },
    outbox: async <T,>(_key: string, effect: () => Promise<T>): Promise<T> => effect(),
  };
}

function runAdapterConformance(name: string, make: () => RunnerAdapter): void {
  describe(`adapter conformance: ${name}`, () => {
    it("exposes a complete capability descriptor", () => {
      const caps = make().capabilities();
      expect(caps.adapter).toBeTypeOf("string");
      expect(caps.adapter.length).toBeGreaterThan(0);
      expect(["none", "process", "sandbox"]).toContain(caps.isolationTier);
      expect(caps.platform).toBeTypeOf("string");
      for (const field of [
        "streaming",
        "cancel",
        "durable",
        "fileMaterialization",
        "worktreeMaterialization",
        "snapshot",
        "secrets",
      ] as const) {
        expect(typeof caps[field], field).toBe("boolean");
      }
      expect(["deny", "allow", "policy"]).toContain(caps.network);
      expect(caps.maxConcurrency === null || Number.isInteger(caps.maxConcurrency)).toBe(true);
    });

    it("maps stdout, stderr and exit code", async () => {
      const adapter = make();
      const ctx = context();
      const result = await adapter.execute(job(), ctx);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("out");
      expect(result.stderr).toBe("err");
      expect(ctx.output.map((chunk) => chunk.stream)).toEqual(["stdout", "stderr"]);
    });

    it("reports a non-zero exit code", async () => {
      const adapter = make();
      const result = await adapter.execute(
        job({ command: ["/bin/sh", "-c", "exit 7"] }),
        context(),
      );
      expect(result.exitCode).toBe(7);
    });

    it("passes env and cwd verbatim", async () => {
      const adapter = make();
      const cwd = tempDir();
      const result = await adapter.execute(
        job({
          cwd,
          command: ["/bin/sh", "-c", 'printf "%s|%s" "$MARKER" "$(pwd)"'],
        }),
        context(),
      );
      expect(result.stdout).toBe(`marker-value|${cwd}`);
    });

    it("abort terminates promptly", async () => {
      const adapter = make();
      const controller = new AbortController();
      const started = Date.now();
      setTimeout(() => controller.abort(), 25);
      const result = await adapter.execute(
        job({ command: ["/bin/sh", "-c", "sleep 5"], timeoutMs: 10_000 }),
        context(controller.signal),
      );
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(result.exitCode).not.toBe(0);
    });

    it("timeout is reported as timedOut", async () => {
      const adapter = make();
      const result = await adapter.execute(
        job({ command: ["/bin/sh", "-c", "sleep 5"], timeoutMs: 50 }),
        context(),
      );
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).not.toBe(0);
    });
  });
}

runAdapterConformance("in-process", () => new InProcessAdapter());

runAdapterConformance(
  "sandbox (policy off, noop)",
  () =>
    new SandboxAdapter({
      adapter: new NoopSandbox(),
      policy: { mode: "off", networkAllowed: false },
    }),
);

// ── Sandbox-specific fail-closed behaviour ────────────────────────

class RecordingSandbox implements PlatformSandbox {
  readonly platform = "linux-bwrap" as const;
  calls: SandboxExecOptions[] = [];
  availableValue = true;

  async available(): Promise<boolean> {
    return this.availableValue;
  }

  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    this.calls.push(opts);
    return {
      stdout: "sandboxed",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      platform: "linux-bwrap",
    };
  }
}

describe("sandbox adapter fail-closed", () => {
  it("refuses an enabled policy with no adapter and never execs", async () => {
    const adapter = new SandboxAdapter({ adapter: null, policy: { mode: "auto" } });
    await expect(adapter.execute(job(), context())).rejects.toBeInstanceOf(
      SandboxUnavailableError,
    );
    expect(adapter.capabilities().isolationTier).toBe("none");
    expect(adapter.capabilities().network).toBe("deny");
  });

  it("refuses a noop adapter under an enabled policy", async () => {
    const adapter = new SandboxAdapter({
      adapter: new NoopSandbox(),
      policy: { mode: "auto" },
    });
    await expect(adapter.execute(job(), context())).rejects.toThrow(/refused execution/);
  });

  it("denies network by default and passes command/cwd/writable paths through", async () => {
    const sandbox = new RecordingSandbox();
    const adapter = new SandboxAdapter({ adapter: sandbox, policy: { mode: "auto" } });
    const ctx = context();
    const result = await adapter.execute(
      job({ command: ["/bin/sh", "-c", "echo hi"], writablePaths: ["/tmp/ws"] }),
      ctx,
    );
    expect(result.exitCode).toBe(0);
    expect(sandbox.calls).toHaveLength(1);
    expect(sandbox.calls[0].command).toEqual(["/bin/sh", "-c", "echo hi"]);
    expect(sandbox.calls[0].networkAllowed).toBe(false);
    expect(sandbox.calls[0].writablePaths).toEqual(["/tmp/ws"]);
    expect(adapter.capabilities().isolationTier).toBe("sandbox");
    expect(adapter.capabilities().network).toBe("deny");
  });

  it("opens network only on an explicit auto-mode opt-in", async () => {
    const sandbox = new RecordingSandbox();
    const adapter = new SandboxAdapter({
      adapter: sandbox,
      policy: { mode: "auto", networkAllowed: true },
    });
    await adapter.execute(job(), context());
    expect(sandbox.calls[0].networkAllowed).toBe(true);
    expect(adapter.capabilities().network).toBe("allow");
  });

  it("strict mode ignores the network opt-in", async () => {
    const sandbox = new RecordingSandbox();
    const adapter = new SandboxAdapter({
      adapter: sandbox,
      policy: { mode: "strict", networkAllowed: true },
    });
    await adapter.execute(job(), context());
    expect(sandbox.calls[0].networkAllowed).toBe(false);
  });
});
