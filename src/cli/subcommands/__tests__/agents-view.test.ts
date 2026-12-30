import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runAgents } from "../agents.js";

const savedHome = process.env.HOME;
let home: string;
let cwd: string;
const roots: string[] = [];

function write(root: string, rel: string, content: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function capture(): { out: string[]; restore(): void } {
  const out: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  return { out, restore: () => spy.mockRestore() };
}

const now = 1_700_000_000_000;

function record(id: string, state: string, name = "reviewer"): Record<string, unknown> {
  return {
    id,
    name,
    task: `task for ${id}`,
    state,
    tools: ["fs_read"],
    usage: { inputTokens: 10, outputTokens: 5 },
    lastLine: "working",
    createdAt: now,
    startedAt: now,
    updatedAt: now,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dirgha-agents-view-home-"));
  cwd = mkdtempSync(join(tmpdir(), "dirgha-agents-view-cwd-"));
  roots.push(home, cwd);
  process.env.HOME = home;
  write(
    home,
    ".dirgha/agents/runs.json",
    JSON.stringify({
      version: 1,
      updatedAt: now,
      agents: [
        record("run-1", "running"),
        record("run-2", "queued", "tester"),
        record("run-3", "completed", "docs"),
      ],
    }),
  );
  write(
    cwd,
    ".dirgha/agents/reviewer.md",
    "---\nname: reviewer\ndescription: Read-only review\ntools: [fs_read]\n---\nReview.\n",
  );
  write(
    cwd,
    ".dirgha/commands/fix.md",
    "---\nname: fix\ndescription: Fix an issue\narguments: [file]\n---\nFix $file.\n",
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env.HOME = savedHome;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("dirgha agents view", () => {
  it("prints a JSON board with counts, runs, agents and commands", async () => {
    const cap = capture();
    try {
      const code = await runAgents(["view", "--json"], { cwd });
      expect(code).toBe(0);
      const parsed = JSON.parse(cap.out.join("")) as {
        counts: { running: number; queued: number; done: number; agents: number; commands: number };
        runs: Array<{ id: string }>;
        agents: Array<{ name: string; tools: string[] }>;
        commands: Array<{ name: string; arguments: string[] }>;
        errors: unknown[];
      };
      expect(parsed.counts).toMatchObject({ running: 1, queued: 1, done: 1, agents: 1, commands: 1 });
      expect(parsed.runs.map((entry) => entry.id)).toEqual(["run-1", "run-2", "run-3"]);
      expect(parsed.agents[0]).toMatchObject({ name: "reviewer", tools: ["fs_read"] });
      expect(parsed.commands[0]).toMatchObject({ name: "fix", arguments: ["file"] });
      expect(parsed.errors).toEqual([]);
    } finally {
      cap.restore();
    }
  });

  it("filters to active runs with --active", async () => {
    const cap = capture();
    try {
      const code = await runAgents(["view", "--active", "--json"], { cwd });
      expect(code).toBe(0);
      const parsed = JSON.parse(cap.out.join("")) as {
        counts: { running: number; queued: number; done: number };
        runs: Array<{ id: string }>;
      };
      expect(parsed.runs.map((entry) => entry.id)).toEqual(["run-1", "run-2"]);
      expect(parsed.counts).toMatchObject({ running: 1, queued: 1, done: 1 });
    } finally {
      cap.restore();
    }
  });

  it("prints a readable text board", async () => {
    const cap = capture();
    try {
      const code = await runAgents(["view"], { cwd });
      expect(code).toBe(0);
      const text = cap.out.join("");
      expect(text).toContain("Agent board — 1 running, 1 queued, 1 done · 1 custom agent(s) · 1 command(s)");
      expect(text).toContain("Background runs (3)");
      expect(text).toContain("Custom agents (1)");
      expect(text).toContain("reviewer  [project; fs_read]  Read-only review");
      expect(text).toContain("Custom commands (1)");
      expect(text).toContain("/fix <file>  [project]  Fix an issue");
    } finally {
      cap.restore();
    }
  });

  it("exits 1 and lists definition errors when a definition is broken", async () => {
    write(cwd, ".dirgha/agents/broken.md", "no frontmatter here\n");
    const cap = capture();
    try {
      const code = await runAgents(["view"], { cwd });
      expect(code).toBe(1);
      expect(cap.out.join("")).toContain("Definition errors (1)");
    } finally {
      cap.restore();
    }
    const jsonCap = capture();
    try {
      const code = await runAgents(["view", "--json"], { cwd });
      expect(code).toBe(1);
      const parsed = JSON.parse(jsonCap.out.join("")) as { errors: unknown[] };
      expect(parsed.errors.length).toBeGreaterThanOrEqual(1);
    } finally {
      jsonCap.restore();
    }
  });

  it("lists view in the help text", async () => {
    const cap = capture();
    try {
      const code = await runAgents(["--help"], { cwd });
      expect(code).toBe(0);
      expect(cap.out.join("")).toContain("dirgha agents view [--active] [--json]");
    } finally {
      cap.restore();
    }
  });
});
