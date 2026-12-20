import { describe, expect, it, vi } from "vitest";

import type { TurnStatus } from "../../../generated/app-server";
import type {
  AnyRpcNotification,
  ClientRuntime,
} from "../../../rpc/contracts";
import type { InlineEditRequest } from "./inlineEdit";
import { createRuntimeInlineEditAdapter } from "./runtimeInlineEditAdapter";

const request: InlineEditRequest = {
  document: "const a = 1;\nconst b = 2;",
  selection: { start: 0, end: 12 },
  cursor: 0,
  filePath: "src/math.ts",
  language: "typescript",
  prompt: "rename a to total",
  selectedText: "const a = 1;",
  editRange: { start: 0, end: 12 },
};

function fakeRuntime() {
  const listeners = new Set<(note: AnyRpcNotification) => void>();
  const state = {
    turnStatus: "running" as TurnStatus,
    errorMessage: null as string | null,
  };
  const request = vi.fn(
    async (method: string, params: Record<string, unknown>) => {
      void params;
      switch (method) {
        case "thread/start":
          return { thread: { id: "inline-thread-1" } };
        case "thread/permission/update":
          return { thread: { id: "inline-thread-1" } };
        case "turn/start":
          return {
            turn: {
              id: "inline-turn-1",
              status: state.turnStatus,
              errorMessage: state.errorMessage,
            },
            items: [],
            approvals: [],
          };
        case "turn/read":
          return {
            turn: {
              id: "inline-turn-1",
              status: state.turnStatus,
              errorMessage: state.errorMessage,
            },
            items: [
              {
                id: "item-1",
                kind: "assistant_message",
                payload: { text: "fallback from the log" },
              },
            ],
            approvals: [],
          };
        case "turn/interrupt":
          return {
            accepted: true,
            turn: { id: "inline-turn-1", status: "interrupted" },
          };
        case "thread/delete":
          return { removed: true };
        default:
          throw new Error(`unexpected method ${method}`);
      }
    },
  );
  const runtime = {
    request,
    onNotification: async (listener: (note: AnyRpcNotification) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as ClientRuntime;

  const notify = (note: AnyRpcNotification) => {
    for (const listener of [...listeners]) listener(note);
  };
  const delta = (text: string) =>
    notify({
      jsonrpc: "2.0",
      method: "item.delta",
      params: {
        threadId: "inline-thread-1",
        turnId: "inline-turn-1",
        itemId: "item-1",
        channel: "text",
        offset: 0,
        nextOffset: text.length,
        delta: text,
      },
    } as AnyRpcNotification);
  const completed = () =>
    notify({
      jsonrpc: "2.0",
      method: "turn.completed",
      params: {
        eventId: "event-1",
        sequence: 1,
        type: "turn.completed",
        threadId: "inline-thread-1",
        turnId: "inline-turn-1",
        itemId: null,
        timestamp: "2026-12-20T00:00:00Z",
        payload: {},
      },
    } as AnyRpcNotification);

  return { runtime, request, state, delta, completed, listeners };
}

async function started(fake: ReturnType<typeof fakeRuntime>) {
  await vi.waitFor(() =>
    expect(fake.request.mock.calls.some((call) => call[0] === "turn/start")).toBe(
      true,
    ),
  );
}

describe("createRuntimeInlineEditAdapter", () => {
  it("runs one read-only ephemeral Session and streams text deltas", async () => {
    const fake = fakeRuntime();
    const adapter = createRuntimeInlineEditAdapter(fake.runtime, {
      projectId: "project-1",
      workspacePath: "/workspace",
    });
    const controller = new AbortController();
    const chunks: string[] = [];
    const run = adapter(request, {
      signal: controller.signal,
      onChunk: (chunk) => chunks.push(chunk),
    });
    await started(fake);

    fake.delta("```ts\nconst total");
    fake.delta(" = 1;\n```");
    fake.state.turnStatus = "completed";
    fake.completed();

    await expect(run).resolves.toBe("const total = 1;");
    expect(chunks).toEqual(["```ts\nconst total", " = 1;\n```"]);

    const methods = fake.request.mock.calls.map((call) => call[0]);
    expect(methods).toEqual(
      expect.arrayContaining([
        "thread/start",
        "thread/permission/update",
        "turn/start",
        "turn/read",
        "thread/delete",
      ]),
    );
    const permission = fake.request.mock.calls.find(
      (call) => call[0] === "thread/permission/update",
    );
    expect(permission?.[1]).toMatchObject({ accessPreset: "read_only" });
    const turnStart = fake.request.mock.calls.find(
      (call) => call[0] === "turn/start",
    );
    const prompt = String((turnStart?.[1] as { prompt?: string }).prompt);
    expect(prompt).toContain("Instruction: rename a to total");
    expect(prompt).toContain("const a = 1;");
    expect(fake.listeners.size).toBe(0);
  });

  it("aborts with an interrupt and still deletes the Session", async () => {
    const fake = fakeRuntime();
    const adapter = createRuntimeInlineEditAdapter(fake.runtime, {
      projectId: "project-1",
    });
    const controller = new AbortController();
    const run = adapter(request, {
      signal: controller.signal,
      onChunk: () => {},
    });
    await started(fake);
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    const methods = fake.request.mock.calls.map((call) => call[0]);
    expect(methods).toContain("turn/interrupt");
    expect(methods).toContain("thread/delete");
  });

  it("rejects a failed turn with the server's message", async () => {
    const fake = fakeRuntime();
    const adapter = createRuntimeInlineEditAdapter(fake.runtime, {
      projectId: "project-1",
    });
    const controller = new AbortController();
    const run = adapter(request, {
      signal: controller.signal,
      onChunk: () => {},
    });
    await started(fake);
    fake.state.turnStatus = "failed";
    fake.state.errorMessage = "model unavailable";
    fake.completed();
    await expect(run).rejects.toThrow("model unavailable");
    const methods = fake.request.mock.calls.map((call) => call[0]);
    expect(methods).toContain("thread/delete");
    expect(methods).not.toContain("turn/interrupt");
  });
});
