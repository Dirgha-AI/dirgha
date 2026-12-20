import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LspCancelledError,
  type Position,
} from "../protocol";
import { useLspWorkbench } from "../useLspWorkbench";
import {
  FakeLspServer,
  NO_RESPONSE,
  type FakeServerProcess,
} from "./fakeLspServer";

afterEach(() => {
  vi.restoreAllMocks();
});

const range = {
  start: { line: 1, character: 0 },
  end: { line: 1, character: 4 },
};

function renderWorkbench(
  server: FakeLspServer,
  document: { path: string; languageId: string; text: string } | null,
) {
  return renderHook(
    (props: {
      document: { path: string; languageId: string; text: string } | null;
    }) =>
      useLspWorkbench({
        workspaceRoot: "/ws",
        adapter: server,
        document: props.document,
        requestTimeoutMs: 1_000,
      }),
    { initialProps: { document } },
  );
}

describe("useLspWorkbench", () => {
  it("starts the configured server and syncs the open document", async () => {
    const server = new FakeLspServer();
    const { result } = renderWorkbench(server, {
      path: "src/a.ts",
      languageId: "typescript",
      text: "const a = 1;",
    });
    await waitFor(() =>
      expect(result.current.state.status).toBe("ready"),
    );
    const process = server.latest as FakeServerProcess;
    const open = process.notifications.find(
      (notification) => notification.method === "textDocument/didOpen",
    );
    expect(open?.params).toMatchObject({
      textDocument: { uri: "file:///ws/src/a.ts", languageId: "typescript" },
    });
  });

  it("sends didChange on edits and didClose when the file changes", async () => {
    const server = new FakeLspServer();
    const { result, rerender } = renderWorkbench(server, {
      path: "src/a.ts",
      languageId: "typescript",
      text: "one",
    });
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    rerender({
      document: { path: "src/a.ts", languageId: "typescript", text: "two" },
    });
    const process = server.latest as FakeServerProcess;
    await waitFor(() =>
      expect(
        process.notifications.some(
          (notification) => notification.method === "textDocument/didChange",
        ),
      ).toBe(true),
    );
    const change = process.notifications.find(
      (notification) => notification.method === "textDocument/didChange",
    );
    expect(change?.params).toMatchObject({
      textDocument: { version: 2 },
      contentChanges: [{ text: "two" }],
    });
    rerender({
      document: { path: "src/b.ts", languageId: "typescript", text: "three" },
    });
    await waitFor(() =>
      expect(
        process.notifications.filter(
          (notification) => notification.method === "textDocument/didOpen",
        ),
      ).toHaveLength(2),
    );
    const close = process.notifications.find(
      (notification) => notification.method === "textDocument/didClose",
    );
    expect(close?.params).toEqual({
      textDocument: { uri: "file:///ws/src/a.ts" },
    });
  });

  it("reports unconfigured languages as unavailable without spawning", async () => {
    const server = new FakeLspServer();
    const { result } = renderWorkbench(server, {
      path: "notes.txt",
      languageId: "plaintext",
      text: "hello",
    });
    await waitFor(() =>
      expect(result.current.state.status).toBe("unavailable"),
    );
    expect(result.current.state.reason).toContain(
      'No LSP server is configured for "plaintext"',
    );
    expect(server.specs).toHaveLength(0);
    await expect(
      result.current.definition({ line: 0, character: 0 }),
    ).rejects.toThrow(
      'No LSP server is configured for "plaintext" (servers are never auto-installed).',
    );
  });

  it("answers definition through the synced document", async () => {
    const server = new FakeLspServer({
      handlers: {
        "textDocument/definition": () => [
          { uri: "file:///ws/src/lib.ts", range },
        ],
      },
    });
    const { result } = renderWorkbench(server, {
      path: "src/a.ts",
      languageId: "typescript",
      text: "a",
    });
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    let locations: Array<{ uri: string }> = [];
    await act(async () => {
      locations = await result.current.definition({
        line: 0,
        character: 0,
      } satisfies Position);
    });
    expect(locations).toEqual([{ uri: "file:///ws/src/lib.ts", range }]);
    expect(server.specs).toHaveLength(1);
  });

  it("cancels an in-flight references request on abort", async () => {
    const server = new FakeLspServer({
      handlers: {
        "textDocument/references": () => NO_RESPONSE,
      },
    });
    const { result } = renderWorkbench(server, {
      path: "src/a.ts",
      languageId: "typescript",
      text: "a",
    });
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    const controller = new AbortController();
    const pending = result.current.references(
      { line: 0, character: 0 },
      { signal: controller.signal },
    );
    const process = server.latest as FakeServerProcess;
    await waitFor(() =>
      expect(
        process.requests.some(
          (request) => request.method === "textDocument/references",
        ),
      ).toBe(true),
    );
    controller.abort();
    const rejection = await pending.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(rejection).toBeInstanceOf(LspCancelledError);
    expect(process.cancelledIds.length).toBeGreaterThan(0);
  });
});
