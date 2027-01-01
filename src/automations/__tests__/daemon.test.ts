import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveAutomations } from "../daemon.js";
import { AutomationService, type AutomationRunResult } from "../service.js";

afterEach(() => {
  vi.useRealTimers();
});

async function emptyService(): Promise<AutomationService> {
  const filePath = join(await mkdtemp(join(tmpdir(), "dirgha-automations-daemon-")), "automations.json");
  return new AutomationService({ filePath, runner: () => undefined });
}

describe("foreground automation scheduler", () => {
  it("runs immediately, then waits for the next interval", async () => {
    vi.useFakeTimers();
    const service = await emptyService();
    const tick = vi.spyOn(service, "tick");
    const controller = new AbortController();
    let running!: Promise<unknown>;
    running = serveAutomations(service, {
      intervalMs: 1000,
      signal: controller.signal,
      installSignalHandlers: false,
      onTick(_results, totals) {
        if (totals.ticks === 2) controller.abort();
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(2);
    await expect(running).resolves.toEqual({ ticks: 2, results: 0, failures: 0 });
  });

  it("wakes a sleeping poll when aborted", async () => {
    vi.useFakeTimers();
    const service = await emptyService();
    const tick = vi.spyOn(service, "tick");
    const controller = new AbortController();
    const running = serveAutomations(service, {
      intervalMs: 1000,
      signal: controller.signal,
      installSignalHandlers: false,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(running).resolves.toEqual({ ticks: 1, results: 0, failures: 0 });
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("counts successful and failed runs without treating skips as failures", async () => {
    const service = await emptyService();
    const results: AutomationRunResult[] = [
      {
        automationId: "auto_001",
        runId: "run_one",
        sessionId: "ses_one",
        scheduledFor: "2026-12-30T00:00:00.000Z",
        startedAt: "2026-12-30T00:00:00.000Z",
        finishedAt: "2026-12-30T00:00:00.000Z",
        status: "error",
        attempts: 1,
        source: "schedule",
      },
      {
        automationId: "auto_002",
        runId: "run_two",
        sessionId: "ses_two",
        scheduledFor: "2026-12-30T00:00:00.000Z",
        startedAt: "2026-12-30T00:00:00.000Z",
        finishedAt: "2026-12-30T00:00:00.000Z",
        status: "skipped-duplicate",
        attempts: 0,
        source: "event",
        skipped: "duplicate",
      },
    ];
    vi.spyOn(service, "tick").mockResolvedValue(results);
    const controller = new AbortController();
    const result = await serveAutomations(service, {
      intervalMs: 1000,
      signal: controller.signal,
      installSignalHandlers: false,
      onTick() {
        controller.abort();
      },
    });
    expect(result).toEqual({ ticks: 1, results: 2, failures: 1 });
  });

  it("stops on SIGTERM and removes its signal listeners", async () => {
    const service = await emptyService();
    const before = process.listenerCount("SIGTERM");
    const running = serveAutomations(service, { intervalMs: 1000 });
    await Promise.resolve();
    expect(process.listenerCount("SIGTERM")).toBe(before + 1);
    process.emit("SIGTERM");
    await expect(running).resolves.toMatchObject({ ticks: 1 });
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });

  it("stops before the next queued cron workflow after an abort", async () => {
    const filePath = join(await mkdtemp(join(tmpdir(), "dirgha-automations-abort-")), "automations.json");
    const now = Date.parse("2026-12-30T00:00:00.000Z");
    let clock = now;
    const controller = new AbortController();
    let executions = 0;
    const service = new AutomationService({
      filePath,
      now: () => clock,
      runner: () => {
        executions += 1;
        controller.abort();
      },
    });
    const first = service.add({ name: "first", schedule: "* * * * *", command: "first" });
    const second = service.add({ name: "second", schedule: "* * * * *", command: "second" });
    clock += 60_000;
    await expect(serveAutomations(service, {
      intervalMs: 1000,
      signal: controller.signal,
      installSignalHandlers: false,
    })).resolves.toEqual({ ticks: 1, results: 1, failures: 0 });
    expect(executions).toBe(1);
    expect(service.get(first.id)?.lastStatus).toBe("ok");
    expect(service.get(second.id)?.lastStatus).toBeUndefined();
  });

  it("rejects invalid polling periods before starting", async () => {
    const service = await emptyService();
    await expect(serveAutomations(service, { intervalMs: 999 })).rejects.toThrow(">= 1000 ms");
    await expect(serveAutomations(service, { intervalMs: 1000.5 })).rejects.toThrow("integer");
  });
});
