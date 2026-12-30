import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SHELL_DEFAULT_TIMEOUT_MS,
  resolveShellTimeoutMs,
  shellTool,
} from "../shell.js";
import type { ToolContext } from "../registry.js";

function ctx(cwd: string): ToolContext {
  return {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    sessionId: "sess-shell-contract",
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
  } as ToolContext;
}

describe("shell timeout contract", () => {
  it("defaults to 600 s and honours explicit values without clamping down", () => {
    expect(SHELL_DEFAULT_TIMEOUT_MS).toBe(600_000);
    expect(shellTool.timeoutMs).toBe(600_000);
    expect(resolveShellTimeoutMs(undefined)).toEqual({ timeoutMs: 600_000, explicit: false });
    expect(resolveShellTimeoutMs(900_000)).toEqual({ timeoutMs: 900_000, explicit: true });
    expect(resolveShellTimeoutMs(1_200_000)).toEqual({ timeoutMs: 1_200_000, explicit: true });
    expect(resolveShellTimeoutMs(1_500)).toEqual({ timeoutMs: 1_500, explicit: true });
  });

  it("rejects non-finite and non-positive explicit timeouts", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1000" as unknown as number]) {
      const resolved = resolveShellTimeoutMs(bad);
      expect("error" in resolved, String(bad)).toBe(true);
    }
  });

  it("gives the executor a deadline above the explicit timeout", () => {
    expect(shellTool.resolveTimeoutMs?.({ command: "true" })).toBe(605_000);
    expect(shellTool.resolveTimeoutMs?.({ command: "true", timeoutMs: 900_000 })).toBe(905_000);
  });

  it("reports an invalid timeoutMs as a tool error without spawning", async () => {
    const result = await shellTool.execute(
      { command: "echo should-not-run", timeoutMs: 0 },
      ctx(process.cwd()),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("timeoutMs must be a positive finite number");
  });

  it.skipIf(process.platform === "win32")(
    "kills a command at an explicit timeout and names the timeout",
    async () => {
      const result = await shellTool.execute(
        { command: "sleep 5", timeoutMs: 1000 },
        ctx(process.cwd()),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("timeout after 1000ms");
      expect(result.metadata).toMatchObject({ timeoutMs: 1000, explicitTimeout: true, timedOut: true });
    },
    10_000,
  );
});

describe("shell semantic exit codes", () => {
  it.skipIf(process.platform === "win32")(
    "treats grep exit 1 as a result, not an error",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "dirgha-shell-semantic-"));
      try {
        writeFileSync(join(dir, "file.txt"), "alpha\nbeta\n", "utf8");
        const result = await shellTool.execute(
          { command: "grep zzz file.txt" },
          ctx(dir),
        );
        expect(result.isError).toBe(false);
        expect(result.content).toContain("exit=1 (No matches found)");
        expect(result.metadata).toMatchObject({ semanticExit: "No matches found" });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps a real command failure loud",
    async () => {
      const result = await shellTool.execute(
        { command: "node -e 'process.exit(1)'" },
        ctx(process.cwd()),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("exit=1");
      expect(result.metadata?.semanticExit).toBeUndefined();
    },
  );

  it.skipIf(process.platform === "win32")(
    "treats diff exit 1 as files differ, and exit 2 as an error",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "dirgha-shell-diff-"));
      try {
        writeFileSync(join(dir, "a.txt"), "one\n", "utf8");
        writeFileSync(join(dir, "b.txt"), "two\n", "utf8");
        const differ = await shellTool.execute({ command: "diff a.txt b.txt" }, ctx(dir));
        expect(differ.isError).toBe(false);
        expect(differ.content).toContain("Files differ");
        const missing = await shellTool.execute({ command: "diff a.txt nope.txt" }, ctx(dir));
        expect(missing.isError).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("shell cwd resolution", () => {
  it.skipIf(process.platform === "win32")(
    "resolves a relative cwd against the workspace instead of rejecting it",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "dirgha-shell-cwd-"));
      try {
        writeFileSync(join(dir, "hello.txt"), "hello-relative\n", "utf8");
        mkdirSync(join(dir, "sub"));
        writeFileSync(join(dir, "sub", "hello.txt"), "hello-relative\n", "utf8");
        const dot = await shellTool.execute(
          { command: "cat hello.txt", cwd: "." },
          ctx(dir),
        );
        expect(dot.isError).toBe(false);
        expect(dot.content).toContain("hello-relative");
        const nested = await shellTool.execute(
          { command: "cat hello.txt", cwd: "sub" },
          ctx(dir),
        );
        expect(nested.isError).toBe(false);
        expect(nested.content).toContain("hello-relative");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("still rejects a cwd that leaves the workspace", async () => {
    const result = await shellTool.execute(
      { command: "echo nope", cwd: ".." },
      ctx(process.cwd()),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("cwd escapes workspace");
  });
});
