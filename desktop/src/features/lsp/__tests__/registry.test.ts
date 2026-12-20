import { describe, expect, it } from "vitest";

import {
  LspServerRegistry,
  createDefaultLspRegistry,
  languageIdForPath,
} from "../registry";

describe("LspServerRegistry", () => {
  it("stores argv-only configs and resolves by language", () => {
    const registry = new LspServerRegistry([
      { languageId: "typescript", command: "server-bin", args: ["--stdio"] },
    ]);
    expect(registry.resolve("typescript")).toEqual({
      languageId: "typescript",
      command: "server-bin",
      args: ["--stdio"],
      env: undefined,
    });
    expect(registry.resolve("plaintext")).toBeNull();
  });

  it("refuses shell-style configs and invalid argv", () => {
    const registry = new LspServerRegistry();
    expect(() =>
      registry.register({
        languageId: "x",
        command: "sh -c",
        args: [],
        shell: true,
      } as never),
    ).toThrow("argv-only");
    expect(() =>
      registry.register({ languageId: "x", command: "", args: [] }),
    ).toThrow("non-empty string");
    expect(() =>
      registry.register({
        languageId: "x",
        command: "bin",
        args: "oops" as unknown as string[],
      }),
    ).toThrow("argv array");
    expect(() =>
      registry.register({
        languageId: "x",
        command: "bin",
        args: ["ok", "bad\narg"],
      }),
    ).toThrow("forbidden control character");
  });

  it("defaults cover the workbench languages without auto-install", () => {
    const registry = createDefaultLspRegistry();
    expect(registry.resolve("typescript")?.args).toEqual(["--stdio"]);
    expect(registry.resolve("typescriptreact")).not.toBeNull();
    expect(registry.resolve("python")).not.toBeNull();
    expect(registry.resolve("rust")).not.toBeNull();
    expect(registry.resolve("go")).not.toBeNull();
    expect(registry.resolve("plaintext")).toBeNull();
  });
});

describe("languageIdForPath", () => {
  it("maps workbench paths to LSP language ids", () => {
    expect(languageIdForPath("src/main.ts")).toBe("typescript");
    expect(languageIdForPath("src/App.tsx")).toBe("typescriptreact");
    expect(languageIdForPath("scripts/run.mjs")).toBe("javascript");
    expect(languageIdForPath("app/tool.py")).toBe("python");
    expect(languageIdForPath("crates/x/src/lib.rs")).toBe("rust");
    expect(languageIdForPath("cmd/main.go")).toBe("go");
    expect(languageIdForPath("README.md")).toBe("markdown");
    expect(languageIdForPath("notes.txt")).toBe("plaintext");
    expect(languageIdForPath("Makefile")).toBe("plaintext");
  });
});
