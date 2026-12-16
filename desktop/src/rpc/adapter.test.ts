/**
 * Transport parity contract tests.
 *
 * Scope: fake transports only — a mocked Tauri invoke channel for the
 * native adapter and a mocked WebSocket for the browser adapter. No live
 * app server, sidecar process, or HTTP service is involved. These tests
 * prove the two adapters expose the same typed ClientRuntime flow and
 * error vocabulary (connect/list, one governed read-only operation, one
 * typed error); they do not prove server behaviour.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  confirm: vi.fn(),
  open: vi.fn(),
}));

import {
  createClientRuntime,
  detectHostKind,
  HOST_CAPABILITY_MATRIX,
  HOST_DESCRIPTORS,
} from "./adapter";
import { BrowserRuntime } from "./browserRuntime";
import { tauriRuntime } from "./tauriRuntime";
import type { ClientRuntime } from "./contracts";

const handshake = {
  protocolVersion: "1.0",
  serverInfo: { name: "deepcode", version: "test" },
  clientInfo: { name: "web", version: "1" },
  serviceInfo: { instanceId: "instance-1", frontendBuildId: "build-1" },
  capabilities: {
    maxMessageBytes: 1024 * 1024,
    methods: ["project/list", "settings/read", "file/read"],
    requestRetry: {
      default: "never",
      readMethods: ["project/list", "settings/read"],
      keyedMethods: { "turn/start": "messageId" },
    },
  },
};

const projectsResult = { projects: [{ id: "project-1", displayName: "Demo" }] };
const settingsResult = { providers: [], models: [] };
const errorData = {
  code: "NOT_FOUND",
  retryable: false,
  correlationId: "corr-1",
};

type Frame = { id: number; method: string; params: Record<string, unknown> };
let handle: (socket: Socket, frame: Frame) => void;
let sockets: Socket[];
class Socket {
  static OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    sockets.push(this);
    queueMicrotask(() => {
      if (this.readyState === 0) {
        this.readyState = 1;
        this.onopen?.();
      }
    });
  }
  send(raw: string) {
    const frame = JSON.parse(raw) as Frame;
    handle(this, frame);
  }
  result(frame: Frame, result: unknown) {
    queueMicrotask(() =>
      this.onmessage?.({ data: JSON.stringify({ id: frame.id, result }) }),
    );
  }
  failure(
    frame: Frame,
    error: { code: number; message: string; data: unknown },
  ) {
    queueMicrotask(() =>
      this.onmessage?.({ data: JSON.stringify({ id: frame.id, error }) }),
    );
  }
  close() {
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.());
  }
}

type ErrorShape = {
  code: string;
  message: string;
  retryable: boolean;
  data?: unknown;
};

async function errorShape(promise: Promise<unknown>): Promise<ErrorShape> {
  try {
    await promise;
  } catch (error) {
    const err = error as ErrorShape & Error;
    expect(err).toBeInstanceOf(Error);
    return {
      code: err.code,
      message: err.message,
      retryable: err.retryable,
      data: err.data,
    };
  }
  throw new Error("expected the promise to reject");
}

const invokeMock = vi.mocked(invoke);
let browserRuntime: BrowserRuntime | null = null;

function newBrowserRuntime(): BrowserRuntime {
  browserRuntime = new BrowserRuntime({
    chooseDirectory: async () => null,
  });
  return browserRuntime;
}

beforeEach(() => {
  sockets = [];
  localStorage.clear();
  history.replaceState(null, "", "/");
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ authenticated: true }), { status: 200 }),
    ),
  );
  invokeMock.mockImplementation(
    (async (command: string, args?: unknown) => {
      if (command === "sidecar_status") {
        return {
          phase: "ready",
          message: null,
          launchSource: "test",
          serverInfo: handshake,
        };
      }
      if (command === "rpc_request") {
        const { method } = args as { method: string };
        if (method === "project/list") return projectsResult;
        if (method === "settings/read") return settingsResult;
        if (method === "file/read") {
          throw {
            code: "NOT_FOUND",
            message: "Thread not found",
            retryable: false,
            data: errorData,
          };
        }
        if (method === "settings/update") {
          throw {
            code: "NOT_CONNECTED",
            message: "the App Server is not running",
            retryable: true,
          };
        }
        return {};
      }
      return null;
    }) as unknown as typeof invoke,
  );
  handle = (socket, frame) => {
    if (frame.method === "initialize") socket.result(frame, handshake);
    else if (frame.method === "project/list") socket.result(frame, projectsResult);
    else if (frame.method === "settings/read") socket.result(frame, settingsResult);
    else if (frame.method === "file/read")
      socket.failure(frame, {
        code: -32002,
        message: "Thread not found",
        data: errorData,
      });
    else socket.result(frame, {});
  };
});

afterEach(() => {
  browserRuntime?.dispose();
  browserRuntime = null;
  invokeMock.mockReset();
  vi.unstubAllGlobals();
});

describe("transport parity (fake transports)", () => {
  it("selects one runtime per host kind", async () => {
    expect(createClientRuntime("desktop")).toBe(tauriRuntime);
    expect(createClientRuntime("browser", {
      chooseDirectory: async () => null,
    })).toBeInstanceOf(BrowserRuntime);
    // @ts-expect-error browser construction requires its host options.
    expect(() => createClientRuntime("browser")).toThrow(
      "requires browser options",
    );
  });

  it("detects the host from the runtime environment", () => {
    expect(detectHostKind()).toBe("browser");
    (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(detectHostKind()).toBe("desktop");
    delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
    expect(detectHostKind()).toBe("browser");
  });

  it("reports the same host descriptor each adapter claims", async () => {
    expect(tauriRuntime.host).toEqual(HOST_DESCRIPTORS.desktop);
    expect(newBrowserRuntime().host).toEqual(HOST_DESCRIPTORS.browser);
  });

  it("runs the same connect/list + governed read flow on both transports", async () => {
    const native: ClientRuntime = createClientRuntime("desktop");
    const web: ClientRuntime = createClientRuntime("browser", {
      chooseDirectory: async () => null,
    });

    for (const runtime of [native, web]) {
      expect((await runtime.status()).phase).toBe("ready");
      // list
      await expect(runtime.request("project/list", {})).resolves.toEqual(
        projectsResult,
      );
      // one governed read-only operation (in the service retry policy)
      await expect(runtime.request("settings/read", {})).resolves.toEqual(
        settingsResult,
      );
    }
    // Both transports learned the same server handshake.
    expect((await native.status()).serverInfo).toEqual(handshake);
    expect((await web.status()).serverInfo).toEqual(handshake);
  });

  it("reports the same typed error for the same failure on both transports", async () => {
    const native = createClientRuntime("desktop");
    const web = newBrowserRuntime();
    await native.status();
    await web.status();

    const nativeError = await errorShape(
      native.request("file/read", { threadId: "missing", path: "x.md" }),
    );
    const webError = await errorShape(
      web.request("file/read", { threadId: "missing", path: "x.md" }),
    );

    expect(nativeError).toEqual({
      code: "NOT_FOUND",
      message: "Thread not found",
      retryable: false,
      data: errorData,
    });
    expect(webError).toEqual(nativeError);
  });

  it("reports NOT_CONNECTED identically before connecting", async () => {
    const native = createClientRuntime("desktop");
    const offline = newBrowserRuntime();

    const nativeError = await errorShape(
      native.request("settings/update", { patch: {} }),
    );
    const webError = await errorShape(
      offline.request("settings/update", { patch: {} }),
    );

    expect(nativeError).toMatchObject({
      code: "NOT_CONNECTED",
      retryable: true,
    });
    expect(webError).toMatchObject({
      code: "NOT_CONNECTED",
      retryable: true,
    });
    expect(webError.code).toBe(nativeError.code);
    expect(webError.retryable).toBe(nativeError.retryable);
  });

  it("does not mark an unknown native rejection retryable", async () => {
    invokeMock.mockRejectedValueOnce(new Error("IPC channel closed"));
    const error = await errorShape(
      createClientRuntime("desktop").request("settings/update", { patch: {} }),
    );
    expect(error).toMatchObject({ code: "RPC_ERROR", retryable: false });
  });

  it("keeps genuinely unavailable capabilities typed, never faked", async () => {
    // Browser host cannot check/install updates: typed unsupported error.
    await expect(newBrowserRuntime().checkForUpdate()).rejects.toMatchObject({
      code: "UNSUPPORTED_CAPABILITY",
      retryable: false,
    });
    // Desktop host can: the methods exist and do the real work.
    expect(typeof tauriRuntime.checkForUpdate).toBe("function");
    expect(typeof tauriRuntime.installUpdate).toBe("function");

    expect(HOST_CAPABILITY_MATRIX.desktop.checkForUpdate).toBe("supported");
    expect(HOST_CAPABILITY_MATRIX.browser.checkForUpdate).toBe("unsupported");
    expect(HOST_CAPABILITY_MATRIX.browser.installUpdate).toBe("unsupported");
    expect(HOST_CAPABILITY_MATRIX.browser.serviceStatus).toBe("unsupported");
    expect(HOST_CAPABILITY_MATRIX.desktop.downloadFile).toBe("unsupported");
  });

  it("matches the adapters' own surface to the capability matrix", () => {
    const web: ClientRuntime = newBrowserRuntime();
    // Optional members are absent on the host that cannot offer them.
    expect(web.serviceStatus).toBeUndefined();
    expect(web.stopService).toBeUndefined();
    expect(tauriRuntime.downloadFile).toBeUndefined();
    // Keyed/required members exist on both.
    for (const runtime of [tauriRuntime, web] as ClientRuntime[]) {
      expect(typeof runtime.status).toBe("function");
      expect(typeof runtime.restart).toBe("function");
      expect(typeof runtime.pickDirectory).toBe("function");
      expect(typeof runtime.onNotification).toBe("function");
      expect(typeof runtime.onStatus).toBe("function");
    }
    expect(typeof web.downloadFile).toBe("function");
    expect(typeof tauriRuntime.serviceStatus).toBe("function");
    expect(typeof tauriRuntime.stopService).toBe("function");
    // The matrix names exactly the capability members of ClientRuntime.
    expect(Object.keys(HOST_CAPABILITY_MATRIX.desktop).sort()).toEqual(
      Object.keys(HOST_CAPABILITY_MATRIX.browser).sort(),
    );
  });
});
