import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { AgentEvent, Provider, StreamRequest } from "../../kernel/types.js";
import { createToolRegistry } from "../../tools/registry.js";
import { builtInTools } from "../../tools/index.js";
import { IsolatedSubagentRuntime } from "../isolation.js";
import { runArena, selectArenaWinner, type ArenaCandidate } from "../arena.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function promptKey(req: StreamRequest): string {
  const first = req.messages.find((m) => m.role === "user");
  return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content);
}

/** Writes result.txt with a marker derived from the prompt, then finishes. */
class ArenaProvider implements Provider {
  readonly id = "arena-test";
  private readonly counters = new Map<string, number>();

  supportsTools(): boolean {
    return true;
  }

  supportsThinking(): boolean {
    return false;
  }

  async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    const key = promptKey(req);
    const call = this.counters.get(key) ?? 0;
    this.counters.set(key, call + 1);
    const marker = /variant (\w+)/.exec(key)?.[1] ?? "unknown";
    if (req.signal?.aborted) return;
    if (call === 0) {
      const input = { path: "result.txt", content: `${marker}\n` };
      yield { type: "toolcall_start", id: `write-${marker}`, name: "fs_write" };
      yield { type: "toolcall_delta", id: `write-${marker}`, deltaJson: JSON.stringify(input) };
      yield { type: "toolcall_end", id: `write-${marker}`, input };
      yield { type: "usage", inputTokens: 1, outputTokens: 1 };
      return;
    }
    yield { type: "text_start" };
    yield { type: "text_delta", delta: `done-${marker}` };
    yield { type: "text_end" };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

function fakeCandidate(id: string, score: number, status: ArenaCandidate["report"]["status"] = "completed"): ArenaCandidate {
  return {
    id,
    variant: { id },
    report: {
      contractVersion: 1,
      childId: id,
      parentSessionId: "p",
      status,
      output: "",
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 },
      transcript: [],
      stopReason: "end_turn",
      sessionId: id,
      workspace: { path: "/x", root: "/x", kind: "temp-copy", cleaned: false },
      steerDelivered: [],
      startedAt: 0,
      completedAt: 0,
    },
    workspace: { id } as ArenaCandidate["workspace"],
    diff: "",
    changedFiles: [],
    score,
  };
}

describe("subagent arena", () => {
  let dir: string;
  let repo: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-arena-"));
    repo = join(dir, "repo");
    await mkdir(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    await writeFile(join(repo, "README.md"), "# arena\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("selectArenaWinner is deterministic: score desc, variant order, then id", () => {
    const candidates = [
      fakeCandidate("alpha", 5),
      fakeCandidate("beta", 5),
      fakeCandidate("gamma", 7),
      fakeCandidate("failed", 100, "failed"),
    ];
    expect(selectArenaWinner(candidates)?.id).toBe("gamma");

    const tied = [fakeCandidate("b", 5), fakeCandidate("a", 5)];
    expect(selectArenaWinner(tied)?.id).toBe("b");

    expect(selectArenaWinner([fakeCandidate("x", 100, "failed")])).toBeNull();
  });

  it("runs the same task in isolated worktrees, selects by rubric, keeps main clean, and applies only on approval", async () => {
    const registry = createToolRegistry([
      ...builtInTools.filter((t) => t.name === "fs_write"),
    ]);
    const runtime = new IsolatedSubagentRuntime({
      registry,
      provider: new ArenaProvider(),
      defaultModel: "mock-model",
      parentSessionId: "parent-arena",
      sourceDir: repo,
      maxConcurrent: 3,
    });

    const arena = await runArena({
      runtime,
      task: "write result.txt",
      variants: [
        { id: "alpha", prompt: "variant alpha" },
        { id: "beta", prompt: "variant beta" },
        { id: "gamma", prompt: "variant gamma" },
      ],
      score: (c) => (c.variant.id === "beta" ? 30 : c.variant.id === "gamma" ? 20 : 10),
    });

    expect(arena.candidates).toHaveLength(3);
    for (const c of arena.candidates) {
      expect(c.report.status).toBe("completed");
      expect(c.workspace.kind).toBe("git-worktree");
      expect(c.changedFiles).toContain("result.txt");
      expect(c.diff).toContain("+++ b/result.txt");
      expect(c.diff).toContain(`+${c.id}`);
    }
    expect(new Set(arena.candidates.map((c) => c.workspace.path)).size).toBe(3);
    expect(arena.winner?.id).toBe("beta");
    expect(arena.winner?.score).toBe(30);
    expect(arena.losersCleaned.sort()).toEqual(["alpha", "gamma"]);

    // Losers cleaned; winner retained; main worktree untouched and clean.
    for (const c of arena.candidates) {
      if (c.id === "beta") {
        expect(existsSync(c.workspace.path)).toBe(true);
        expect(await readFile(join(c.workspace.path, "result.txt"), "utf8")).toBe("beta\n");
      } else {
        expect(existsSync(c.workspace.path)).toBe(false);
        expect(existsSync(c.workspace.root)).toBe(false);
      }
    }
    expect(git(repo, "status", "--porcelain").trim()).toBe("");
    expect(existsSync(join(repo, "result.txt"))).toBe(false);

    // Explicit approval gate: unapproved apply is a no-op.
    const denied = await arena.applyWinner({ approved: false });
    expect(denied.applied).toBe(false);
    expect(denied.reason).toMatch(/approval/i);
    expect(existsSync(join(repo, "result.txt"))).toBe(false);
    expect(git(repo, "status", "--porcelain").trim()).toBe("");

    const applied = await arena.applyWinner({ approved: true, message: "arena: beta" });
    expect(applied.applied).toBe(true);
    expect(applied.result?.success).toBe(true);
    expect(applied.result?.appliedFiles).toContain("result.txt");
    expect(await readFile(join(repo, "result.txt"), "utf8")).toBe("beta\n");
    expect(arena.winner!.workspace.cleaned).toBe(true);
    expect(existsSync(arena.winner!.workspace.path)).toBe(false);

    await arena.cleanup();
    expect(git(repo, "worktree", "list", "--porcelain").trim().split(/\n\s*\n/)).toHaveLength(1);
    expect(git(repo, "branch", "--list", "subagent/*").trim()).toBe("");
    await runtime.cleanupAll();
  });
});
