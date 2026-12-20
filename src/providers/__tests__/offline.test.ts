/**
 * Offline mode contract: provider-layer refusals, zero fetch invocations,
 * named error, and global fetch guard install/restore.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OFFLINE_ENV,
  OfflineModeError,
  assertNetworkAllowed,
  enableOfflineMode,
  installOfflineFetchGuard,
  isOfflineMode,
} from "../offline.js";
import { postJSON, streamSSE } from "../http.js";
import { OllamaProvider } from "../ollama.js";

let savedOffline: string | undefined;
let savedFetch: typeof fetch;

beforeEach(() => {
  savedOffline = process.env[OFFLINE_ENV];
  savedFetch = globalThis.fetch;
  delete process.env[OFFLINE_ENV];
});

afterEach(() => {
  if (savedOffline === undefined) delete process.env[OFFLINE_ENV];
  else process.env[OFFLINE_ENV] = savedOffline;
  globalThis.fetch = savedFetch;
  vi.restoreAllMocks();
});

describe("offline mode", () => {
  it("parses truthy env values only", () => {
    expect(isOfflineMode({})).toBe(false);
    expect(isOfflineMode({ DIRGHA_OFFLINE: "0" })).toBe(false);
    expect(isOfflineMode({ DIRGHA_OFFLINE: "false" })).toBe(false);
    expect(isOfflineMode({ DIRGHA_OFFLINE: "1" })).toBe(true);
    expect(isOfflineMode({ DIRGHA_OFFLINE: "true" })).toBe(true);
  });

  it("assertNetworkAllowed throws a named OfflineModeError", () => {
    process.env[OFFLINE_ENV] = "1";
    expect(() => assertNetworkAllowed("https://api.example/v1")).toThrow(
      OfflineModeError,
    );
    try {
      assertNetworkAllowed("https://api.example/v1");
    } catch (err) {
      expect((err as Error).name).toBe("OfflineModeError");
      expect((err as Error).message).toContain("Offline mode is enabled");
      expect((err as Error).message).toContain("https://api.example/v1");
    }
  });

  it("postJSON refuses before fetch is invoked", async () => {
    process.env[OFFLINE_ENV] = "1";
    const fetchSpy = vi.fn(async () => {
      throw new Error("fetch must not be called offline");
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    await expect(
      postJSON({
        url: "https://api.example/v1/chat/completions",
        apiKey: "sk-test",
        body: { model: "m" },
        providerName: "example",
      }),
    ).rejects.toMatchObject({ name: "OfflineModeError" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("streamSSE refuses before fetch is invoked", async () => {
    process.env[OFFLINE_ENV] = "1";
    const fetchSpy = vi.fn(async () => {
      throw new Error("fetch must not be called offline");
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const iterate = async (): Promise<void> => {
      for await (const _chunk of streamSSE({
        url: "https://api.example/v1/chat/completions",
        apiKey: "sk-test",
        body: { model: "m" },
        providerName: "example",
      })) {
        // unreachable
      }
    };
    await expect(iterate()).rejects.toMatchObject({ name: "OfflineModeError" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("local provider stream refuses with OfflineModeError and zero fetch calls", async () => {
    process.env[OFFLINE_ENV] = "1";
    const fetchSpy = vi.fn(async () => {
      throw new Error("fetch must not be called offline");
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    const provider = new OllamaProvider({});

    const iterate = async (): Promise<void> => {
      for await (const _event of provider.stream({
        model: "ollama/llama3.2:3b",
        messages: [{ role: "user", content: "hi" }],
      })) {
        // unreachable
      }
    };
    await expect(iterate()).rejects.toMatchObject({ name: "OfflineModeError" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("installOfflineFetchGuard refuses global fetch with named error and restores", async () => {
    const real = vi.fn(async () => new Response("ok"));
    globalThis.fetch = real as unknown as typeof fetch;
    const restore = installOfflineFetchGuard();

    await expect(globalThis.fetch("https://api.example/v1")).rejects.toMatchObject(
      { name: "OfflineModeError" },
    );
    expect(real).not.toHaveBeenCalled();

    restore();
    expect(globalThis.fetch).toBe(real);
  });

  it("enableOfflineMode sets env and installs the guard", async () => {
    const real = vi.fn(async () => new Response("ok"));
    globalThis.fetch = real as unknown as typeof fetch;
    const restore = enableOfflineMode(process.env);
    expect(process.env[OFFLINE_ENV]).toBe("1");
    await expect(globalThis.fetch("https://api.example/v1")).rejects.toMatchObject(
      { name: "OfflineModeError" },
    );
    restore();
    expect(globalThis.fetch).toBe(real);
  });
});
