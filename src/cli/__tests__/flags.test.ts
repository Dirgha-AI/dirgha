import { describe, expect, it } from "vitest";
import { parseFlags } from "../flags.js";

describe("parseFlags", () => {
  it("known value flag consumes the next token (--model x prompt)", () => {
    const parsed = parseFlags(["--model", "deepseek-x", "hello"]);
    expect(parsed.flags.model).toBe("deepseek-x");
    expect(parsed.positionals).toEqual(["hello"]);
    expect(parsed.unknownFlags).toEqual([]);
  });

  it("unknown flag does NOT eat the prompt", () => {
    const parsed = parseFlags(["--bogus", "hello"]);
    expect(parsed.flags.bogus).toBe(true);
    expect(parsed.positionals).toEqual(["hello"]);
    expect(parsed.unknownFlags).toEqual(["bogus"]);
  });

  it("boolean flag does not consume (--json prompt)", () => {
    const parsed = parseFlags(["--json", "hello"]);
    expect(parsed.flags.json).toBe(true);
    expect(parsed.positionals).toEqual(["hello"]);
    expect(parsed.unknownFlags).toEqual([]);
  });

  it("--flag=value works for known and unknown flags alike", () => {
    const parsed = parseFlags(["--model=x", "--bogus=y", "hello"]);
    expect(parsed.flags.model).toBe("x");
    expect(parsed.flags.bogus).toBe("y");
    expect(parsed.positionals).toEqual(["hello"]);
    expect(parsed.unknownFlags).toEqual([]);
  });

  it("known short value flag consumes (-m x prompt); unknown short does not", () => {
    const known = parseFlags(["-m", "deepseek-x", "hello"]);
    expect(known.flags.m).toBe("deepseek-x");
    expect(known.positionals).toEqual(["hello"]);

    const unknown = parseFlags(["-z", "hello"]);
    expect(unknown.flags.z).toBe(true);
    expect(unknown.positionals).toEqual(["hello"]);
    expect(unknown.unknownFlags).toEqual(["z"]);
  });

  it("value flag at end of argv degrades to boolean true", () => {
    const parsed = parseFlags(["--model"]);
    expect(parsed.flags.model).toBe(true);
    expect(parsed.positionals).toEqual([]);
  });

  it("-- terminator still passes everything through as positionals", () => {
    const parsed = parseFlags(["--bogus", "--", "--model", "x"]);
    expect(parsed.positionals).toEqual(["--model", "x"]);
    expect(parsed.unknownFlags).toEqual(["bogus"]);
  });

  it("enumerated switch flags are boolean, not value carriers", () => {
    for (const flag of ["--dry-run", "--open-pr", "--keep-pack", "--require-revocation-list"]) {
      const parsed = parseFlags([flag, "prompt"]);
      expect(parsed.flags[flag.slice(2)]).toBe(true);
      expect(parsed.positionals).toEqual(["prompt"]);
      expect(parsed.unknownFlags).toEqual([]);
    }
  });
});
