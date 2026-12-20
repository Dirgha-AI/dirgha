import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type {
  AgentEvent,
  Provider,
  StreamRequest,
  ToolResult,
} from "../../kernel/types.js";
import type { Tool } from "../../tools/registry.js";
import { createToolRegistry } from "../../tools/registry.js";
import { builtInTools } from "../../tools/index.js";
import {
  IsolatedSubagentRuntime,
  type IsolatedChildHandle,
} from "../isolation.js";
import {
  buildIsolatedEnvironment,
  createIsolatedWorkspace,
  isSensitiveEnvKey,
} from "../workspace.js";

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

async function makeRepo(): Promise<{ dir: string; repo: string }> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-iso-"));
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  await writeFile(join(repo, "README.md"), "# parent\n", "utf8");
  await writeFile(join(repo, "secret.txt"), "PARENT-ONLY-SECRET\n", "utf8");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  return { dir, repo };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

type Step =
  | { kind: "tool"; name: string; input: unknown; id: string }
  | { kind: "text"; text: string };

function promptKey(req: StreamRequest): string {
  const first = req.messages.find((m) => m.role === "user");
  return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content);
}

class ScriptedProvider implements Provider {
  readonly id = "scripted-test";
  private readonly counters = new Map<string, number>();
  active = 0;
  maxActive = 0;

  constructor(
    private readonly stepFor: (
      req: StreamRequest,
      callIndex: number,
      key: string,
    ) => Step,
    private readonly delayMs = 0,
  ) {}

  supportsTools(): boolean {
    return true;
  }

  supportsThinking(): boolean {
    return false;
  }

  async *stream(req: StreamRequest): AsyncIterable<AgentEvent> {
    const key = promptKey(req);
    const callIndex = this.counters.get(key) ?? 0;
    this.counters.set(key, callIndex + 1);
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (this.delayMs > 0) await sleep(this.delayMs);
      if (req.signal?.aborted) return;
      const step = this.stepFor(req, callIndex, key);
      if (step.kind === "text") {
        yield { type: "text_start" };
        yield { type: "text_delta", delta: step.text };
        yield { type: "text_end" };
        yield { type: "usage", inputTokens: 1, outputTokens: 1 };
      } else {
        const json = JSON.stringify(step.input);
        yield { type: "toolcall_start", id: step.id, name: step.name };
        yield { type: "toolcall_delta", id: step.id, deltaJson: json };
        yield { type: "toolcall_end", id: step.id, input: step.input };
        yield { type: "usage", inputTokens: 1, outputTokens: 1 };
      }
    } finally {
      this.active--;
    }
  }
}

function probeTool(
  records: Array<{ sessionId: string; cwd: string; env: Record<string, string> }>,
): Tool {
  return {
    name: "probe",
    description: "Record tool context for isolation assertions.",
    inputSchema: { type: "object", properties: {} },
    async execute(_input, ctx): Promise<ToolResult> {
      records.push({
        sessionId: ctx.sessionId,
        cwd: ctx.cwd,
        env: { ...ctx.env },
      });
      return { content: "probed", isError: false };
    },
  };
}

describe("isolated subagent runtime", () => {
  let dir: string;
  let repo: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    const made = await makeRepo();
    dir = made.dir;
    repo = made.repo;
    savedEnv.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
    savedEnv.DIRGHA_PARENT_SECRET = process.env.DIRGHA_PARENT_SECRET;
    process.env.OPENAI_API_KEY = "sk-parent-secret";
    process.env.DIRGHA_PARENT_SECRET = "top-secret-value";
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("runs 3 concurrent children with isolated workspaces, env, and no cross-read/write", async () => {
    const probes: Array<{ sessionId: string; cwd: string; env: Record<string, string> }> = [];
    const registry = createToolRegistry([
      ...builtInTools.filter((t) => t.name === "fs_read" || t.name === "fs_write"),
      probeTool(probes),
    ]);
    const secretPath = join(repo, "secret.txt");
    const provider = new ScriptedProvider((_req, callIndex, key) => {
      const idx = /child-(\d+)/.exec(key)?.[1] ?? "0";
      const base = `/call-${idx}`;
      switch (callIndex) {
        case 0:
          // Attempt to read a parent file outside the child workspace.
          return { kind: "tool", name: "fs_read", input: { path: secretPath }, id: `${base}-read` };
        case 1:
          // Attempt to write outside the child workspace.
          return {
            kind: "tool",
            name: "fs_write",
            input: { path: join(repo, `escaped-${idx}.txt`), content: "escape" },
            id: `${base}-escape-write`,
          };
        case 2:
          return {
            kind: "tool",
            name: "fs_write",
            input: { path: `child-${idx}.txt`, content: `from-child-${idx}` },
            id: `${base}-write`,
          };
        case 3:
          return { kind: "tool", name: "probe", input: {}, id: `${base}-probe` };
        default:
          return { kind: "text", text: `done-child-${idx}` };
      }
    }, 40);

    const runtime = new IsolatedSubagentRuntime({
      registry,
      provider,
      defaultModel: "mock-model",
      parentSessionId: "parent-1",
      sourceDir: repo,
      maxConcurrent: 3,
    });

    const handles: IsolatedChildHandle[] = await Promise.all(
      [0, 1, 2].map((i) =>
        runtime.spawn({
          prompt: `child-${i}: create your own file`,
          toolAllowlist: ["fs_read", "fs_write", "probe"],
          maxTurns: 10,
          retainWorkspace: true,
        }),
      ),
    );

    const reports = await Promise.all(handles.map((h) => h.report));
    expect(reports.map((r) => r.status)).toEqual(["completed", "completed", "completed"]);
    expect(provider.maxActive).toBeGreaterThanOrEqual(3);

    // Distinct workspace, HOME, TMPDIR, and session per child.
    expect(probes).toHaveLength(3);
    expect(new Set(probes.map((p) => p.cwd)).size).toBe(3);
    expect(new Set(probes.map((p) => p.env.HOME)).size).toBe(3);
    expect(new Set(probes.map((p) => p.env.TMPDIR)).size).toBe(3);
    expect(new Set(probes.map((p) => p.sessionId)).size).toBe(3);
    for (const p of probes) {
      expect(p.cwd.startsWith(repo)).toBe(false);
      expect(p.env.HOME?.startsWith(p.cwd)).toBe(false);
      expect(p.env.HOME).toBeTruthy();
      expect(p.env.TMPDIR).toBeTruthy();
      expect(p.env.OPENAI_API_KEY).toBeUndefined();
      expect(p.env.DIRGHA_PARENT_SECRET).toBeUndefined();
      expect(p.env.PWD).toBe(p.cwd);
    }

    // Each child sees only its own write; no cross-write or parent escape.
    for (let i = 0; i < 3; i++) {
      const ws = handles[i]!.workspace!;
      expect(ws.kind).toBe("git-worktree");
      expect(existsSync(ws.path)).toBe(true);
      expect(await readFile(join(ws.path, `child-${i}.txt`), "utf8")).toBe(`from-child-${i}`);
      for (let j = 0; j < 3; j++) {
        if (j === i) continue;
        expect(existsSync(join(ws.path, `child-${j}.txt`))).toBe(false);
      }
      expect(existsSync(join(repo, `escaped-${i}.txt`))).toBe(false);
    }
    expect(await readFile(join(repo, "secret.txt"), "utf8")).toBe("PARENT-ONLY-SECRET\n");
    for (const r of reports) {
      const flat = JSON.stringify(r.transcript);
      expect(flat).toContain("path escapes workspace");
      expect(flat).not.toContain("PARENT-ONLY-SECRET");
      expect(flat).not.toContain("sk-parent-secret");
      expect(flat).not.toContain("top-secret-value");
      expect(r.workspace.kind).toBe("git-worktree");
    }

    // Parent worktree untouched and clean while children ran elsewhere.
    expect(git(repo, "status", "--porcelain").trim()).toBe("");

    const roots = handles.map((h) => h.workspace!.root);
    await runtime.cleanupAll();
    for (const root of roots) expect(existsSync(root)).toBe(false);
    expect(git(repo, "worktree", "list", "--porcelain").trim().split(/\n\s*\n/)).toHaveLength(1);
    expect(git(repo, "branch", "--list", "subagent/*").trim()).toBe("");
  });

  it("cancels all children and cleans workspaces/processes when the parent aborts", async () => {
    const registry = createToolRegistry([
      ...builtInTools.filter((t) => t.name === "shell"),
    ]);
    const provider = new ScriptedProvider((_req, callIndex) => {
      if (callIndex === 0) {
        return {
          kind: "tool",
          name: "shell",
          input: { command: "echo $$ > pid.txt; sleep 10", timeoutMs: 20000 },
          id: "sleep-call",
        };
      }
      return { kind: "text", text: "should not finish" };
    });

    const parent = new AbortController();
    const runtime = new IsolatedSubagentRuntime({
      registry,
      provider,
      defaultModel: "mock-model",
      parentSessionId: "parent-cancel",
      sourceDir: repo,
      parentSignal: parent.signal,
    });

    const handle = await runtime.spawn({ prompt: "start a long shell", maxTurns: 4 });
    const wsPath = handle.workspace!.path;
    const wsRoot = handle.workspace!.root;
    await waitFor(() => existsSync(join(wsPath, "pid.txt")));
    const pid = Number((await readFile(join(wsPath, "pid.txt"), "utf8")).trim());
    expect(pid).toBeGreaterThan(0);

    parent.abort();
    const report = await handle.report;
    await runtime.cancelAll("parent_cancelled");

    expect(report.status).toBe("cancelled");
    expect(report.stopReason).toBe("aborted");
    expect(report.error).toBe("parent_cancelled");
    expect(existsSync(wsPath)).toBe(false);
    expect(existsSync(wsRoot)).toBe(false);

    // The shell process group must be gone (no orphan).
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 5000);
    expect(git(repo, "status", "--porcelain").trim()).toBe("");
  });

  it("delivers a mid-run steer message to a running child and records it in the transcript", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gatedTool: Tool = {
      name: "gated",
      description: "Wait until the test releases the gate.",
      inputSchema: { type: "object", properties: {} },
      async execute(): Promise<ToolResult> {
        markStarted();
        await gate;
        return { content: "gate-released", isError: false };
      },
    };
    const registry = createToolRegistry([gatedTool]);
    const seenCalls: string[][] = [];
    const provider = new ScriptedProvider((req, callIndex) => {
      seenCalls.push(
        req.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))),
      );
      if (callIndex === 0) {
        return { kind: "tool", name: "gated", input: {}, id: "gated-1" };
      }
      return { kind: "text", text: "steered-done" };
    });

    const runtime = new IsolatedSubagentRuntime({
      registry,
      provider,
      defaultModel: "mock-model",
      parentSessionId: "parent-steer",
      sourceDir: repo,
    });

    const handle = await runtime.spawn({
      prompt: "work on the task",
      toolAllowlist: ["gated"],
      maxTurns: 4,
      retainWorkspace: true,
    });
    await started;
    expect(handle.status).toBe("running");
    expect(handle.steer("please verify the tests")).toBe(true);
    expect(handle.steer("   ")).toBe(false);
    releaseGate();

    const report = await handle.report;
    expect(report.status).toBe("completed");
    expect(report.output).toBe("steered-done");
    expect(report.steerDelivered).toEqual(["please verify the tests"]);

    const steerMsg = report.transcript.find(
      (m) => m.role === "user" && typeof m.content === "string" && m.content.includes("please verify the tests"),
    );
    expect(steerMsg?.content).toBe("[steer] please verify the tests");
    expect(seenCalls.some((msgs) => msgs.some((m) => m.includes("[steer] please verify the tests")))).toBe(true);

    // The child session JSONL also contains the steer message.
    const sessionFile = join(handle.workspace!.sessionDir, `${report.sessionId}.jsonl`);
    const sessionText = await readFile(sessionFile, "utf8");
    expect(sessionText).toContain("please verify the tests");

    expect(handle.steer("too late")).toBe(false);
    await runtime.cleanupAll();
  });

  it("falls back to a temp-copy workspace with allowlisted env outside git", async () => {
    const plain = join(dir, "plain");
    await mkdir(plain, { recursive: true });
    await writeFile(join(plain, "note.txt"), "source\n", "utf8");
    const ws = await createIsolatedWorkspace({ id: "copy child", sourceDir: plain });
    expect(ws.kind).toBe("temp-copy");
    expect(await readFile(join(ws.path, "note.txt"), "utf8")).toBe("source\n");

    await writeFile(join(ws.path, "note.txt"), "changed\n", "utf8");
    expect(await readFile(join(plain, "note.txt"), "utf8")).toBe("source\n");

    const env = buildIsolatedEnvironment(ws, {
      PATH: "/usr/bin",
      HOME: "/parent/home",
      TMPDIR: "/parent/tmp",
      OPENAI_API_KEY: "secret",
      DIRGHA_PARENT_SECRET: "secret",
      RANDOM_PARENT_VAR: "nope",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe(ws.homeDir);
    expect(env.TMPDIR).toBe(ws.tmpDir);
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.DIRGHA_PARENT_SECRET).toBeUndefined();
    expect(env.RANDOM_PARENT_VAR).toBeUndefined();
    expect(isSensitiveEnvKey("SOME_TOKEN")).toBe(true);
    expect(isSensitiveEnvKey("PATH")).toBe(false);

    await ws.cleanup();
    expect(ws.cleaned).toBe(true);
    expect(existsSync(ws.root)).toBe(false);
    // Idempotent cleanup.
    await ws.cleanup();
    await expect(stat(ws.path)).rejects.toThrow();
  });
});
