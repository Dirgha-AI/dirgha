import { afterEach, describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import { assertHermeticHome } from "../subcommands/__tests__/capture-stdio.js";
import { parseBangCommand, runBangCommand } from "../bang-shell.js";
import { shellHistoryPath } from "../shell-history.js";

const posixOnly = process.platform === "win32" ? it.skip : it;

afterEach(async () => {
  await rm(shellHistoryPath(), { force: true });
});

describe("parseBangCommand", () => {
  it("returns the command for a ! line and null otherwise", () => {
    expect(parseBangCommand("!ls -la")).toBe("ls -la");
    expect(parseBangCommand("  ! echo hi  ")).toBe("echo hi");
    expect(parseBangCommand("!")).toBeNull();
    expect(parseBangCommand("!   ")).toBeNull();
    expect(parseBangCommand("ls -la")).toBeNull();
    expect(parseBangCommand("/help")).toBeNull();
  });
});

describe("runBangCommand", () => {
  posixOnly("runs the command in a PTY and returns its output", async () => {
    assertHermeticHome();
    const result = await runBangCommand("if [ -t 1 ]; then echo TTY; else echo PIPE; fi", {
      cwd: process.cwd(),
    });
    expect(result.pty).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("TTY");
  });

  posixOnly("propagates a non-zero exit code", async () => {
    const result = await runBangCommand("exit 4", { cwd: process.cwd() });
    expect(result.exitCode).toBe(4);
  });
});
