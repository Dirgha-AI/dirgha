import { describe, expect, it } from "vitest";
import { basename } from "node:path";
import { capture } from "../subcommands/__tests__/capture-stdio.js";
import { planPty, runPty } from "../pty.js";
import { shellSubcommand } from "../subcommands/shell.js";

const posixOnly = process.platform === "win32" ? it.skip : it;
const ctx = { cwd: process.cwd() };

describe("planPty", () => {
  it("wraps the command in util-linux script on Linux", () => {
    const plan = planPty("echo hi", { platform: "linux", env: { PATH: "/usr/bin" } });
    expect(plan.pty).toBe(true);
    expect(basename(plan.command)).toBe("script");
    expect(plan.args).toEqual(["-qefc", "echo hi", "/dev/null"]);
  });

  it("uses the BSD script form on macOS", () => {
    const plan = planPty("echo hi", { platform: "darwin", env: { PATH: "/usr/bin" } });
    expect(plan.pty).toBe(true);
    expect(plan.args).toEqual(["-q", "/dev/null", "/bin/sh", "-c", "echo hi"]);
  });

  it("reports honestly when no PTY wrapper exists", () => {
    const plan = planPty("echo hi", { platform: "linux", env: { PATH: "" } });
    expect(plan.pty).toBe(false);
    expect(plan.reason).toBe("script_not_found");
    expect(plan.command).toBe("/bin/sh");
    expect(plan.args).toEqual(["-c", "echo hi"]);
  });

  it("degrades to cmd.exe without a PTY on Windows", () => {
    const plan = planPty("dir", { platform: "win32", env: { ComSpec: "C:\\Windows\\cmd.exe" } });
    expect(plan.pty).toBe(false);
    expect(plan.reason).toBe("no_pty_on_windows");
    expect(plan.command).toBe("C:\\Windows\\cmd.exe");
    expect(plan.args).toEqual(["/d", "/s", "/c", "dir"]);
  });
});

describe("runPty", () => {
  posixOnly("gives the command a real terminal", async () => {
    const plan = planPty("if [ -t 1 ]; then echo TTY; else echo PIPE; fi");
    const result = await runPty(plan, { capture: true });
    expect(result.pty).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("TTY");
    expect(result.output).not.toContain("PIPE");
  });

  posixOnly("propagates the command's exit code", async () => {
    const result = await runPty(planPty("exit 7"), { capture: true });
    expect(result.exitCode).toBe(7);
  });
});

describe("dirgha shell", () => {
  posixOnly("runs one command in a PTY and prints its output", async () => {
    const result = await capture(() =>
      shellSubcommand.run(["-c", "if [ -t 1 ]; then echo TTY; else echo PIPE; fi"], ctx),
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain("TTY");
    expect(result.err).toBe("");
  });

  posixOnly("emits a json envelope with --json", async () => {
    const result = await capture(() => shellSubcommand.run(["-c", "echo hi", "--json"], ctx));
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.out.trim()) as { ok: boolean; data: { exitCode: number; pty: boolean } };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.exitCode).toBe(0);
    expect(envelope.data.pty).toBe(true);
  });

  it("answers --help, -h and help with usage on stdout", async () => {
    for (const flag of ["--help", "-h", "help"]) {
      const result = await capture(() => shellSubcommand.run([flag], ctx));
      expect(result.code).toBe(0);
      expect(result.out).toContain("Usage: dirgha shell");
    }
  });

  it("rejects unknown arguments with exit 2", async () => {
    const result = await capture(() => shellSubcommand.run(["--nope"], ctx));
    expect(result.code).toBe(2);
    expect(result.err).toContain("unexpected argument");
  });
});
