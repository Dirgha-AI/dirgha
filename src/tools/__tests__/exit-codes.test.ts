import { describe, expect, it } from "vitest";
import {
  exitCodeFromSignal,
  interpretExitCode,
  splitCommandSegments,
} from "../exit-codes.js";

describe("semantic exit-code interpretation", () => {
  it("treats exit 1 as a result for the POSIX semantic table", () => {
    for (const [command, message] of [
      ["grep foo file.txt", "No matches found"],
      ["rg foo src", "No matches found"],
      ["find . -name '*.ts'", "Some directories were inaccessible"],
      ["diff a.txt b.txt", "Files differ"],
      ["test -f missing", "Condition is false"],
      ["[ -f missing ]", "Condition is false"],
    ] as const) {
      const result = interpretExitCode(command, 1);
      expect(result.isError, command).toBe(false);
      expect(result.message, command).toBe(message);
    }
  });

  it("keeps exit >= 2 as an error for whitelisted commands", () => {
    for (const command of ["grep foo file.txt", "rg foo", "find .", "diff a b", "test -f x", "[ -f x ]"]) {
      const result = interpretExitCode(command, 2);
      expect(result.isError, command).toBe(true);
    }
  });

  it("keeps package managers and test runners failing on exit 1", () => {
    for (const command of [
      "npm test",
      "pnpm vitest run",
      "yarn test",
      "pytest -q",
      "vitest run",
      "node math.test.mjs",
      "cargo test",
      "go test ./...",
    ]) {
      const result = interpretExitCode(command, 1);
      expect(result.isError, command).toBe(true);
      expect(result.message, command).toContain("exit code 1");
    }
  });

  it("always treats exit 0 as success", () => {
    expect(interpretExitCode("npm test", 0)).toEqual({ isError: false });
    expect(interpretExitCode("grep foo file", 0)).toEqual({ isError: false });
  });

  it("uses only the final pipeline segment", () => {
    // The pipeline's exit status is the last command's status.
    expect(interpretExitCode("cat file | grep foo", 1).isError).toBe(false);
    expect(interpretExitCode("grep foo file | head -5", 1).isError).toBe(true);
    expect(interpretExitCode("cd src && grep foo file", 1).isError).toBe(false);
    expect(interpretExitCode("grep foo file || true", 0).isError).toBe(false);
    expect(interpretExitCode("echo done; diff a b", 1).isError).toBe(false);
  });

  it("splits composite commands quote- and escape-aware", () => {
    expect(splitCommandSegments("echo 'a;b' && grep x y")).toEqual([
      "echo 'a;b'",
      "grep x y",
    ]);
    expect(splitCommandSegments('echo "a|b" | grep x')).toEqual([
      'echo "a|b"',
      "grep x",
    ]);
    // Redirection targets are consumed so a filename is never read as a command.
    expect(splitCommandSegments("grep foo file > out.txt")).toEqual(["grep foo file"]);
    expect(interpretExitCode("grep foo file > out.txt", 1).isError).toBe(false);
    expect(interpretExitCode("grep foo file 2>/dev/null", 1).isError).toBe(false);
    expect(splitCommandSegments("echo a\\;b; grep x y")).toEqual([
      "echo a\\;b",
      "grep x y",
    ]);
  });

  it("maps terminating signals to 128 + signal number", () => {
    expect(exitCodeFromSignal("SIGTERM")).toBe(143);
    expect(exitCodeFromSignal("SIGKILL")).toBe(137);
    expect(exitCodeFromSignal(null)).toBeUndefined();
  });
});
