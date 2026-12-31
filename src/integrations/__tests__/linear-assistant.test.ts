import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MockProvider } from "../../__tests__/fixtures/mock-provider.js";
import { createNativeLinearSessionHandler } from "../linear-assistant.js";
import { runLinearAssistant } from "../linear-assistant.js";
import type { LinearAssistantRunRequest } from "../linear-assistant.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createLinearTools, createLinearAssistantPolicy } from "../linear-assistant-tools.js";
import { createToolExecutor } from "../../tools/exec.js";

const cwd = path.resolve(".");
const item = { source: "linear", id: "linear:ABC-123", externalId: "ABC-123", title: "Test issue", description: "Description", url: "https://linear.test/ABC-123", status: "in_progress", priority: 1, labels: [], acceptance: [] };

function registryOnly(tools: ReturnType<typeof createLinearTools>) {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  return registry;
}

describe("Linear native assistant: grounded questions, actions, summaries and drafts", () => {
  it("answers from a real file observation instead of inventing repository details", async () => {
    const provider = new MockProvider([
      { type: "tool_use", name: "fs_read", input: { path: "package.json" } },
      { type: "text", content: "The workspace is @dirgha/code." },
    ]);
    const result = await runLinearAssistant("Which package is this?", { cwd, provider, model: "mock-model" });
    expect(result.text).toBe("The workspace is @dirgha/code.");
    expect((await readFile(`${cwd}/package.json`, "utf8"))).toContain("@dirgha/code");
    expect(result.activities.some((entry) => entry.tool === "fs_read" && entry.complete)).toBe(true);
    expect(result.activities.every((entry) => !entry.body?.includes("not permitted or failed"))).toBe(true);
  });

  it("summarizes only the provided evidence and never calls non-readOnly tools", async () => {
    const service = { get: vi.fn(), update: vi.fn(), comment: vi.fn() };
    const provider = new MockProvider([
      { type: "tool_use", name: "linear_comment", input: { id: "issue-uuid", body: "Do not post" } },
      { type: "text", content: "The draft was not posted; the mutation was denied." },
    ]);
    const result = await runLinearAssistant("Summarize this issue", {
      cwd, provider, model: "mock-model", mode: "summary", execute: true,
      allowNetwork: true, registry: registryOnly(createLinearTools({ service })),
    });
    expect(result.text).toContain("mutation was denied");
    expect(service.comment).not.toHaveBeenCalled();
  });

  it("denies draft mutations through the real executor, with the full bounded registry", async () => {
    const service = { get: vi.fn(), update: vi.fn(), comment: vi.fn() };
    const provider = new MockProvider([
      { type: "tool_use", name: "linear_comment", input: { id: "issue-uuid", body: "Do not post" } },
      { type: "text", content: "The draft was not posted; the tracker mutation was denied." },
    ]);
    const result = await runLinearAssistant("Draft a reply", {
      cwd, provider, model: "mock-model", mode: "draft", execute: true,
      allowNetwork: true, service, maxTurns: 3,
    });
    expect(service.comment).not.toHaveBeenCalled();
    expect(result.text).toContain("not posted");
    expect(result.activities.some((entry) => entry.tool === "linear_comment" && entry.body?.includes("not permitted or failed"))).toBe(true);
  });

  it("performs a permitted tracker action and reports its observed result", async () => {
    const service = {
      get: vi.fn(async () => item),
      update: vi.fn(async () => ({ ...item, status: "in_progress" as const })),
      comment: vi.fn(async () => {}),
    };
    const provider = new MockProvider([
      { type: "tool_use", name: "linear_update_issue", input: { id: "issue-uuid", status: "in_progress" } },
      { type: "text", content: "Updated ABC-123 to In Progress." },
    ]);
    const result = await runLinearAssistant("Start this issue", {
      cwd, provider, model: "mock-model", mode: "action", execute: true, allowNetwork: true, service,
    });
    expect(service.update).toHaveBeenCalledWith("issue-uuid", { status: "in_progress" });
    expect(result.text).toBe("Updated ABC-123 to In Progress.");
  });

  it("retains history per session and serializes only that session's prompts", async () => {
    const histories: string[][] = [];
    const runner = vi.fn(async (request: { history: readonly { role: string; content: string | object }[]; prompt: string }) => {
      histories.push(request.history.map((m) => `${m.role}:${String(m.content)}`));
      await new Promise((r) => setTimeout(r, 1));
      return `Observed: ${request.prompt.includes("First") ? "First" : request.prompt.includes("Second") ? "Second" : "Independent"}`;
    });
    const handler = createNativeLinearSessionHandler({ runner });
    const [first, second, other] = await Promise.all([
      handler.onSession({ sessionId: "same", action: "created", prompt: "First" }),
      handler.onSession({ sessionId: "same", action: "prompted", prompt: "Second", promptContext: "context" }),
      handler.onSession({ sessionId: "other", action: "created", prompt: "Independent" }),
    ]);
    expect(first.summary).toBe("Observed: First");
    expect(second.summary).toBe("Observed: Second");
    expect(other.summary).toBe("Observed: Independent");
    expect(histories.find((history) => history.length === 2)).toEqual(["user:First", "assistant:Observed: First"]);
    await handler.close();
  });

  it("stops a real pending runner and does not return a success outcome", async () => {
    let rejectRunner: ((error: Error) => void) | undefined;
    const runner = vi.fn((request: { signal: AbortSignal }) => {
      request.signal.addEventListener("abort", () => rejectRunner?.(new Error("aborted")), { once: true });
      return new Promise<string>((_resolve, reject) => { rejectRunner = reject; });
    });
    const handler = createNativeLinearSessionHandler({ runner });
    const pending = handler.onSession({ sessionId: "stop", action: "created", prompt: "Work" });
    await vi.waitFor(() => expect(runner).toHaveBeenCalled());
    expect(handler.stop("stop")).toBe(true);
    await expect(pending).resolves.toEqual({ summary: "Dirgha stopped this session.", stopped: true });
    await handler.close();
  });
  it("allows a new prompt after stopping a completed turn", async () => {
    const runner = vi.fn(async (request: LinearAssistantRunRequest) =>
      request.history.length === 0 ? "First answer" : "Follow-up answer");
    const handler = createNativeLinearSessionHandler({ runner });
    await expect(handler.onSession({ sessionId: "resume", action: "created", prompt: "First" }))
      .resolves.toEqual({ summary: "First answer" });
    expect(handler.stop("resume")).toBe(true);
    await expect(handler.onSession({ sessionId: "resume", action: "prompted", prompt: "Follow up" }))
      .resolves.toEqual({ summary: "Follow-up answer" });
    expect(runner).toHaveBeenCalledTimes(2);
    await handler.close();
  });

  it("aborts active work and does not start queued work during close", async () => {
    let rejectRunner: ((error: Error) => void) | undefined;
    const runner = vi.fn((request: LinearAssistantRunRequest) => {
      request.signal.addEventListener("abort", () => rejectRunner?.(new Error("aborted")), { once: true });
      return new Promise<string>((_resolve, reject) => { rejectRunner = reject; });
    });
    const publishActivity = vi.fn();
    const handler = createNativeLinearSessionHandler({ runner, publishActivity });
    const active = handler.onSession({ sessionId: "closing", action: "created", prompt: "First" });
    const queued = handler.onSession({ sessionId: "closing", action: "prompted", prompt: "Queued" });
    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce());
    const closing = handler.close();
    await expect(active).resolves.toEqual({ summary: "Dirgha stopped this session.", stopped: true });
    await expect(queued).resolves.toEqual({ summary: "Dirgha stopped this session.", stopped: true });
    await closing;
    expect(runner).toHaveBeenCalledOnce();
    expect(publishActivity).not.toHaveBeenCalled();
    await expect(handler.onSession({ sessionId: "closing", action: "prompted", prompt: "After close" }))
      .rejects.toThrow("shutting down");
  });

  it("retains the bounded prompt rather than the untruncated original", async () => {
    const requests: LinearAssistantRunRequest[] = [];
    const runner = vi.fn(async (request: LinearAssistantRunRequest) => {
      requests.push(request);
      return "Observed answer";
    });
    const handler = createNativeLinearSessionHandler({ runner });
    const bounded = `Long ${"x".repeat(20_000)}`.slice(0, 16_000);
    await handler.onSession({ sessionId: "bounded", action: "created", prompt: `Long ${"x".repeat(20_000)}` });
    await handler.onSession({ sessionId: "bounded", action: "prompted", prompt: "Follow up" });
    expect(requests[1]?.history[0]).toEqual({ role: "user", content: bounded });
    await handler.close();
  });
});

describe("Linear assistant issue tools and permissions", () => {
  it("reads a real identifier through injected fetches and permits an explicitly requested update", async () => {
    const calls: Array<{ body: string }> = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const input = JSON.parse(String(init?.body)) as { query: string };
      calls.push({ body: String(init?.body) });
      const response = input.query.includes("query WorkItem($id: String!)")
        ? { issue: {
            id: "issue-uuid", identifier: "ABC-123", title: "Checkout fails",
            description: "Current description", url: "https://example.invalid/issues/ABC-123",
            state: { type: "started", name: "In Progress" }, createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z", priority: 1, labels: { nodes: [] },
          } }
        : input.query.includes("query UserByName($name: String!)")
          ? { users: { nodes: [{ id: "owner-uuid", name: "Workspace Owner" }] } }
        : input.query.includes("mutation IssueUpdate")
          ? { issueUpdate: { success: true, issue: {
              id: "issue-uuid", identifier: "ABC-123", title: "Checkout fails",
              description: "Current description", url: "https://example.invalid/issues/ABC-123",
              state: { type: "started", name: "In Progress" }, createdAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z", priority: 2, labels: { nodes: [] },
              assignee: { name: "Workspace Owner" },
            } } }
          : { commentCreate: { success: true } };
      return new Response(JSON.stringify({ data: response }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const [read, update, comment] = createLinearTools({ accessToken: "token", fetchImpl: fetch as unknown as typeof globalThis.fetch });
    expect((await read!.execute({ id: "ABC-123" }, { cwd })).content).toContain("Checkout fails");
    expect((await update!.execute({ id: "ABC-123", priority: 2, assignee: "Workspace Owner" }, { cwd })).isError).not.toBe(true);
    expect((await comment!.execute({ id: "ABC-123", body: "Observed result" }, { cwd })).isError).not.toBe(true);
    expect(calls).toHaveLength(4);
    expect(calls[0]!.body).toContain("identifier");
    expect(calls[2]!.body).toContain('"priority":2');
    expect(calls[2]!.body).toContain('"assigneeId":"owner-uuid"');
    expect(calls[3]!.body).toContain("Observed result");
  });

  it("stops denied actions before execute through both enforcement paths", async () => {
    for (const mode of ["sync", "async"] as const) {
      const service = { get: vi.fn(), update: vi.fn(), comment: vi.fn() };
      const registry = registryOnly(createLinearTools({ service }));
      const permission = createLinearAssistantPolicy({ cwd, execute: false, allowNetwork: true });
      const call = { id: "call-1", name: "linear_comment", input: { id: "issue-uuid", body: "No" } };
      const result = mode === "sync"
        ? permission.checkCall?.(call)
        : (await permission.enforceCall?.(call, {}))?.decision;
      expect(result?.allowed).toBe(false);
      expect(result?.reason).toContain("require --execute and --allow-network");
      const executor = createToolExecutor({
        registry, cwd, sessionId: "denied", env: {}, approvalMode: "deny", permission,
      });
      expect((await executor.execute(call, new AbortController().signal)).isError).toBe(true);
      expect(service.comment).not.toHaveBeenCalled();
    }
  });

  it("does not expose shell or filesystem-write tools even with execution enabled", async () => {
    const provider = new MockProvider([{ type: "text", content: "Ready" }]);
    await runLinearAssistant("Hello", {
      cwd, provider, model: "mock-model", execute: true, allowNetwork: true,
      wrapRegistry: (registry) => {
        expect(registry.get("shell")).toBeUndefined();
        expect(registry.get("fs_write")).toBeUndefined();
        expect(registry.get("fs_edit")).toBeUndefined();
        return registry;
      },
    });
    const policy = createLinearAssistantPolicy({ cwd, execute: false, allowNetwork: false });
    expect(policy.checkCall({ name: "shell", input: { command: "pwd" } }).allowed).toBe(false);
  });

  it("rejects oversized comments and identifiers without a partial mutation", async () => {
    const service = { get: vi.fn(), update: vi.fn(), comment: vi.fn() };
    const [read, , comment] = createLinearTools({ service });
    const oversized = await comment!.execute({ id: "issue-uuid", body: "x".repeat(12_001) }, { cwd });
    expect(oversized.isError).toBe(true);
    expect(oversized.content).toContain("at most 12000 characters");
    const badId = await read!.execute({ id: "x".repeat(513) }, { cwd });
    expect(badId.isError).toBe(true);
    expect(service.comment).not.toHaveBeenCalled();
    expect(service.get).not.toHaveBeenCalled();
  });
});
