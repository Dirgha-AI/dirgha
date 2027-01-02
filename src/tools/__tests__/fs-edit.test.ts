import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fsEditTool, normalizeForFuzzyMatch } from "../fs-edit.js";
import type { ToolContext } from "../registry.js";

let dir = "";
let auditDir = "";
const savedAuditDir = process.env.DIRGHA_AUDIT_DIR;

function ctx(): ToolContext {
  return {
    cwd: dir,
    env: {},
    sessionId: "sess-edit",
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
  } as ToolContext;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dirgha-edit-"));
  auditDir = mkdtempSync(join(tmpdir(), "dirgha-edit-audit-"));
  process.env.DIRGHA_AUDIT_DIR = auditDir;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
  if (savedAuditDir === undefined) delete process.env.DIRGHA_AUDIT_DIR;
  else process.env.DIRGHA_AUDIT_DIR = savedAuditDir;
});

describe("fs_edit exact path", () => {
  it("applies an exact single edit and records usedFuzzyMatch=false", async () => {
    writeFileSync(join(dir, "a.ts"), "const x = 1;\nconst y = 2;\n", "utf8");
    const result = await fsEditTool.execute(
      { path: "a.ts", oldString: "const x = 1;", newString: "const x = 3;" },
      ctx(),
    );
    expect(result.isError).toBe(false);
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("const x = 3;\nconst y = 2;\n");
    expect(result.metadata).toMatchObject({ usedFuzzyMatch: false, replacements: 1 });
    expect(result.data).toMatchObject({ usedFuzzyMatch: false });
  });

  it("inserts dollar replacement patterns literally on the single-edit path", async () => {
    writeFileSync(join(dir, "a.ts"), "const x = 1;\nconst x = 2;\n", "utf8");
    const result = await fsEditTool.execute(
      { path: "a.ts", oldString: "const x = 1;", newString: "const x = '$$ $& $1';" },
      ctx(),
    );
    expect(result.isError).toBe(false);
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("const x = '$$ $& $1';\nconst x = 2;\n");
    expect(result.metadata).toMatchObject({ usedFuzzyMatch: false, replacements: 1 });
  });

  it("reports occurrence line numbers for an ambiguous exact match", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\nbar\nfoo\nbaz\nfoo\n", "utf8");
    const result = await fsEditTool.execute(
      { path: "a.ts", oldString: "foo", newString: "qux" },
      ctx(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("matches 3 locations");
    expect(result.content).toContain("lines 1, 3, 5");
    expect(result.metadata).toMatchObject({ occurrences: 3, occurrenceLines: [1, 3, 5] });
  });

  it("writes replacement text literally when it contains $ substitution patterns", async () => {
    writeFileSync(join(dir, "money.ts"), "const format = oldFormat;\n", "utf8");
    const result = await fsEditTool.execute(
      {
        path: "money.ts",
        oldString: "const format = oldFormat;",
        newString:
          "const format = (cents: number) => `$${(cents / 100).toFixed(2)}`; // $& $' $1 $$",
      },
      ctx(),
    );
    expect(result.isError).toBe(false);
    expect(readFileSync(join(dir, "money.ts"), "utf8")).toBe(
      "const format = (cents: number) => `$${(cents / 100).toFixed(2)}`; // $& $' $1 $$\n",
    );
  });

  it("replaceAll stays exact-only and does not fuzzy match", async () => {
    writeFileSync(join(dir, "a.ts"), "foo  \nfoo\n", "utf8");
    const result = await fsEditTool.execute(
      { path: "a.ts", oldString: "foo", newString: "bar", replaceAll: true },
      ctx(),
    );
    // Exact occurrences exist here, so replaceAll replaces them exactly.
    expect(result.isError).toBe(false);
    expect(readFileSync(join(dir, "a.ts"), "utf8")).toBe("bar  \nbar\n");

    writeFileSync(join(dir, "b.ts"), "foo\u00A0\n", "utf8");
    const fuzzyOnly = await fsEditTool.execute(
      { path: "b.ts", oldString: "foo ", newString: "bar", replaceAll: true },
      ctx(),
    );
    expect(fuzzyOnly.isError).toBe(true);
    expect(readFileSync(join(dir, "b.ts"), "utf8")).toBe("foo\u00A0\n");
  });
});

describe("fs_edit fuzzy fallback", () => {
  it("normalises trailing whitespace and smart quotes on the single-edit path", async () => {
    writeFileSync(
      join(dir, "a.ts"),
      "const msg = \u201Chello\u201D;   \nconst keep = 1;  \n",
      "utf8",
    );
    const result = await fsEditTool.execute(
      { path: "a.ts", oldString: 'const msg = "hello";', newString: 'const msg = "world";' },
      ctx(),
    );
    expect(result.isError).toBe(false);
    expect(result.metadata).toMatchObject({ usedFuzzyMatch: true });
    expect(result.metadata?.fuzzyNormalisations).toContain("smart-quotes");
    expect(result.metadata?.fuzzyNormalisations).toContain("trailing-whitespace");
    expect(result.content).toContain("[fuzzy match:");
    const after = readFileSync(join(dir, "a.ts"), "utf8");
    expect(after).toContain('const msg = "world";');
    // Untouched lines keep their original bytes.
    expect(after).toContain("const keep = 1;  ");
  });

  it("records the fuzzy edit in the audit log", async () => {
    writeFileSync(join(dir, "a.ts"), "let a = \u201Cx\u201D;\n", "utf8");
    const result = await fsEditTool.execute(
      { path: "a.ts", oldString: 'let a = "x";', newString: 'let a = "y";' },
      ctx(),
    );
    expect(result.isError).toBe(false);
    expect(result.metadata).toMatchObject({ usedFuzzyMatch: true });
    // appendAudit is fire-and-forget; poll briefly for the line.
    const auditFile = join(auditDir, "events.jsonl");
    let content = "";
    for (let i = 0; i < 50; i++) {
      try {
        content = readFileSync(auditFile, "utf8");
        if (content.includes("fuzzy_edit")) break;
      } catch {
        /* not written yet */
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(content).toContain("fuzzy_edit");
    expect(content).toContain("usedFuzzyMatch");
  });

  it("reports a closest-match hint with a line number when the edit misses", async () => {
    writeFileSync(
      join(dir, "a.ts"),
      "function alpha() {\n  return 1;\n}\nfunction beta() {\n  return 2;\n}\n",
      "utf8",
    );
    const result = await fsEditTool.execute(
      { path: "a.ts", oldString: "function beta() {\n  return 3;\n}", newString: "x" },
      ctx(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("re-read it");
    expect(result.content).toMatch(/Closest match is near line \d+/);
  });

  it("omits the closest-match hint when nothing is similar enough", async () => {
    writeFileSync(join(dir, "a.ts"), "alpha\nbeta\n", "utf8");
    const result = await fsEditTool.execute(
      { path: "a.ts", oldString: "zzzzzzzzzzzzzzzzzzzz", newString: "x" },
      ctx(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain("Closest match");
  });

  it("reports occurrence line numbers for an ambiguous fuzzy match", async () => {
    writeFileSync(join(dir, "a.ts"), "foo  \nbar\nfoo  \n", "utf8");
    const result = await fsEditTool.execute(
      { path: "a.ts", oldString: "foo", newString: "qux" },
      ctx(),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("matches 2 locations");
    expect(result.content).toContain("lines 1, 3");
  });

  it("normalises Unicode dashes and spaces", () => {
    expect(normalizeForFuzzyMatch("a\u2013b\u00A0c")).toBe("a-b c");
  });
});
