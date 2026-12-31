/**
 * Audit row 92: legacy verbs diagnose the options their help does not
 * advertise, instead of silently ignoring or consuming them.
 *
 * - `mcp serve` rejects unknown options and a valued boolean (`--help=true`).
 * - `ledger search --exact` is documented in help and is a switch, not a
 *   query word (a bare `--` still lets the word be searched for).
 * - `memory project` rejects unknown options instead of filing them as text.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mcpSubcommand } from "../mcp.js";
import { ledgerSubcommand, splitLedgerSearch } from "../ledger.js";
import { memorySubcommand, parseProjectArgs } from "../memory.js";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    out: () => out.join(""),
    err: () => err.join(""),
    restore() {
      so.mockRestore();
      se.mockRestore();
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("mcp serve options", () => {
  it("rejects an unknown option with exit 2 instead of starting the server", async () => {
    const io = capture();
    cleanups.push(() => io.restore());
    const code = await mcpSubcommand.run(["serve", "--bogus"], { cwd: "." });
    expect(code).toBe(2);
    expect(io.err()).toContain("unknown_option: --bogus");
    expect(io.err()).toContain("usage: dirgha mcp serve");
  });

  it("rejects --help=true as a boolean given a value", async () => {
    const io = capture();
    cleanups.push(() => io.restore());
    const code = await mcpSubcommand.run(["serve", "--help=true"], { cwd: "." });
    expect(code).toBe(2);
    expect(io.err()).toContain("flag_takes_no_value: --help");
  });

  it("still answers a bare --help with usage on stdout", async () => {
    const io = capture();
    cleanups.push(() => io.restore());
    const code = await mcpSubcommand.run(["serve", "--help"], { cwd: "." });
    expect(code).toBe(0);
    expect(io.out()).toContain("usage: dirgha mcp serve");
    expect(io.err()).toBe("");
  });
});

describe("ledger search --exact", () => {
  it("takes --exact out of the query and keeps a literal after --", () => {
    expect(splitLedgerSearch(["search", "deploy", "window", "--exact"])).toEqual({
      query: "deploy window",
      exact: true,
    });
    expect(splitLedgerSearch(["search", "my", "--", "--exact"])).toEqual({
      query: "my --exact",
      exact: false,
    });
  });

  it("documents --exact in help", async () => {
    const io = capture();
    cleanups.push(() => io.restore());
    const code = await ledgerSubcommand.run(["help"]);
    expect(code).toBe(0);
    expect(io.out()).toContain("--exact");
  });
});

describe("memory project options", () => {
  it("rejects an unknown option instead of filing it as memory text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirgha-mem-opts-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const io = capture();
    cleanups.push(() => io.restore());
    const code = await memorySubcommand.run(["project", "add", "--bogus", "hello"], {
      cwd: dir,
    });
    expect(code).toBe(2);
    expect(io.err()).toContain("unknown_option: --bogus");
  });

  it("rejects a valued boolean and a missing option value", () => {
    expect(parseProjectArgs(["--json=true"]).error).toContain("flag_takes_no_value: --json");
    expect(parseProjectArgs(["--path"]).error).toContain("flag_requires_value: --path");
    expect(parseProjectArgs(["--json"]).json).toBe(true);
  });
});
