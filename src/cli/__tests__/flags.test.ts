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

  it("subcommand value flags found by the 2026-12-16 audit consume values", () => {
    // agent inbox --wait <seconds>, verify --cwd <dir>, eval --preset/--gate/
    // --budget-usd/--trajectories, verify -a <accept>.
    const parsed = parseFlags([
      "--wait", "2", "--cwd", "/tmp/x", "--preset", "smoke", "--gate", "release",
      "--budget-usd", "1.5", "--trajectories", "/tmp/t", "-a", "npm test", "prompt",
    ]);
    expect(parsed.flags.wait).toBe("2");
    expect(parsed.flags.cwd).toBe("/tmp/x");
    expect(parsed.flags.preset).toBe("smoke");
    expect(parsed.flags.gate).toBe("release");
    expect(parsed.flags["budget-usd"]).toBe("1.5");
    expect(parsed.flags.trajectories).toBe("/tmp/t");
    expect(parsed.flags.a).toBe("npm test");
    expect(parsed.positionals).toEqual(["prompt"]);
    expect(parsed.unknownFlags).toEqual([]);
  });

  it("--step consumes a value for release and stays boolean before another flag", () => {
    const release = parseFlags(["execute", "--step", "tag", "--json"]);
    expect(release.flags.step).toBe("tag");
    expect(release.positionals).toEqual(["execute"]);
    expect(release.unknownFlags).toEqual([]);

    const prReview = parseFlags(["review", "--step", "--json"]);
    expect(prReview.flags.step).toBe(true);
    expect(prReview.positionals).toEqual(["review"]);
    expect(prReview.unknownFlags).toEqual([]);
  });

  it("enumerated switch flags are boolean, not value carriers", () => {
    for (const flag of ["--dry-run", "--open-pr", "--keep-pack", "--require-revocation-list"]) {
      const parsed = parseFlags([flag, "prompt"]);
      expect(parsed.flags[flag.slice(2)]).toBe(true);
      expect(parsed.positionals).toEqual(["prompt"]);
      expect(parsed.unknownFlags).toEqual([]);
    }
  });

  it("registers release pipeline value and switch flags", () => {
    const parsed = parseFlags([
      "update", "local-1", "--release", "Production/1.0.0", "--release-pipeline", "Production",
      "--release-stage", "planned", "--next-release", "Production/1.1.0", "--no-rollover", "--clear-releases", "hello",
    ]);
    expect(parsed.flags.release).toBe("Production/1.0.0");
    expect(parsed.flags["release-pipeline"]).toBe("Production");
    expect(parsed.flags["release-stage"]).toBe("planned");
    expect(parsed.flags["next-release"]).toBe("Production/1.1.0");
    expect(parsed.flags["no-rollover"]).toBe(true);
    expect(parsed.flags["clear-releases"]).toBe(true);
    expect(parsed.unknownFlags).toEqual([]);
  });
});
