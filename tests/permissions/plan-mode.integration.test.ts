import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fsReadTool } from "../../src/tools/fs-read.js";
import { fsWriteTool } from "../../src/tools/fs-write.js";
import { fsEditTool } from "../../src/tools/fs-edit.js";
import { shellTool } from "../../src/tools/shell.js";
import { transactionalWriteTool } from "../../src/tools/transactional-write.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createToolExecutor } from "../../src/tools/exec.js";
import { createRuntimePermissionEngine } from "../../src/safety/lokahi-runtime.js";
import { PROFILE_PRESETS } from "../../src/safety/modules-config.js";
import {
  createDecisionAudit,
  type DecisionAuditEntry,
} from "../../src/safety/decision-audit.js";
import { runAgentLoop } from "../../src/kernel/agent-loop.js";
import { createEventStream } from "../../src/kernel/event-stream.js";
import { MockProvider } from "../../src/__tests__/fixtures/mock-provider.js";
import { composeHooks, enforceMode } from "../../src/context/mode-enforcement.js";
import type { Mode } from "../../src/context/mode.js";

const dirs: string[] = [];
function tempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-plan-int-"));
  dirs.push(dir);
  writeFileSync(join(dir, "notes.txt"), "line one\nline two\n");
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeExecutor(cwd: string, mode: Mode, entries: DecisionAuditEntry[]) {
  const registry = createToolRegistry([
    fsReadTool,
    fsWriteTool,
    fsEditTool,
    shellTool,
    transactionalWriteTool,
  ]);
  const permission = createRuntimePermissionEngine({
    cwd,
    modules: structuredClone(PROFILE_PRESETS.developer),
    executionMode: mode,
  });
  const decisionAudit = createDecisionAudit({
    writer: async (entry) => {
      entries.push(entry as unknown as DecisionAuditEntry);
    },
  });
  const executor = createToolExecutor({
    registry,
    cwd,
    sessionId: "plan-int-session",
    permission,
    executionMode: mode,
    decisionAudit,
    writableRoots: [cwd],
    env: { PATH: process.env.PATH ?? "" },
  });
  return { executor, registry };
}

const signal = () => new AbortController().signal;

describe.each(["plan", "verify", "ask"] as const)(
  "%s mode blocks mutating tools even on direct executor calls",
  (mode) => {
    it("blocks fs_write/fs_edit/transactional_write/shell and audits plan_mode", async () => {
      const cwd = tempWorkspace();
      const entries: DecisionAuditEntry[] = [];
      const { executor } = makeExecutor(cwd, mode, entries);

      const write = await executor.execute(
        { id: "w1", name: "fs_write", input: { path: "direct.txt", content: "nope" } },
        signal(),
      );
      expect(write.isError).toBe(true);
      expect(write.content).toContain(mode.toUpperCase());
      expect(write.content).toContain("write tool");
      expect(existsSync(join(cwd, "direct.txt"))).toBe(false);

      const edit = await executor.execute(
        {
          id: "e1",
          name: "fs_edit",
          input: { path: "notes.txt", oldString: "line one", newString: "changed" },
        },
        signal(),
      );
      expect(edit.isError).toBe(true);
      expect(edit.content).toContain(mode.toUpperCase());
      expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toContain("line one");

      const tx = await executor.execute(
        {
          id: "t1",
          name: "transactional_write",
          input: { message: { role: "user", content: "nope" } },
        },
        signal(),
      );
      expect(tx.isError).toBe(true);
      expect(tx.content).toContain(mode.toUpperCase());

      const shell = await executor.execute(
        { id: "s1", name: "shell", input: { command: "echo hi > marker.txt" } },
        signal(),
      );
      expect(shell.isError).toBe(true);
      expect(shell.content).toContain(mode.toUpperCase());
      expect(existsSync(join(cwd, "marker.txt"))).toBe(false);

      const read = await executor.execute(
        { id: "r1", name: "fs_read", input: { path: "notes.txt" } },
        signal(),
      );
      expect(read.isError).toBe(false);
      expect(read.content).toContain("line one");

      const planEntries = entries.filter((e) => e.resolution === "plan_mode");
      expect(planEntries.map((e) => e.tool).sort()).toEqual([
        "fs_edit",
        "fs_write",
        "shell",
        "transactional_write",
      ]);
      expect(planEntries.every((e) => e.decision === "deny")).toBe(true);
      expect(planEntries.every((e) => e.mode === mode)).toBe(true);
      // The allowed read is audited too.
      expect(entries.some((e) => e.tool === "fs_read" && e.decision === "allow")).toBe(true);
    });
  },
);

describe("runAgentLoop in plan/verify/ask blocks writes and shells", () => {
  it.each(["plan", "verify", "ask"] as const)(
    "%s: mock provider write/shell calls never touch disk",
    async (mode) => {
      const cwd = tempWorkspace();
      const entries: DecisionAuditEntry[] = [];
      const { executor } = makeExecutor(cwd, mode, entries);
      const provider = new MockProvider([
        {
          type: "tool_use",
          name: "fs_write",
          input: { path: "loop-write.txt", content: "nope" },
        },
        {
          type: "tool_use",
          name: "shell",
          input: { command: "echo hi > loop-marker.txt" },
        },
        { type: "text", content: "done" },
      ]);
      const result = await runAgentLoop({
        sessionId: "loop-plan",
        model: "mock-model",
        messages: [{ role: "user", content: "do work" }],
        tools: [],
        maxTurns: 6,
        provider,
        toolExecutor: executor,
        events: createEventStream(),
        hooks: composeHooks(enforceMode(mode), undefined),
      });
      expect(result.stopReason).toBe("end_turn");
      expect(existsSync(join(cwd, "loop-write.txt"))).toBe(false);
      expect(existsSync(join(cwd, "loop-marker.txt"))).toBe(false);
      const serialized = JSON.stringify(result.messages);
      expect(serialized).toContain("MODE BLOCK");
      expect(serialized).toContain(mode.toUpperCase());
    },
  );
});

describe("act mode still works after approval", () => {
  it("requires approval for direct writes and succeeds with a one-shot grant", async () => {
    const cwd = tempWorkspace();
    const entries: DecisionAuditEntry[] = [];
    const { executor } = makeExecutor(cwd, "act", entries);

    const denied = await executor.execute(
      { id: "w1", name: "fs_write", input: { path: "act-direct.txt", content: "ok" } },
      signal(),
    );
    expect(denied.isError).toBe(true);
    expect(denied.content).toContain("Approval required");
    expect(existsSync(join(cwd, "act-direct.txt"))).toBe(false);

    const approved = await executor.execute(
      { id: "w2", name: "fs_write", input: { path: "act-direct.txt", content: "ok" } },
      signal(),
      { permissionApproved: true },
    );
    expect(approved.isError).toBe(false);
    expect(existsSync(join(cwd, "act-direct.txt"))).toBe(true);
    expect(entries.some((e) => e.tool === "fs_write" && e.decision === "ask")).toBe(true);
    expect(
      entries.some((e) => e.tool === "fs_write" && e.decision === "allow" && e.resolution === "prompt"),
    ).toBe(true);
  });

  it("runAgentLoop act mode executes fs_write after approve_once", async () => {
    const cwd = tempWorkspace();
    const entries: DecisionAuditEntry[] = [];
    const { executor } = makeExecutor(cwd, "act", entries);
    const provider = new MockProvider([
      {
        type: "tool_use",
        name: "fs_write",
        input: { path: "loop-act.txt", content: "approved" },
      },
      { type: "text", content: "done" },
    ]);
    let prompts = 0;
    const result = await runAgentLoop({
      sessionId: "loop-act",
      model: "mock-model",
      messages: [{ role: "user", content: "write" }],
      tools: [],
      maxTurns: 4,
      provider,
      toolExecutor: executor,
      events: createEventStream(),
      approvalBus: {
        requiresApproval: () => true,
        request: async () => {
          prompts++;
          return "approve_once";
        },
      },
    });
    expect(result.stopReason).toBe("end_turn");
    expect(prompts).toBe(1);
    expect(existsSync(join(cwd, "loop-act.txt"))).toBe(true);
    expect(readFileSync(join(cwd, "loop-act.txt"), "utf8")).toBe("approved");
  });
});
