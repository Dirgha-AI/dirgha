import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  agentBoardJson,
  buildAgentBoard,
  defaultAgentBoardStorePath,
  renderAgentBoard,
} from "../board.js";
import { MemoryDashboardStore, type BackgroundAgentRecord } from "../background.js";

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function run(overrides: Partial<BackgroundAgentRecord>): BackgroundAgentRecord {
  const now = 1_700_000_000_000;
  return {
    id: "run-1",
    name: "reviewer",
    task: "review the diff",
    state: "running",
    tools: ["fs_read"],
    usage: { inputTokens: 10, outputTokens: 5 },
    lastLine: "checking src/a.ts",
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("buildAgentBoard", () => {
  it("combines runs, custom agents and commands with counts", async () => {
    const cwd = tempDir("dirgha-board-cwd-");
    const home = tempDir("dirgha-board-home-");
    write(
      cwd,
      ".dirgha/agents/reviewer.md",
      "---\nname: reviewer\ndescription: Read-only review\ntools: [fs_read, search_grep]\n---\nReview.\n",
    );
    write(
      home,
      ".dirgha/agents/helper.md",
      "---\nname: helper\ndescription: User helper\ntools: [fs_read]\n---\nHelp.\n",
    );
    write(
      cwd,
      ".dirgha/commands/fix.md",
      "---\nname: fix\ndescription: Fix an issue\narguments: [file, note]\n---\nFix $note in $file.\n",
    );
    const store = new MemoryDashboardStore([
      run({ id: "run-1", state: "running" }),
      run({ id: "run-2", state: "queued", name: "tester", task: "run tests" }),
      run({ id: "run-3", state: "completed", name: "docs", task: "update docs" }),
      run({ id: "run-4", state: "failed", name: "lint", task: "lint" }),
    ]);
    const board = await buildAgentBoard({
      cwd,
      userHome: home,
      store,
      knownTools: ["fs_read", "search_grep", "shell"],
    });
    expect(board.counts).toEqual({
      running: 1,
      queued: 1,
      done: 1,
      failed: 1,
      canceled: 0,
      agents: 2,
      commands: 1,
    });
    expect(board.runs.map((record) => record.id)).toEqual(["run-1", "run-2", "run-3", "run-4"]);
    expect(board.agents.map((agent) => [agent.name, agent.source, agent.tools])).toEqual([
      ["helper", "user", ["fs_read"]],
      ["reviewer", "project", ["fs_read", "search_grep"]],
    ]);
    expect(board.commands).toEqual([
      {
        name: "fix",
        description: "Fix an issue",
        arguments: ["file", "note"],
        source: "project",
        path: join(cwd, ".dirgha/commands/fix.md"),
      },
    ]);
    expect(board.errors).toEqual([]);
  });

  it("filters to active runs with activeOnly", async () => {
    const cwd = tempDir("dirgha-board-cwd-");
    const home = tempDir("dirgha-board-home-");
    const store = new MemoryDashboardStore([
      run({ id: "run-1", state: "running" }),
      run({ id: "run-2", state: "queued" }),
      run({ id: "run-3", state: "stop-requested" }),
      run({ id: "run-4", state: "completed" }),
      run({ id: "run-5", state: "canceled" }),
    ]);
    const board = await buildAgentBoard({ cwd, userHome: home, store, activeOnly: true });
    expect(board.runs.map((record) => record.id)).toEqual(["run-1", "run-2", "run-3"]);
    expect(board.counts.running).toBe(2);
    expect(board.counts.queued).toBe(1);
    expect(board.counts.done).toBe(1);
    expect(board.counts.canceled).toBe(1);
  });

  it("defaults knownTools to the built-in registry when none are passed", async () => {
    const cwd = tempDir("dirgha-board-cwd-");
    const home = tempDir("dirgha-board-home-");
    write(
      cwd,
      ".dirgha/agents/reviewer.md",
      "---\nname: reviewer\ndescription: Read-only review\ntools: [fs_read]\n---\nReview.\n",
    );
    write(
      cwd,
      ".dirgha/agents/all.md",
      '---\nname: all\ndescription: All tools\ntools: ["*"]\n---\nDo everything.\n',
    );
    const board = await buildAgentBoard({ cwd, userHome: home, store: new MemoryDashboardStore([]) });
    const byName = Object.fromEntries(board.agents.map((agent) => [agent.name, agent]));
    expect(byName.reviewer!.tools).toEqual(["fs_read"]);
    expect(byName.all!.tools.length).toBeGreaterThan(1);
    expect(byName.all!.tools).toContain("fs_read");
    expect(board.errors).toEqual([]);
  });

  it("lets a project agent override a user agent with the same name", async () => {
    const cwd = tempDir("dirgha-board-cwd-");
    const home = tempDir("dirgha-board-home-");
    write(
      home,
      ".dirgha/agents/shared.md",
      "---\nname: shared\ndescription: User version\ntools: [fs_read]\n---\nUser.\n",
    );
    write(
      cwd,
      ".dirgha/agents/shared.md",
      "---\nname: shared\ndescription: Project version\ntools: [fs_read]\n---\nProject.\n",
    );
    const board = await buildAgentBoard({
      cwd,
      userHome: home,
      store: new MemoryDashboardStore([]),
      knownTools: ["fs_read"],
    });
    expect(board.agents).toHaveLength(1);
    expect(board.agents[0]).toMatchObject({
      name: "shared",
      source: "project",
      description: "Project version",
    });
  });

  it("collects definition errors instead of throwing", async () => {
    const cwd = tempDir("dirgha-board-cwd-");
    const home = tempDir("dirgha-board-home-");
    write(cwd, ".dirgha/agents/broken.md", "no frontmatter here\n");
    write(cwd, ".dirgha/commands/broken.md", "also no frontmatter\n");
    const board = await buildAgentBoard({ cwd, userHome: home, store: new MemoryDashboardStore([]) });
    expect(board.agents).toEqual([]);
    expect(board.commands).toEqual([]);
    expect(board.errors.length).toBeGreaterThanOrEqual(2);
  });
});

describe("renderAgentBoard", () => {
  it("renders a readable board with runs, agents, commands and errors", async () => {
    const cwd = tempDir("dirgha-board-cwd-");
    const home = tempDir("dirgha-board-home-");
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
    const store = new MemoryDashboardStore([
      run({ id: "run-1", state: "running", task: "review the diff" }),
      run({ id: "run-2", state: "completed", name: "docs", task: "update docs" }),
    ]);
    const board = await buildAgentBoard({ cwd, userHome: home, store, knownTools: ["fs_read"] });
    const text = renderAgentBoard(board, { now: 1_700_000_060_000, width: 100 });
    expect(text).toContain("Agent board — 1 running, 0 queued, 1 done · 1 custom agent(s) · 1 command(s)");
    expect(text).toContain("Background runs (2)");
    expect(text).toContain("run-1");
    expect(text).toContain("task: review the diff");
    expect(text).toContain("Custom agents (1)");
    expect(text).toContain("reviewer  [project; fs_read]  Read-only review");
    expect(text).toContain("Custom commands (1)");
    expect(text).toContain("/fix <file>  [project]  Fix an issue");
  });

  it("truncates long tasks and lists definition errors in text output", async () => {
    const cwd = tempDir("dirgha-board-cwd-");
    const home = tempDir("dirgha-board-home-");
    write(cwd, ".dirgha/agents/broken.md", "no frontmatter here\n");
    const longTask = "x".repeat(400);
    const store = new MemoryDashboardStore([run({ id: "run-1", state: "running", task: longTask })]);
    const board = await buildAgentBoard({ cwd, userHome: home, store, knownTools: ["fs_read"] });
    const text = renderAgentBoard(board, { now: 1_700_000_060_000, width: 100 });
    expect(text).toContain("Definition errors (1)");
    expect(text).toContain("broken.md");
    const taskLine = text.split("\n").find((line) => line.includes("task: "))!;
    expect(taskLine.endsWith("…")).toBe(true);
    expect(taskLine.length).toBeLessThan(120);
    expect(taskLine).not.toContain(longTask);
  });

  it("renders empty sections with a hint", async () => {
    const cwd = tempDir("dirgha-board-cwd-");
    const home = tempDir("dirgha-board-home-");
    const board = await buildAgentBoard({ cwd, userHome: home, store: new MemoryDashboardStore([]) });
    const text = renderAgentBoard(board);
    expect(text).toContain("Background runs (0)");
    expect(text).toContain("none — add .dirgha/agents/<name>.md");
    expect(text).toContain("none — add .dirgha/commands/<name>.md");
  });

  it("exposes a JSON snapshot with counts, runs, agents, commands and errors", async () => {
    const cwd = tempDir("dirgha-board-cwd-");
    const home = tempDir("dirgha-board-home-");
    const store = new MemoryDashboardStore([run({ id: "run-1", state: "running" })]);
    const board = await buildAgentBoard({ cwd, userHome: home, store });
    const json = agentBoardJson(board) as {
      counts: { running: number };
      runs: Array<{ id: string }>;
      agents: unknown[];
      commands: unknown[];
      errors: unknown[];
    };
    expect(json.counts.running).toBe(1);
    expect(json.runs[0]!.id).toBe("run-1");
    expect(Array.isArray(json.agents)).toBe(true);
    expect(Array.isArray(json.commands)).toBe(true);
    expect(Array.isArray(json.errors)).toBe(true);
  });

  it("defaults the dashboard store to ~/.dirgha/agents/runs.json", () => {
    expect(defaultAgentBoardStorePath("/home/example")).toBe("/home/example/.dirgha/agents/runs.json");
  });
});
