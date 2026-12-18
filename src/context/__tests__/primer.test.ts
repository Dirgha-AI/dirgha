/**
 * Offline tests for project primer resolution, including Cursor rules
 * fallback. Uses temp directories under os.tmpdir() and cleans them up.
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProjectPrimer } from "../primer.js";

describe("loadProjectPrimer", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-primer-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("finds DIRGHA.md before .cursor/rules", async () => {
    await writeFile(join(dir, "DIRGHA.md"), "project instructions", "utf8");
    await mkdir(join(dir, ".cursor", "rules"), { recursive: true });
    await writeFile(
      join(dir, ".cursor", "rules", "a.mdc"),
      "---\ndescription: x\n---\nrule body",
      "utf8",
    );

    const result = loadProjectPrimer(dir);
    expect(result.primer).toBe("project instructions");
    expect(result.source).toBe(join(dir, "DIRGHA.md"));
    expect(result.truncated).toBe(false);
  });

  it("falls back to .cursor/rules/*.mdc sorted with frontmatter stripped", async () => {
    const rules = join(dir, ".cursor", "rules");
    await mkdir(rules, { recursive: true });
    await writeFile(
      join(rules, "b.mdc"),
      "---\ndescription: second\n---\nSecond rule body",
      "utf8",
    );
    await writeFile(
      join(rules, "a.mdc"),
      "---\ndescription: first\nalwaysApply: true\n---\nFirst rule body",
      "utf8",
    );
    await writeFile(join(rules, "ignored.txt"), "not a rule", "utf8");

    const result = loadProjectPrimer(dir);
    expect(result.primer).toBe(
      "## a.mdc\nFirst rule body\n\n## b.mdc\nSecond rule body",
    );
    expect(result.source).toBe(rules);
    expect(result.truncated).toBe(false);
  });

  it("falls back to .cursorrules when no usable .mdc rules exist", async () => {
    await mkdir(join(dir, ".cursor", "rules"), { recursive: true });
    await writeFile(
      join(dir, ".cursor", "rules", "empty.mdc"),
      "---\ndescription: empty\n---\n   \n",
      "utf8",
    );
    await writeFile(join(dir, ".cursorrules"), "legacy cursor rules", "utf8");

    const result = loadProjectPrimer(dir);
    expect(result.primer).toBe("legacy cursor rules");
    expect(result.source).toBe(join(dir, ".cursorrules"));
    expect(result.truncated).toBe(false);
  });

  it("caps and truncates .cursor/rules output at 8000 bytes", async () => {
    const rules = join(dir, ".cursor", "rules");
    await mkdir(rules, { recursive: true });
    await writeFile(
      join(rules, "big.mdc"),
      `---\ndescription: big\n---\n${"x".repeat(9000)}`,
      "utf8",
    );

    const result = loadProjectPrimer(dir);
    expect(result.truncated).toBe(true);
    expect(result.primer.endsWith("\n\n[...primer truncated to 8 KB...]")).toBe(true);
    expect(result.primer).toContain("## big.mdc\n");
    expect(Buffer.byteLength(result.primer, "utf8")).toBeLessThanOrEqual(
      8000 + Buffer.byteLength("\n\n[...primer truncated to 8 KB...]", "utf8"),
    );
  });

  it("does not walk into parent .cursor rules when a primer file is found", async () => {
    const child = join(dir, "child");
    await mkdir(child, { recursive: true });
    await writeFile(join(child, "AGENTS.md"), "child primer", "utf8");
    await mkdir(join(dir, ".cursor", "rules"), { recursive: true });
    await writeFile(join(dir, ".cursor", "rules", "p.mdc"), "parent rule", "utf8");

    const result = loadProjectPrimer(child);
    expect(result.primer).toBe("child primer");
    expect(result.source).toBe(join(child, "AGENTS.md"));
  });
});
