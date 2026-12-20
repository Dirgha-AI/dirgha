import { describe, expect, it, vi } from "vitest";

import {
  JsonRpcConnection,
  type LspTransport,
} from "../jsonRpc";
import {
  LspCancelledError,
  LspError,
  LspMessageParser,
  LspTimeoutError,
  LspUnavailableError,
  encodeLspMessage,
} from "../protocol";

function createFakeTransport() {
  const dataListeners = new Set<(chunk: string) => void>();
  const closeListeners = new Set<(reason: string) => void>();
  const sent: string[] = [];
  const transport: LspTransport = {
    send(data: string) {
      sent.push(data);
    },
    onData(listener: (chunk: string) => void) {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onClose(listener: (reason: string) => void) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      /* not used here */
    },
  };
  return {
    transport,
    sent,
    emit(chunk: string) {
      for (const listener of [...dataListeners]) listener(chunk);
    },
    close(reason: string) {
      for (const listener of [...closeListeners]) listener(reason);
    },
  };
}

function sentMessages(sent: readonly string[]): unknown[] {
  return sent.flatMap((frame) => {
    const parser = new LspMessageParser();
    return parser.push(frame) as unknown[];
  });
}

describe("JsonRpcConnection", () => {
  it("resolves a request from a framed response", async () => {
    const fake = createFakeTransport();
    const connection = new JsonRpcConnection(fake.transport);
    const pending = connection.request<{ value: number }>("ping", { a: 1 });
    const messages = sentMessages(fake.sent) as Array<{
      id: number;
      method: string;
      params: unknown;
    }>;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      jsonrpc: "2.0",
      method: "ping",
      params: { a: 1 },
    });
    fake.emit(encodeLspMessage({ jsonrpc: "2.0", id: messages[0]!.id, result: { value: 42 } }));
    await expect(pending).resolves.toEqual({ value: 42 });
    connection.dispose();
  });

  it("rejects with LspError carrying the server code and data", async () => {
    const fake = createFakeTransport();
    const connection = new JsonRpcConnection(fake.transport);
    const pending = connection.request("boom");
    const messages = sentMessages(fake.sent) as Array<{ id: number }>;
    fake.emit(
      encodeLspMessage({
        jsonrpc: "2.0",
        id: messages[0]!.id,
        error: { code: -32602, message: "bad params", data: { x: 1 } },
      }),
    );
    const error = await pending.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(LspError);
    expect((error as LspError).code).toBe(-32602);
    expect((error as LspError).data).toEqual({ x: 1 });
    expect((error as LspError).message).toBe("bad params");
    connection.dispose();
  });

  it("aborts send $/cancelRequest and reject with LspCancelledError", async () => {
    const fake = createFakeTransport();
    const connection = new JsonRpcConnection(fake.transport);
    const controller = new AbortController();
    const pending = connection.request("slow", undefined, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(LspCancelledError);
    const messages = sentMessages(fake.sent) as Array<{
      id?: number;
      method?: string;
      params?: unknown;
    }>;
    const cancel = messages.find((message) => message.method === "$/cancelRequest");
    expect(cancel?.params).toMatchObject({
      id: messages[0]?.id,
    });
    // A late server response must be ignored, not unhandled.
    const originalId = messages[0]?.id ?? 0;
    fake.emit(encodeLspMessage({ jsonrpc: "2.0", id: originalId, result: null }));
    connection.dispose();
  });

  it("already-aborted signals reject before sending anything", async () => {
    const fake = createFakeTransport();
    const connection = new JsonRpcConnection(fake.transport);
    const controller = new AbortController();
    controller.abort();
    await expect(
      connection.request("skip", undefined, { signal: controller.signal }),
    ).rejects.toBeInstanceOf(LspCancelledError);
    expect(fake.sent).toHaveLength(0);
    connection.dispose();
  });

  it("times out, cancels remotely and rejects with LspTimeoutError", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeTransport();
      const connection = new JsonRpcConnection(fake.transport, {
        requestTimeoutMs: 0,
      });
      const pending = connection.request<number>("stuck", undefined, {
        timeoutMs: 100,
      });
      const outcome = pending.then(
        () => "resolved",
        (reason: unknown) => reason,
      );
      await vi.advanceTimersByTimeAsync(150);
      const error = await outcome;
      expect(error).toBeInstanceOf(LspTimeoutError);
      const messages = sentMessages(fake.sent) as Array<{ method: string }>;
      expect(messages.some((message) => message.method === "$/cancelRequest")).toBe(
        true,
      );
      connection.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects every pending request when the transport closes", async () => {
    const fake = createFakeTransport();
    const connection = new JsonRpcConnection(fake.transport);
    const first = connection.request("a");
    const second = connection.request("b");
    fake.close("server exited");
    await expect(first).rejects.toBeInstanceOf(LspUnavailableError);
    await expect(second).rejects.toBeInstanceOf(LspUnavailableError);
    await expect(connection.request("c")).rejects.toBeInstanceOf(
      LspUnavailableError,
    );
  });

  it("answers server-to-client requests with method-not-found", () => {
    const fake = createFakeTransport();
    const connection = new JsonRpcConnection(fake.transport);
    fake.emit(
      encodeLspMessage({
        jsonrpc: "2.0",
        id: 99,
        method: "workspace/configuration",
        params: {},
      }),
    );
    const messages = sentMessages(fake.sent) as Array<{
      id: number;
      error?: { code: number };
    }>;
    const reply = messages.find((message) => message.id === 99);
    expect(reply?.error?.code).toBe(-32601);
    connection.dispose();
  });

  it("dispatches server notifications to handlers", () => {
    const fake = createFakeTransport();
    const connection = new JsonRpcConnection(fake.transport);
    const handler = vi.fn();
    connection.onNotification("textDocument/publishDiagnostics", handler);
    fake.emit(
      encodeLspMessage({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: { uri: "file:///a.ts" },
      }),
    );
    expect(handler).toHaveBeenCalledWith({ uri: "file:///a.ts" });
    connection.dispose();
  });
});
