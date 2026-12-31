import { afterEach, describe, expect, it, vi } from "vitest";

import { toolsSubcommand } from "../subcommands/tools.js";

afterEach(() => vi.restoreAllMocks());

function captureStdout(): string[] {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out.push(String(chunk));
    return true;
  });
  return out;
}

describe("dirgha tools list", () => {
  it("lists built-in tool names and descriptions in text mode", async () => {
    const out = captureStdout();
    expect(await toolsSubcommand.run(["list"], { cwd: process.cwd() })).toBe(0);
    const text = out.join("");
    expect(text).toContain("fs_read");
    expect(text).toContain("shell");
  });

  it("emits one JSON document with name and description per tool", async () => {
    const out = captureStdout();
    expect(await toolsSubcommand.run(["list", "--json"], { cwd: process.cwd() })).toBe(0);
    const parsed = JSON.parse(out.join("")) as {
      ok: boolean;
      data: { tools: Array<{ name: string; description: string }> };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.tools.length).toBeGreaterThan(10);
    expect(parsed.data.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "fs_read", description: expect.any(String) }),
      ]),
    );
  });

  it("rejects an unknown subcommand with exit code 2", async () => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await toolsSubcommand.run(["bogus"], { cwd: process.cwd() })).toBe(2);
    expect(err).toHaveBeenCalled();
  });
});
