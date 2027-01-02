import { describe, expect, it } from "vitest";
import { parseFlags } from "../flags.js";
import { LINEAR_CODE_PARSE_OPTIONS } from "../linear-code-options.js";

describe("parseFlags", () => {
  it("keeps Linear-only names unknown by default and never eats another command's argv", () => {
    for (const flag of ["--environment", "--session-id", "--mcp", "--reprepare", "-e"]) {
      const parsed = parseFlags([flag, "literal", "prompt"]);
      expect(parsed.flags[flag.replace(/^-+/, "")]).toBe(true);
      expect(parsed.positionals).toEqual(["literal", "prompt"]);
      expect(parsed.unknownFlags).toEqual([flag.replace(/^-+/, "")]);
    }
  });

  it("extends value and boolean rules only for an explicitly scoped invocation", () => {
    const parsed = parseFlags([
      "--config", "dev.json", "--session-id", "session", "-s", "session", "-e", "checkout",
      "--mcp", "--reprepare", "list",
    ], LINEAR_CODE_PARSE_OPTIONS);
    expect(parsed.flags).toMatchObject({
      config: "dev.json", "session-id": "session", e: "checkout",
      s: "session", mcp: true, reprepare: true,
    });
    expect(parsed.positionals).toEqual(["list"]);
    expect(parsed.unknownFlags).toEqual([]);
  });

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

  it("treats --verbose as a boolean switch wherever it sits", () => {
    for (const argv of [
      ["--verbose", "fleet", "launch"],
      ["fleet", "--verbose", "launch"],
      ["fleet", "launch", "--verbose"],
      ["--verbose", "--verbose", "fleet", "launch"],
    ]) {
      const parsed = parseFlags(argv);
      expect(parsed.flags.verbose).toBe(true);
      expect(parsed.unknownFlags).toEqual([]);
      expect(parsed.positionals).not.toContain("--verbose");
    }
    expect(parseFlags(["--verbose", "hello"]).positionals).toEqual(["hello"]);
    expect(parseFlags(["--verbose=true"]).flags.verbose).toBe("true");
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

  it("consumes a separated agent identity without treating it as a positional", () => {
    const parsed = parseFlags(["review", "--as-agent", "dirgha-b5", "--dry-run"]);
    expect(parsed.flags["as-agent"]).toBe("dirgha-b5");
    expect(parsed.positionals).toEqual(["review"]);
    expect(parsed.unknownFlags).toEqual([]);
  });

  it("value flag with no value is reported in missingValueFlags", () => {
    const parsed = parseFlags(["--model"]);
    expect(parsed.flags.model).toBe(true);
    expect(parsed.missingValueFlags).toEqual(["model"]);
    expect(parsed.positionals).toEqual([]);
  });

  it("a value flag followed by another option reports the missing value", () => {
    const parsed = parseFlags(["ask", "--model", "--json", "hello"]);
    expect(parsed.flags.model).toBe(true);
    expect(parsed.flags.json).toBe(true);
    expect(parsed.missingValueFlags).toEqual(["model"]);
    expect(parsed.positionals).toEqual(["ask", "hello"]);
  });

  it("bare optional-value switches (--step, --wait) are not reported missing", () => {
    const parsed = parseFlags(["pr", "review", "--step", "--json"]);
    expect(parsed.flags.step).toBe(true);
    expect(parsed.missingValueFlags).toEqual([]);
  });

  it("-- terminator still passes everything through as positionals", () => {
    const parsed = parseFlags(["--bogus", "--", "--model", "x"]);
    expect(parsed.positionals).toEqual(["--model", "x"]);
    expect(parsed.unknownFlags).toEqual(["bogus"]);
  });

  it("permits stdin values without changing ordinary positional handling", () => {
    const parsed = parseFlags(["--prompt", "-", "--payload-file", "input.json", "-"]);
    expect(parsed.flags.prompt).toBe("-");
    expect(parsed.flags["payload-file"]).toBe("input.json");
    expect(parsed.positionals).toEqual(["-"]);
    expect(parsed.unknownFlags).toEqual([]);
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
});

describe("top-level --continue / --session", () => {
  it("parses --continue as a boolean without eating the prompt", () => {
    const parsed = parseFlags(["--continue", "follow up"]);
    expect(parsed.flags.continue).toBe(true);
    expect(parsed.positionals).toEqual(["follow up"]);
    expect(parsed.unknownFlags).toEqual([]);
  });

  it("keeps --session <id> as a value flag next to a prompt", () => {
    const parsed = parseFlags(["--session", "s-1", "follow up"]);
    expect(parsed.flags.session).toBe("s-1");
    expect(parsed.positionals).toEqual(["follow up"]);
    expect(parsed.unknownFlags).toEqual([]);
  });
});

describe("repeatable --add-dir", () => {
  it("keeps every occurrence in argv order without eating the prompt", () => {
    const parsed = parseFlags(["--add-dir", "docs", "--add-dir=packages", "hello"]);
    expect(parsed.multi["add-dir"]).toEqual(["docs", "packages"]);
    expect(parsed.positionals).toEqual(["hello"]);
    expect(parsed.unknownFlags).toEqual([]);
  });

  it("degrades to a boolean when no directory follows", () => {
    const parsed = parseFlags(["--add-dir"]);
    expect(parsed.flags["add-dir"]).toBe(true);
    expect(parsed.multi["add-dir"]).toBeUndefined();
    expect(parsed.unknownFlags).toEqual([]);
  });
});
