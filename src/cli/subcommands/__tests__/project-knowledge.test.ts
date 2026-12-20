/**
 * CLI coverage for the project knowledge surfaces: `dirgha wiki build`,
 * `dirgha knowledge`, `dirgha rules`, and `dirgha memory project`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wikiSubcommand } from "../wiki.js";
import { knowledgeSubcommand } from "../knowledge.js";
import { rulesSubcommand } from "../rules.js";
import { memorySubcommand } from "../memory.js";

interface Captured {
  code: number;
  out: string;
  err: string;
  json(): Record<string, unknown>;
}

async function run(
  cmd: { run(argv: string[], ctx: { cwd: string }): Promise<number> },
  argv: string[],
  cwd: string,
): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      err.push(String(chunk));
      return true;
    });
  try {
    const code = await cmd.run(argv, { cwd });
    const outText = out.join("");
    const errText = err.join("");
    return {
      code,
      out: outText,
      err: errText,
      json: () => JSON.parse(outText) as Record<string, unknown>,
    };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "dirgha-project-cli-"));
  await mkdir(join(cwd, "src"), { recursive: true });
  await mkdir(join(cwd, ".dirgha", "knowledge"), { recursive: true });
  await mkdir(join(cwd, ".dirgha", "rules"), { recursive: true });
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({ name: "cli-fixture", main: "src/index.ts" }),
  );
  await writeFile(
    join(cwd, "src", "index.ts"),
    'export function start(): void {}\n',
  );
  await writeFile(
    join(cwd, ".dirgha", "knowledge", "arch.md"),
    [
      "---",
      "id: cli-arch",
      "scope: [src/**]",
      "tags: [architecture]",
      "updated: 2026-12-20",
      "source: docs/arch.md",
      "---",
      "Entry point is src/index.ts.",
    ].join("\n"),
  );
  await writeFile(
    join(cwd, ".dirgha", "rules", "always.md"),
    [
      "---",
      "id: ts-always",
      "description: Always applies to TS",
      "globs: [src/**/*.ts]",
      "activation: always",
      "---",
      "Use explicit return types.",
    ].join("\n"),
  );
  await writeFile(
    join(cwd, ".dirgha", "rules", "manual.md"),
    [
      "---",
      "id: deploy-manual",
      "description: Manual deploy rule",
      "globs: [src/**]",
      "activation: manual",
      "---",
      "Ask before changing deploy paths.",
    ].join("\n"),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

describe("dirgha wiki", () => {
  it("builds .dirgha/wiki with --json and reports incremental reuse", async () => {
    const first = await run(wikiSubcommand, ["build", "--json"], cwd);
    expect(first.code).toBe(0);
    const envelope = first.json() as {
      ok: boolean;
      data: {
        directory: string;
        stats: { parsed: number; reused: number };
        model: { repo: { name: string } };
      };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.directory).toBe(".dirgha/wiki");
    expect(envelope.data.model.repo.name).toBe("cli-fixture");
    expect(envelope.data.stats.parsed).toBe(1);
    const markdown = await readFile(join(cwd, ".dirgha", "wiki", "index.md"), "utf8");
    expect(markdown).toContain("# Repo Wiki: cli-fixture");

    const second = await run(wikiSubcommand, ["build", "--json"], cwd);
    expect(second.code).toBe(0);
    const secondEnvelope = second.json() as {
      data: { stats: { parsed: number; reused: number; previousIndex: string } };
    };
    expect(secondEnvelope.data.stats).toMatchObject({
      parsed: 0,
      reused: 1,
      previousIndex: "used",
    });
  });

  it("prints a human summary and rejects unknown subcommands", async () => {
    const human = await run(wikiSubcommand, ["build"], cwd);
    expect(human.code).toBe(0);
    expect(human.out).toContain("repo wiki built");
    expect(human.out).toContain("entry points: src/index.ts");

    const unknown = await run(wikiSubcommand, ["nope", "--json"], cwd);
    expect(unknown.code).toBe(2);
    expect(unknown.json().ok).toBe(false);

    const help = await run(wikiSubcommand, ["--help"], cwd);
    expect(help.code).toBe(0);
    expect(help.out).toContain("usage: dirgha wiki build");
  });
});

describe("dirgha knowledge", () => {
  it("validates, lists, searches, shows, and attaches cards", async () => {
    const valid = await run(knowledgeSubcommand, ["validate", "--json"], cwd);
    expect(valid.code).toBe(0);
    expect(valid.json()).toMatchObject({
      ok: true,
      data: { valid: true, cards: 1, issues: [] },
    });

    const list = await run(knowledgeSubcommand, ["list", "--json"], cwd);
    expect(list.code).toBe(0);
    expect(JSON.stringify(list.json())).toContain("cli-arch");

    const search = await run(
      knowledgeSubcommand,
      ["search", "entry point", "--json"],
      cwd,
    );
    expect(search.code).toBe(0);
    expect(JSON.stringify(search.json())).toContain("cli-arch");

    const show = await run(knowledgeSubcommand, ["show", "cli-arch", "--json"], cwd);
    expect(show.code).toBe(0);
    expect(JSON.stringify(show.json())).toContain("Entry point is src/index.ts.");

    const attach = await run(
      knowledgeSubcommand,
      ["attach", "src/index.ts", "--json"],
      cwd,
    );
    expect(attach.code).toBe(0);
    const attachData = (attach.json() as { data: { context: string } }).data;
    expect(attachData.context).toContain("<knowledge_cards>");
    expect(attachData.context).toContain("### cli-arch");

    const none = await run(
      knowledgeSubcommand,
      ["attach", "docs/readme.md", "--json"],
      cwd,
    );
    expect(none.code).toBe(0);
    expect(JSON.stringify(none.json())).toContain('"cards":[]');
  });

  it("exits 1 with visible issues when a card is invalid", async () => {
    await writeFile(
      join(cwd, ".dirgha", "knowledge", "bad.md"),
      "---\nid: bad\n---\nmissing fields\n",
    );
    const res = await run(knowledgeSubcommand, ["validate", "--json"], cwd);
    expect(res.code).toBe(1);
    const envelope = res.json() as {
      data: { valid: boolean; issues: Array<{ path: string }> };
    };
    expect(envelope.data.valid).toBe(false);
    expect(envelope.data.issues.some((i) => i.path.endsWith("bad.md"))).toBe(true);
  });
});

describe("dirgha rules", () => {
  it("validates, lists, shows, and resolves with activation flags", async () => {
    const valid = await run(rulesSubcommand, ["validate", "--json"], cwd);
    expect(valid.code).toBe(0);
    expect(valid.json()).toMatchObject({
      ok: true,
      data: { valid: true, rules: 2, issues: [] },
    });

    const list = await run(rulesSubcommand, ["list", "--json"], cwd);
    expect(list.code).toBe(0);
    expect(JSON.stringify(list.json())).toContain("deploy-manual");

    const show = await run(rulesSubcommand, ["show", "ts-always", "--json"], cwd);
    expect(show.code).toBe(0);
    expect(JSON.stringify(show.json())).toContain("Use explicit return types.");

    const base = await run(
      rulesSubcommand,
      ["resolve", "src/index.ts", "--json"],
      cwd,
    );
    expect(base.code).toBe(0);
    const baseIds = (
      base.json() as { data: { rules: Array<{ id: string }> } }
    ).data.rules.map((r) => r.id);
    expect(baseIds).toEqual(["ts-always"]);

    const manual = await run(
      rulesSubcommand,
      ["resolve", "src/index.ts", "--include-manual", "--json"],
      cwd,
    );
    expect(manual.code).toBe(0);
    const manualIds = (
      manual.json() as { data: { rules: Array<{ id: string }> } }
    ).data.rules.map((r) => r.id);
    expect(manualIds).toEqual(["deploy-manual", "ts-always"]);

    const human = await run(rulesSubcommand, ["resolve", "src/index.ts"], cwd);
    expect(human.code).toBe(0);
    expect(human.out).toContain("<scoped_rules>");
  });

  it("reports missing target path as invalid argument", async () => {
    const res = await run(rulesSubcommand, ["resolve", "--json"], cwd);
    expect(res.code).toBe(2);
    expect(res.json().ok).toBe(false);
  });
});

describe("dirgha memory project", () => {
  it("appends, reads with path scope, and clears project memory", async () => {
    const add = await run(
      memorySubcommand,
      [
        "project",
        "add",
        "Use strict mode",
        "--path",
        "src/**",
        "--tag",
        "ts",
        "--json",
      ],
      cwd,
    );
    expect(add.code).toBe(0);
    const addJson = add.json() as {
      ok: boolean;
      data: { entry: { id: string; text: string; paths: string[]; tags: string[] } };
    };
    expect(addJson.ok).toBe(true);
    expect(addJson.data.entry).toMatchObject({
      id: "mem-1",
      text: "Use strict mode",
      paths: ["src/**"],
      tags: ["ts"],
    });

    const list = await run(
      memorySubcommand,
      ["project", "list", "--path", "src/app.ts", "--json"],
      cwd,
    );
    expect(list.code).toBe(0);
    expect(JSON.stringify(list.json())).toContain("Use strict mode");

    const miss = await run(
      memorySubcommand,
      ["project", "list", "--path", "docs/readme.md", "--json"],
      cwd,
    );
    expect(miss.code).toBe(0);
    expect(JSON.stringify(miss.json())).toContain('"entries":[]');

    const clear = await run(memorySubcommand, ["project", "clear", "--json"], cwd);
    expect(clear.code).toBe(0);
    const after = await run(
      memorySubcommand,
      ["project", "list", "--json"],
      cwd,
    );
    expect(JSON.stringify(after.json())).toContain('"entries":[]');
  });

  it("fails visibly on missing text and keeps global memory help intact", async () => {
    const missing = await run(
      memorySubcommand,
      ["project", "add", "--json"],
      cwd,
    );
    expect(missing.code).toBe(2);
    expect(missing.json().ok).toBe(false);

    const help = await run(memorySubcommand, ["--help"], cwd);
    expect(help.code).toBe(0);
    expect(help.out).toContain("dirgha memory project list");
  });
});
