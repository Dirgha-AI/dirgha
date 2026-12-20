/**
 * /loop scheduler: interval + cron parsing, fake-clock scheduling,
 * bounded iterations and stop/list. No real timers.
 */

import { describe, expect, it } from "vitest";
import {
  LoopScheduler,
  describeLoopSchedule,
  nextCronTime,
  parseCron,
  parseLoopInterval,
  parseLoopSchedule,
  type LoopClock,
} from "../loop.js";

class FakeClock implements LoopClock {
  private time: number;
  private nextHandle = 1;
  private timers = new Map<number, { at: number; cb: () => void }>();

  constructor(startIso = "2026-12-19T12:00:00Z") {
    this.time = Date.parse(startIso);
  }

  now(): number {
    return this.time;
  }

  setTimeout(cb: () => void, ms: number): unknown {
    const handle = this.nextHandle++;
    this.timers.set(handle, { at: this.time + ms, cb });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  pending(): number {
    return this.timers.size;
  }

  /** Fire every timer due within `ms`, in order, letting async fires settle. */
  async advance(ms: number): Promise<void> {
    const target = this.time + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [handle, timer] = due;
      this.timers.delete(handle);
      this.time = timer.at;
      timer.cb();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    this.time = target;
  }
}

describe("loop schedule parsing", () => {
  it("parses interval tokens and enforces the bounds", () => {
    expect(parseLoopInterval("30s")).toBe(30_000);
    expect(parseLoopInterval("5m")).toBe(300_000);
    expect(parseLoopInterval("2H")).toBe(7_200_000);
    expect(parseLoopInterval("0s")).toBeNull(); // below the 1s floor
    expect(parseLoopInterval("8d")).toBeNull(); // unknown unit
    expect(parseLoopInterval("999h")).toBeNull(); // above the 7d cap
    expect(parseLoopInterval("soon")).toBeNull();
  });

  it("parses cron and finds the next minute", () => {
    const spec = parseCron("*/15 * * * *");
    const from = Date.parse("2026-12-19T12:07:30Z");
    const next = new Date(nextCronTime(spec, from));
    expect(next.getMinutes()).toBe(15);
    expect(next.getTime()).toBeGreaterThan(from);
  });

  it("honours day-of-week and normalises Sunday=7 to 0", () => {
    const spec = parseCron("0 9 * * 7");
    expect([...spec.daysOfWeek]).toEqual([0]);
    // 2026-12-19 is a Saturday; next Sunday 09:00 local.
    const from = Date.parse("2026-12-19T12:00:00");
    const next = new Date(nextCronTime(spec, from));
    expect(next.getDay()).toBe(0);
    expect(next.getHours()).toBe(9);
    expect(next.getMinutes()).toBe(0);
  });

  it("rejects malformed cron expressions", () => {
    expect(() => parseCron("* * *")).toThrow(/5 fields/);
    expect(() => parseCron("61 * * * *")).toThrow(/minute/);
    expect(() => parseCron("*/0 * * * *")).toThrow(/step/);
    expect(() => nextCronTime(parseCron("0 0 31 2 *"), 0)).toThrow(/never fires/);
  });

  it("parses a schedule token and labels it", () => {
    expect(describeLoopSchedule(parseLoopSchedule("10m"))).toBe("every 10m");
    expect(describeLoopSchedule(parseLoopSchedule("0 9 * * 1-5"))).toBe(
      'cron "0 9 * * 1-5"',
    );
  });
});

describe("LoopScheduler", () => {
  it("fires an interval loop once per interval", async () => {
    const clock = new FakeClock();
    const fired: string[] = [];
    const scheduler = new LoopScheduler({
      clock,
      onFire: (entry) => {
        fired.push(entry.prompt);
      },
    });
    const entry = scheduler.start("1m", "check status");
    expect(entry.iterations).toBe(0);
    expect(entry.nextRunAt).toBe(clock.now() + 60_000);

    await clock.advance(60_000);
    expect(fired).toEqual(["check status"]);
    expect(scheduler.get(entry.id)?.iterations).toBe(1);

    await clock.advance(120_000);
    expect(fired).toHaveLength(3);
    scheduler.dispose();
  });

  it("removes the loop after maxIterations", async () => {
    const clock = new FakeClock();
    let runs = 0;
    const scheduler = new LoopScheduler({
      clock,
      onFire: () => {
        runs += 1;
      },
    });
    scheduler.start("1m", "bounded", { maxIterations: 2 });
    await clock.advance(10 * 60_000);
    expect(runs).toBe(2);
    expect(scheduler.list()).toEqual([]);
    expect(clock.pending()).toBe(0);
  });

  it("clamps maxIterations to the hard cap", () => {
    const clock = new FakeClock();
    const scheduler = new LoopScheduler({ clock, onFire: () => {} });
    const entry = scheduler.start("1m", "cap", { maxIterations: 99_999 });
    expect(entry.maxIterations).toBe(1000);
    expect(() => scheduler.start("1m", "bad", { maxIterations: 0 })).toThrow(
      /positive integer/,
    );
    scheduler.dispose();
  });

  it("stops one loop or all of them", async () => {
    const clock = new FakeClock();
    const fired: string[] = [];
    const scheduler = new LoopScheduler({
      clock,
      onFire: (entry) => {
        fired.push(entry.prompt);
      },
    });
    const a = scheduler.start("1m", "a");
    scheduler.start("1m", "b");
    expect(scheduler.stop(a.id)).toBe(true);
    expect(scheduler.stop(a.id)).toBe(false);
    await clock.advance(60_000);
    expect(fired).toEqual(["b"]);
    expect(scheduler.stopAll()).toBe(1);
    await clock.advance(60_000);
    expect(fired).toEqual(["b"]);
    scheduler.dispose();
  });

  it("schedules cron loops at the next matching minute", async () => {
    const clock = new FakeClock("2026-12-19T12:00:00Z");
    const fired: number[] = [];
    const scheduler = new LoopScheduler({
      clock,
      onFire: () => {
        fired.push(clock.now());
      },
    });
    const entry = scheduler.start("0 * * * *", "hourly");
    expect(new Date(entry.nextRunAt).getMinutes()).toBe(0);
    expect(entry.nextRunAt).toBeGreaterThan(clock.now());
    await clock.advance(entry.nextRunAt - clock.now());
    expect(fired).toHaveLength(1);
    scheduler.dispose();
  });

  it("records a firing error and keeps the loop alive", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const scheduler = new LoopScheduler({
      clock,
      onFire: () => {
        calls += 1;
        throw new Error("boom");
      },
    });
    const entry = scheduler.start("1m", "flaky", { maxIterations: 2 });
    await clock.advance(60_000);
    expect(scheduler.get(entry.id)?.lastError).toBe("boom");
    await clock.advance(60_000);
    expect(calls).toBe(2);
    expect(scheduler.list()).toEqual([]);
    scheduler.dispose();
  });

  it("rejects empty prompts and stops scheduling after dispose", async () => {
    const clock = new FakeClock();
    const scheduler = new LoopScheduler({ clock, onFire: () => {} });
    expect(() => scheduler.start("1m", "   ")).toThrow(/empty/);
    scheduler.start("1m", "later");
    scheduler.dispose();
    expect(() => scheduler.start("1m", "nope")).toThrow(/disposed/);
    expect(clock.pending()).toBe(0);
  });
});
