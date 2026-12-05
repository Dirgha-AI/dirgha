/**
 * Auto-refresh controller tests (dirgha-M25): the pure schedule/merge helpers,
 * the per-machine preference, and the controller's own pause/skip guarantees.
 * Panel-level behaviour (timer fires, hidden window, drafts, aria-live) lives
 * in `AgentPanelPage.test.tsx`.
 */

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BACKOFF_CAP_MS,
  DEFAULT_REFRESH_INTERVAL_MS,
  REFRESH_INTERVAL_OPTIONS,
  backoffDelayMs,
  countNewById,
  mergeById,
  readRefreshInterval,
  useAgentAutoRefresh,
  writeRefreshInterval,
} from "./agentAutoRefresh";

interface Row {
  id: string;
  body: string;
}

let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

function setVisibility(next: DocumentVisibilityState): void {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("refresh interval preference", () => {
  it("defaults to 15 s and round-trips a stored choice", () => {
    expect(readRefreshInterval()).toBe(DEFAULT_REFRESH_INTERVAL_MS);
    expect(DEFAULT_REFRESH_INTERVAL_MS).toBe(15_000);
    expect(REFRESH_INTERVAL_OPTIONS).toEqual([5_000, 15_000, 60_000, 0]);

    writeRefreshInterval(60_000);
    expect(readRefreshInterval()).toBe(60_000);
  });

  it("falls back to the default on a corrupt or unknown stored value", () => {
    localStorage.setItem("deepcode.desktop.agents.refresh.v1", "{not json");
    expect(readRefreshInterval()).toBe(DEFAULT_REFRESH_INTERVAL_MS);
    localStorage.setItem(
      "deepcode.desktop.agents.refresh.v1",
      JSON.stringify({ intervalMs: 7_000 }),
    );
    expect(readRefreshInterval()).toBe(DEFAULT_REFRESH_INTERVAL_MS);
  });
});

describe("backoffDelayMs", () => {
  it("doubles from the interval and holds the 5 minute cap", () => {
    expect(backoffDelayMs(15_000, 0)).toBe(15_000);
    expect(backoffDelayMs(15_000, 1)).toBe(30_000);
    expect(backoffDelayMs(15_000, 2)).toBe(60_000);
    expect(backoffDelayMs(15_000, 3)).toBe(120_000);
    expect(backoffDelayMs(15_000, 4)).toBe(240_000);
    expect(backoffDelayMs(15_000, 5)).toBe(BACKOFF_CAP_MS);
    expect(backoffDelayMs(15_000, 40)).toBe(BACKOFF_CAP_MS);
    expect(BACKOFF_CAP_MS).toBe(5 * 60_000);
  });

  it("floors a 5 s interval at the same cap and never divides by zero", () => {
    expect(backoffDelayMs(5_000, 7)).toBe(BACKOFF_CAP_MS);
    expect(backoffDelayMs(0, 3)).toBe(0);
    expect(backoffDelayMs(-1, 3)).toBe(0);
  });

  it("never grows past the cap even for an overflow-sized counter", () => {
    expect(backoffDelayMs(60_000, Number.MAX_SAFE_INTEGER)).toBe(BACKOFF_CAP_MS);
  });
});

describe("mergeById and countNewById", () => {
  it("keeps existing order and object identity, refreshes fields, appends new ids", () => {
    const a: Row = { id: "a", body: "one" };
    const b: Row = { id: "b", body: "two" };
    const b2: Row = { id: "b", body: "two (edited)" };
    const c: Row = { id: "c", body: "three" };

    const merged = mergeById<Row>([a, b], [a, b2, c]);
    expect(merged.map((row) => row.id)).toEqual(["a", "b", "c"]);
    // Untouched rows are the very same objects, so their React nodes persist.
    expect(merged[0]).toBe(a);
    expect(merged[1]).toBe(b2);
    expect(merged[2]).toBe(c);
  });

  it("drops ids the read no longer returns", () => {
    const merged = mergeById<Row>(
      [
        { id: "a", body: "one" },
        { id: "b", body: "two" },
      ],
      [{ id: "b", body: "two" }],
    );
    expect(merged.map((row) => row.id)).toEqual(["b"]);
  });

  it("copies the first read and counts only genuinely new ids", () => {
    const first = mergeById<Row>(null, [{ id: "a", body: "one" }]);
    expect(first.map((row) => row.id)).toEqual(["a"]);
    expect(countNewById(null, first)).toBe(0);
    expect(countNewById(first, mergeById(first, [{ id: "a", body: "one" }]))).toBe(0);
    expect(
      countNewById(first, mergeById(first, [
        { id: "a", body: "one" },
        { id: "b", body: "two" },
        { id: "c", body: "three" },
      ])),
    ).toBe(2);
  });
});

describe("useAgentAutoRefresh", () => {
  it("counts a tick that lands while a read is in flight instead of queueing it", async () => {
    vi.useFakeTimers();
    const pending = deferred<void>();
    const run = vi.fn(() => pending.promise);
    const { result } = renderHook(() =>
      useAgentAutoRefresh({ intervalMs: 5_000, run }),
    );

    act(() => {
      void result.current.refresh();
    });
    expect(run).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.current.skippedTicks).toBe(1);

    pending.resolve();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.lastSuccessAt).not.toBeNull();
  });

  it("runs no timer while the document is hidden, and stops after unmount", async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => {});
    const { result, unmount } = renderHook(() =>
      useAgentAutoRefresh({ intervalMs: 5_000, run }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(run).toHaveBeenCalledTimes(1);

    await act(async () => {
      setVisibility("hidden");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(result.current.visible).toBe(false);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("backs off after failures and resets the failure count on success", async () => {
    vi.useFakeTimers();
    let failing = true;
    const run = vi.fn(async () => {
      if (failing) throw new Error("CLI down");
    });
    const { result } = renderHook(() =>
      useAgentAutoRefresh({ intervalMs: 5_000, run }),
    );

    act(() => {
      void result.current.refresh();
    });
    await act(async () => {});
    expect(result.current.consecutiveFailures).toBe(1);

    // First failure backs the next attempt off to 2× the 5 s interval.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_999);
    });
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.current.consecutiveFailures).toBe(2);

    failing = false;
    // A second failure waits 4× the interval (20 s here), not 2×.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(19_999);
    });
    expect(run).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(run).toHaveBeenCalledTimes(3);
    expect(result.current.consecutiveFailures).toBe(0);
    expect(result.current.lastSuccessAt).not.toBeNull();
  });
});
