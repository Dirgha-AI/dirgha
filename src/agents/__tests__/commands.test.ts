import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadCustomCommands,
  parseCommandDefinition,
  renderCommandPrompt,
  substituteCommandArguments,
} from "../commands.js";

const md = (frontmatter: string, body = "Fix $note in $file. Request: $ARGUMENTS") =>
  `---\n${frontmatter}\n---\n${body}\n`;

describe("parseCommandDefinition", () => {
  it("parses a Markdown command with arguments and body", () => {
    const definition = parseCommandDefinition(
      md("name: fix\ndescription: Fix a reported issue\narguments: [file, note]"),
      "/repo/.dirgha/commands/fix.md",
      "project",
    );
    expect(definition).toMatchObject({
      name: "fix",
      description: "Fix a reported issue",
      arguments: ["file", "note"],
      source: "project",
    });
    expect(definition.prompt).toContain("Fix $note in $file");
  });

  it("accepts a space-separated arguments string", () => {
    const definition = parseCommandDefinition(
      md("description: d\narguments: file note"),
      "/x/cmd.md",
      "user",
    );
    expect(definition.arguments).toEqual(["file", "note"]);
  });

  it("parses flat TOML commands", () => {
    const text = [
      'name = "review"',
      'description = "Review a file"',
      'arguments = ["file"]',
      'prompt = """Review $file.\nBe terse."""',
      "",
    ].join("\n");
    const definition = parseCommandDefinition(text, "/x/review.toml", "user");
    expect(definition.name).toBe("review");
    expect(definition.arguments).toEqual(["file"]);
    expect(definition.prompt).toBe("Review $file.\nBe terse.");
  });

  it("refuses TOML tables", () => {
    expect(() =>
      parseCommandDefinition('[meta]\nname = "x"\n', "/x/a.toml", "user"),
    ).toThrow(/TOML tables are not supported/);
  });

  it("requires description", () => {
    expect(() => parseCommandDefinition(md("name: x"), "/x/a.md", "user")).toThrow(
      /description/,
    );
  });

  it("requires a prompt", () => {
    expect(() =>
      parseCommandDefinition("---\nname: x\ndescription: d\n---\n", "/x/a.md", "user"),
    ).toThrow(/missing prompt/);
  });

  it("refuses invalid argument names", () => {
    expect(() =>
      parseCommandDefinition(md("description: d\narguments: [1bad]"), "/x/a.md", "user"),
    ).toThrow(/invalid argument name/);
  });

  it("rejects a Markdown command without frontmatter", () => {
    expect(() => parseCommandDefinition("Fix it\n", "/x/a.md", "user")).toThrow(
      /missing frontmatter/,
    );
  });
});

describe("substituteCommandArguments", () => {
  it("expands $ARGUMENTS, positional and named placeholders", () => {
    const out = substituteCommandArguments(
      "file=$file first=$1 note=$note all=$ARGUMENTS",
      ["src/a.ts", "typo"],
      ["file", "note"],
    );
    expect(out).toBe("file=src/a.ts first=src/a.ts note=typo all=src/a.ts typo");
  });

  it("expands {{name}} placeholders", () => {
    expect(
      substituteCommandArguments("Edit {{file}} for {{reason}}", ["a.ts", "speed"], [
        "file",
        "reason",
      ]),
    ).toBe("Edit a.ts for speed");
  });

  it("leaves unknown placeholders untouched", () => {
    expect(substituteCommandArguments("cost is $99, $1 and $missing {{missing}}", ["x"])).toBe(
      "cost is $99, x and $missing {{missing}}",
    );
  });

  it("appends arguments when the template has no placeholder", () => {
    expect(substituteCommandArguments("Summarise this repo", ["focus", "tests"])).toBe(
      "Summarise this repo\n\nfocus tests",
    );
  });

  it("renders a definition with its declared argument names", () => {
    const definition = parseCommandDefinition(
      md("description: d\narguments: [file]"),
      "/x/a.md",
      "user",
    );
    const prompt = renderCommandPrompt(definition, ["src/b.ts"]);
    expect(prompt).toContain("Fix $note in src/b.ts");
    // $note is not a declared argument, so it stays literal.
    expect(prompt).toContain("$note");
  });
});

describe("loadCustomCommands", () => {
  it("loads project commands and reports broken files", async () => {
    const root = await mkdtemp(join(tmpdir(), "dirgha-commands-"));
    const cwd = join(root, "project");
    await mkdir(join(cwd, ".dirgha", "commands"), { recursive: true });
    await writeFile(join(cwd, ".dirgha", "commands", "good.md"), md("name: good\ndescription: ok"));
    await writeFile(join(cwd, ".dirgha", "commands", "bad.md"), "nope");

    const { commands, errors } = await loadCustomCommands({ cwd, userHome: join(root, "home") });
    expect(commands.map((command) => command.name)).toEqual(["good"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.path).toContain("bad.md");
  });
});
