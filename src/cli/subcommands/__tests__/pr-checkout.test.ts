import { afterEach, describe, expect, it, vi } from "vitest";
import { createPrSubcommand } from "../pr.js";
import type { CommandResult } from "../../../git/runner.js";

const INFO = JSON.stringify({
  number: 123,
  title: "Add session sidebar",
  headRefName: "feat/session-sidebar",
  url: "https://example.test/pr/123",
  state: "OPEN",
});

function ghStub(overrides: Partial<Record<string, CommandResult>> = {}) {
  const calls: string[][] = [];
  const runner = async (args: string[]): Promise<CommandResult> => {
    calls.push(args);
    const key = args.slice(0, 3).join(" ");
    if (overrides[key]) return overrides[key]!;
    if (args[0] === "pr" && args[1] === "view") {
      return { exitCode: 0, stdout: INFO, stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "checkout") {
      return { exitCode: 0, stdout: "Switched to branch 'feat/session-sidebar'\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { runner, calls };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => {
    out.push(String(c));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => {
    err.push(String(c));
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dirgha pr <number>", () => {
  it("documents the bare-number form in pr --help", async () => {
    const cap = capture();
    try {
      const code = await createPrSubcommand().run(["--help"], { cwd: process.cwd() });
      expect(code).toBe(0);
      expect(cap.out()).toContain("<number>");
      expect(cap.out()).toContain("gh pr checkout");
    } finally {
      cap.restore();
    }
  });

  it("checks out the PR branch and launches the agent", async () => {
    const { runner, calls } = ghStub();
    const launched: string[] = [];
    const cap = capture();
    try {
      const code = await createPrSubcommand({
        checkoutGhRunner: runner,
        launchAgent: async (cwd) => {
          launched.push(cwd);
          return 0;
        },
      }).run(["123"], { cwd: "/tmp/repo" });
      expect(code).toBe(0);
      expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["pr view", "pr checkout"]);
      expect(launched).toEqual(["/tmp/repo"]);
      expect(cap.out()).toContain("Checked out PR #123");
    } finally {
      cap.restore();
    }
  });

  it("stops after checkout with --no-launch and reports JSON", async () => {
    const { runner } = ghStub();
    const launched: string[] = [];
    const cap = capture();
    try {
      const code = await createPrSubcommand({
        checkoutGhRunner: runner,
        launchAgent: async (cwd) => {
          launched.push(cwd);
          return 0;
        },
      }).run(["123", "--json"], { cwd: "/tmp/repo" });
      expect(code).toBe(0);
      expect(launched).toEqual([]);
      const parsed = JSON.parse(cap.out()) as {
        ok: boolean;
        data: { number: number; branch: string; checkedOut: boolean };
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.data.number).toBe(123);
      expect(parsed.data.branch).toBe("feat/session-sidebar");
      expect(parsed.data.checkedOut).toBe(true);
    } finally {
      cap.restore();
    }
  });

  it("does not check out or launch under --dry-run", async () => {
    const { runner, calls } = ghStub();
    const launched: string[] = [];
    const cap = capture();
    try {
      const code = await createPrSubcommand({
        checkoutGhRunner: runner,
        launchAgent: async (cwd) => {
          launched.push(cwd);
          return 0;
        },
      }).run(["123", "--dry-run"], { cwd: "/tmp/repo" });
      expect(code).toBe(0);
      expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["pr view"]);
      expect(launched).toEqual([]);
      expect(cap.out()).toContain("gh pr checkout 123");
    } finally {
      cap.restore();
    }
  });

  it("reports a failed lookup or checkout with exit 1", async () => {
    const viewFail = ghStub({
      "pr view 123": { exitCode: 1, stdout: "", stderr: "no such pull request" },
    });
    const cap = capture();
    try {
      const code = await createPrSubcommand({ checkoutGhRunner: viewFail.runner }).run(
        ["123"],
        { cwd: "/tmp/repo" },
      );
      expect(code).toBe(1);
      expect(cap.err()).toContain("no such pull request");
    } finally {
      cap.restore();
    }

    const checkoutFail = ghStub({
      "pr checkout 123": { exitCode: 1, stdout: "", stderr: "branch is locked" },
    });
    const cap2 = capture();
    try {
      const code = await createPrSubcommand({ checkoutGhRunner: checkoutFail.runner }).run(
        ["123"],
        { cwd: "/tmp/repo" },
      );
      expect(code).toBe(1);
      expect(cap2.err()).toContain("branch is locked");
    } finally {
      cap2.restore();
    }
  });
});
