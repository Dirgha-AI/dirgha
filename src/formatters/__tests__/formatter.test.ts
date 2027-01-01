import { describe, expect, it } from "vitest";
import {
  BUILTIN_FORMATTERS,
  formatEditedFiles,
  formatterArgv,
  resolveFormatterConfig,
  runFormatter,
  selectFormatter,
} from "../index.js";

describe("formatter config (C-11)", () => {
  it("enables every built-in for formatter: true and none for false/undefined", () => {
    const enabled = resolveFormatterConfig(true).filter((f) => f.enabled);
    expect(enabled.map((f) => f.id)).toEqual(BUILTIN_FORMATTERS.map((f) => f.id));
    expect(resolveFormatterConfig(false)).toEqual([]);
    expect(resolveFormatterConfig(undefined)).toEqual([]);
  });

  it("honours the per-formatter enable list and overrides", () => {
    const picked = resolveFormatterConfig(["rustfmt"]).filter((f) => f.enabled);
    expect(picked.map((f) => f.id)).toEqual(["rustfmt"]);

    const resolved = resolveFormatterConfig({
      enabled: true,
      overrides: {
        prettier: { command: ["myfmt", "--fix", "$FILE"], extensions: [".ts"] },
        biome: { enabled: false },
      },
    });
    const prettier = resolved.find((f) => f.id === "prettier");
    expect(prettier?.command).toEqual(["myfmt", "--fix", "$FILE"]);
    expect(prettier?.extensions).toEqual([".ts"]);
    expect(resolved.find((f) => f.id === "biome")?.enabled).toBe(false);
  });

  it("picks the first enabled formatter whose extensions cover the file", () => {
    const formatters = resolveFormatterConfig(true);
    expect(selectFormatter("src/app.ts", formatters)?.id).toBe("prettier");
    expect(selectFormatter("crates/lib.rs", formatters)?.id).toBe("rustfmt");
    expect(selectFormatter("notes.txt", formatters)).toBeNull();
  });
});

describe("formatter execution", () => {
  it("appends the file to the command and reports success on exit 0", () => {
    const calls: Array<{ command: string; args: string[]; cwd?: string }> = [];
    const spawn = (command: string, args: string[], cwd?: string): { status: number } => {
      calls.push({ command, args, ...(cwd !== undefined ? { cwd } : {}) });
      return { status: 0 };
    };
    const result = runFormatter("src/app.ts", resolveFormatterConfig(["prettier"]), { cwd: "/repo", spawn });
    expect(calls).toEqual([{ command: "npx", args: ["prettier", "--write", "src/app.ts"], cwd: "/repo" }]);
    expect(result).toEqual({ file: "src/app.ts", formatter: "prettier", formatted: true, exitCode: 0 });
  });

  it("substitutes $FILE in a custom command and surfaces a failing exit code", () => {
    expect(formatterArgv(["fmt", "--in-place", "$FILE"], "a.ts")).toEqual(["fmt", "--in-place", "a.ts"]);
    const spawn = (): { status: number; error: Error } => ({ status: 1, error: new Error("boom") });
    const result = runFormatter("a.ts", resolveFormatterConfig({ overrides: { prettier: { command: ["fmt", "$FILE"] } } }), { spawn });
    expect(result.formatted).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.error).toBe("boom");
  });

  it("skips files with no matching formatter and formats edited files in order", () => {
    const calls: string[] = [];
    const spawn = (_command: string, args: string[]): { status: number } => {
      calls.push(args.at(-1) ?? "");
      return { status: 0 };
    };
    const results = formatEditedFiles(["a.rs", "notes.txt", "b.rs"], resolveFormatterConfig(["rustfmt"]), { spawn });
    expect(calls).toEqual(["a.rs", "b.rs"]);
    expect(results.map((r) => r.formatter)).toEqual(["rustfmt", null, "rustfmt"]);
  });
});
