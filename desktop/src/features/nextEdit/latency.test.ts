import { describe, expect, it, vi } from "vitest";

import {
  p95,
  percentile,
  runNextEditWithBudget,
  type TimerApi,
} from "./latency";
import type {
  NextEditProvider,
  NextEditRequest,
  NextEditSuggestion,
} from "./types";

function suggestion(id: string): NextEditSuggestion {
  return {
    id,
    path: "src/a.ts",
    line: 2,
    column: 1,
    score: 10,
    reason: "rename",
    edit: {
      startLine: 2,
      startColumn: 8,
      endLine: 2,
      endColumn: 15,
      oldText: "oldName",
      newText: "newName",
    },
  };
}

function request(lastEditAt: number): NextEditRequest {
  return {
    recentEdits: [],
    cursor: { path: "src/a.ts", line: 2, column: 1 },
    candidates: [],
    lastEditAt,
  };
}

function manualTimers(clock: { t: number }): {
  timers: TimerApi;
  fireDue(): void;
  pending(): number;
} {
  const tasks = new Map<number, { at: number; fn: () => void }>();
  let nextId = 0;
  return {
    timers: {
      setTimeout(fn, ms) {
        const id = (nextId += 1);
        tasks.set(id, { at: clock.t + ms, fn });
        return id;
      },
      clearTimeout(handle) {
        tasks.delete(handle as number);
      },
    },
    fireDue() {
      for (const [id, task] of [...tasks]) {
        if (task.at <= clock.t) {
          tasks.delete(id);
          task.fn();
        }
      }
    },
    pending() {
      return tasks.size;
    },
  };
}

describe("next-edit latency budget", () => {
  it("computes nearest-rank percentiles deterministically", () => {
    expect(percentile([], 0.95)).toBe(0);
    expect(percentile([10, 20, 30, 40], 0.95)).toBe(40);
    expect(p95([300, 100, 200, 400, 500])).toBe(500);
  });

  it("keeps p95 under 800 ms with a fake provider on an injectable clock", async () => {
    const clock = { t: 10_000 };
    const now = () => clock.t;
    const latencies = [
      40, 60, 80, 110, 140, 170, 200, 240, 280, 320,
      45, 75, 105, 135, 165, 195, 235, 275, 315, 350,
    ];
    let call = 0;
    const provider: NextEditProvider = {
      async predict(_request, options) {
        const latency = latencies[call] ?? 0;
        call += 1;
        clock.t += latency;
        if (options?.signal?.aborted) throw new Error("aborted");
        return [suggestion(`s-${call}`)];
      },
    };
    const measured: number[] = [];
    for (const latency of latencies) {
      const start = clock.t;
      const result = await runNextEditWithBudget(provider, request(start), {
        budgetMs: 800,
        now,
      });
      expect(result.status).toBe("suggestion");
      expect(result.suggestion).not.toBeNull();
      expect(result.latencyMs).toBe(latency);
      measured.push(result.latencyMs);
    }
    expect(measured).toHaveLength(latencies.length);
    expect(p95(measured)).toBeLessThan(800);
    expect(Math.max(...measured)).toBeLessThan(800);
  });

  it("aborts a slow provider at the budget and ignores late results", async () => {
    const clock = { t: 1_000 };
    const fake = manualTimers(clock);
    const state: {
      signal: AbortSignal | null;
      resolveLate: ((value: NextEditSuggestion[]) => void) | null;
    } = { signal: null, resolveLate: null };
    const provider: NextEditProvider = {
      predict(_request, options) {
        state.signal = options?.signal ?? null;
        return new Promise((resolve) => {
          state.resolveLate = resolve;
        });
      },
    };

    const pending = runNextEditWithBudget(provider, request(clock.t), {
      budgetMs: 800,
      now: () => clock.t,
      timers: fake.timers,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(state.signal).not.toBeNull();
    expect(state.signal?.aborted).toBe(false);

    clock.t += 800;
    fake.fireDue();
    const result = await pending;
    expect(result).toMatchObject({
      status: "timeout",
      suggestion: null,
      aborted: true,
      latencyMs: 800,
    });
    expect(state.signal?.aborted).toBe(true);

    // The provider resolves late; the already-settled run must stay empty.
    state.resolveLate?.([suggestion("late")]);
    await Promise.resolve();
    await Promise.resolve();
    expect(result.suggestion).toBeNull();
    expect(fake.pending()).toBe(0);
  });

  it("drops a provider result that arrives after the injectable clock deadline", async () => {
    const clock = { t: 500 };
    const provider: NextEditProvider = {
      async predict() {
        clock.t += 900;
        return [suggestion("too-late")];
      },
    };
    const result = await runNextEditWithBudget(provider, request(500), {
      budgetMs: 800,
      now: () => clock.t,
    });
    expect(result.status).toBe("timeout");
    expect(result.suggestion).toBeNull();
    expect(result.aborted).toBe(true);
  });

  it("cancels on an external abort signal without calling back", async () => {
    const clock = { t: 0 };
    const fake = manualTimers(clock);
    const external = new AbortController();
    const state: { signal: AbortSignal | null } = { signal: null };
    const provider: NextEditProvider = {
      predict(_request, options) {
        state.signal = options?.signal ?? null;
        return new Promise(() => {});
      },
    };
    const pending = runNextEditWithBudget(provider, request(0), {
      budgetMs: 800,
      now: () => clock.t,
      timers: fake.timers,
      signal: external.signal,
    });
    await Promise.resolve();
    external.abort();
    const result = await pending;
    expect(result).toMatchObject({
      status: "cancelled",
      suggestion: null,
      aborted: true,
    });
    expect(state.signal?.aborted).toBe(true);
    expect(fake.pending()).toBe(0);
  });

  it("surfaces provider errors as an explicit error status", async () => {
    const provider: NextEditProvider = {
      predict: vi.fn(async () => {
        throw new Error("provider down");
      }),
    };
    const result = await runNextEditWithBudget(provider, request(0), {
      budgetMs: 800,
      now: () => 10,
    });
    expect(result).toMatchObject({
      status: "error",
      suggestion: null,
      aborted: false,
      error: "provider down",
    });
  });
});
