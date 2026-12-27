import { describe, expect, it, vi } from "vitest";

import {
  createTauriTransport,
  createUnavailableTransport,
} from "./transport";
import { PULL_PROGRESS_EVENT, type PullProgress } from "./types";

describe("createTauriTransport", () => {
  it("routes hardware and probe calls to the native commands", async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === "local_hardware") {
        return { totalRamMb: 16384, cpuCores: 8 };
      }
      return { runtimes: [] };
    });
    const transport = createTauriTransport(invoke, async () => () => {});
    await expect(transport.hardware()).resolves.toMatchObject({ totalRamMb: 16384 });
    await expect(transport.probe()).resolves.toEqual({ runtimes: [] });
    expect(invoke).toHaveBeenCalledWith("local_hardware");
    expect(invoke).toHaveBeenCalledWith("local_runtime_probe");
  });

  it("listens for pull progress, filters by model and unlistens afterwards", async () => {
    let handler: ((payload: unknown) => void) | null = null;
    const unlisten = vi.fn();
    const listen = vi.fn(async (event: string, next: (payload: unknown) => void) => {
      expect(event).toBe(PULL_PROGRESS_EVENT);
      handler = next;
      return unlisten;
    });
    const invoke = vi.fn(async () => {
      handler?.({
        model: "qwen2.5-coder:7b",
        status: "pulling abc",
        completed: 50,
        total: 100,
        percent: 50,
        done: false,
        error: null,
      });
      handler?.({
        model: "other:1b",
        status: "pulling",
        completed: 1,
        total: 2,
        percent: 50,
        done: false,
        error: null,
      });
      return { model: "qwen2.5-coder:7b", ok: true, cancelled: false, error: null };
    });
    const transport = createTauriTransport(invoke, listen);
    const seen: PullProgress[] = [];
    const outcome = await transport.pull("qwen2.5-coder:7b", (progress) => {
      seen.push(progress);
    });
    expect(outcome.ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith("local_model_pull", { model: "qwen2.5-coder:7b" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ model: "qwen2.5-coder:7b", percent: 50 });
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("unlistens even when the pull command rejects", async () => {
    const unlisten = vi.fn();
    const transport = createTauriTransport(
      vi.fn(async () => {
        throw new Error("boom");
      }),
      async () => unlisten,
    );
    await expect(transport.pull("llama3.2:3b", () => {})).rejects.toThrow("boom");
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("forwards cancel and install-page commands", async () => {
    const invoke = vi.fn(async (command: string) => command === "local_model_pull_cancel");
    const transport = createTauriTransport(invoke, async () => () => {});
    await expect(transport.cancelPull("llama3.2:3b")).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith("local_model_pull_cancel", {
      model: "llama3.2:3b",
    });
    await transport.openInstallPage("ollama");
    expect(invoke).toHaveBeenCalledWith("local_open_install_page", {
      runtime: "ollama",
    });
  });
});

describe("createUnavailableTransport", () => {
  it("refuses every call outside the desktop app", async () => {
    const transport = createUnavailableTransport();
    await expect(transport.hardware()).rejects.toThrow("desktop app");
    await expect(transport.probe()).rejects.toThrow("desktop app");
    await expect(transport.pull("llama3.2:3b", () => {})).rejects.toThrow("desktop app");
    await expect(transport.cancelPull("llama3.2:3b")).rejects.toThrow("desktop app");
    await expect(transport.openInstallPage("ollama")).rejects.toThrow("desktop app");
  });
});
