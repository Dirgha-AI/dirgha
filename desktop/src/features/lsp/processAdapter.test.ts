/**
 * LSP process adapter tests: the fail-closed default and the native bridge.
 * `invoke` is a recording fake and event delivery goes through a fake
 * listener, so the exact command payloads and the handle-filtered stream are
 * pinned without a running server.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import {
  LspUnavailableError,
  createUnavailableProcessAdapter,
  unavailableLspProcessAdapter,
} from "./processAdapter";
import {
  createDesktopProcessAdapter,
  hasTauriHost,
  resolveLspProcessAdapter,
  type LspInvoke,
  type LspListen,
} from "./desktopProcessAdapter";

function fakeListen() {
  const handlers = new Map<string, ((payload: Record<string, unknown>) => void)[]>();
  const listen: LspListen = async (event, handler) => {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
    return () => {
      handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== handler));
    };
  };
  const emit = (event: string, payload: Record<string, unknown>) => {
    for (const handler of handlers.get(event) ?? []) handler(payload);
  };
  return { listen, emit };
}

const SPEC = {
  command: "typescript-language-server",
  args: ["--stdio"],
  cwd: "/work/repo",
};

afterEach(() => {
  mocks.invoke.mockReset();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
});

describe("unavailable adapter", () => {
  it("fails closed with the explicit reason", async () => {
    await expect(unavailableLspProcessAdapter.spawn(SPEC)).rejects.toBeInstanceOf(
      LspUnavailableError,
    );
    await expect(createUnavailableProcessAdapter("x").spawn(SPEC)).rejects.toMatchObject({
      code: "lsp_unavailable",
    });
  });
});

describe("createDesktopProcessAdapter", () => {
  it("spawns with the exact argv payload", async () => {
    mocks.invoke.mockResolvedValue({ handle: 42 });
    const { listen } = fakeListen();
    const adapter = createDesktopProcessAdapter(mocks.invoke as LspInvoke, listen);

    await adapter.spawn(SPEC);
    expect(mocks.invoke).toHaveBeenCalledWith("lsp_spawn", {
      command: "typescript-language-server",
      args: ["--stdio"],
      cwd: "/work/repo",
    });
  });

  it("refuses an env override before invoking", async () => {
    const { listen } = fakeListen();
    const adapter = createDesktopProcessAdapter(mocks.invoke as LspInvoke, listen);

    await expect(adapter.spawn({ ...SPEC, env: { LD_PRELOAD: "x" } })).rejects.toMatchObject({
      code: "lsp_unavailable",
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("refuses a spawn answer without a handle", async () => {
    mocks.invoke.mockResolvedValue({});
    const { listen } = fakeListen();
    const adapter = createDesktopProcessAdapter(mocks.invoke as LspInvoke, listen);

    await expect(adapter.spawn(SPEC)).rejects.toBeInstanceOf(LspUnavailableError);
  });

  it("writes and kills through the named commands", async () => {
    mocks.invoke.mockResolvedValue({ handle: 42 });
    const { listen } = fakeListen();
    const adapter = createDesktopProcessAdapter(mocks.invoke as LspInvoke, listen);
    const proc = await adapter.spawn(SPEC);
    mocks.invoke.mockClear();

    await proc.write('{"jsonrpc":"2.0"}');
    expect(mocks.invoke).toHaveBeenCalledWith("lsp_write", {
      handle: 42,
      data: '{"jsonrpc":"2.0"}',
    });

    mocks.invoke.mockClear();
    await proc.kill();
    expect(mocks.invoke).toHaveBeenCalledWith("lsp_kill", { handle: 42 });
  });

  it("streams stdout/stderr/exit filtered by handle", async () => {
    mocks.invoke.mockResolvedValue({ handle: 42 });
    const { listen, emit } = fakeListen();
    const adapter = createDesktopProcessAdapter(mocks.invoke as LspInvoke, listen);
    const proc = await adapter.spawn(SPEC);

    const data: string[] = [];
    const errors: string[] = [];
    const exits: unknown[] = [];
    proc.onData((line) => data.push(line));
    proc.onError((error) => errors.push(error.message));
    proc.onExit((info) => exits.push(info));

    emit("deepcode://lsp-stdout", { handle: 42, line: "hello" });
    emit("deepcode://lsp-stdout", { handle: 99, line: "other server" });
    emit("deepcode://lsp-stderr", { handle: 42, line: "warn" });
    emit("deepcode://lsp-exit", { handle: 42, code: 0, signal: null });

    expect(data).toEqual(["hello"]);
    expect(errors).toEqual(["warn"]);
    expect(exits).toEqual([{ code: 0, signal: null }]);
  });
});

describe("resolveLspProcessAdapter", () => {
  it("fails closed when there is no Tauri host", async () => {
    expect(hasTauriHost()).toBe(false);
    const adapter = resolveLspProcessAdapter();
    await expect(adapter.spawn(SPEC)).rejects.toMatchObject({ code: "lsp_unavailable" });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});