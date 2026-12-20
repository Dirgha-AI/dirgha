/**
 * /loop slash command surface: start (interval + cron + --max), list,
 * stop, and the headless "no scheduler" path. Uses a fake clock so no
 * timers survive the test.
 */

import { describe, expect, it } from "vitest";
import { loopCommand } from "../loop.js";
import { LoopScheduler, type LoopClock } from "../../loop.js";

class FakeClock implements LoopClock {
  private time = Date.parse("2026-12-19T12:00:00Z");
  private handles = new Map<number, { at: number; cb: () => void }>();
  private next = 1;
  now(): number { return this.time; }
  setTimeout(cb: () => void, ms: number): unknown {
    const handle = this.next++;
    this.handles.set(handle, { at: this.time + ms, cb });
    return handle;
  }
  clearTimeout(handle: unknown): void { this.handles.delete(handle as number); }
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = [...this.handles.entries()]
        .filter(([, t]) => t.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.handles.delete(due[0]);
      this.time = due[1].at;
      due[1].cb();
    }
    this.time = target;
  }
}

function makeCtx() {
  const clock = new FakeClock();
  const fired: string[] = [];
  let counter = 0;
  const scheduler = new LoopScheduler({
    clock,
    idFactory: () => `loop-${++counter}`,
    onFire: (entry) => { fired.push(entry.prompt); },
  });
  return {
    clock,
    fired,
    scheduler,
    ctx: { getLoopScheduler: () => scheduler } as never,
  };
}

describe("/loop", () => {
  it("reports when no scheduler is available (headless)", async () => {
    const output = await loopCommand.execute(["5m", "hi"], {} as never);
    expect(output).toMatch(/not available/);
  });

  it("starts an interval loop and lists it", async () => {
    const { ctx, clock, fired } = makeCtx();
    const started = await loopCommand.execute(["5m", "summarize", "the", "diff"], ctx);
    expect(started).toMatch(/Loop loop-1 started: every 5m \(max 100\)/);

    const list = await loopCommand.execute(["list"], ctx);
    expect(list).toMatch(/Active loops \(1\)/);
    expect(list).toMatch(/prompt: summarize the diff/);

    clock.advance(5 * 60_000);
    expect(fired).toEqual(["summarize the diff"]);
  });

  it("starts a cron loop from five bare tokens and honours --max", async () => {
    const { ctx } = makeCtx();
    const started = await loopCommand.execute(
      ["0", "9", "*", "*", "1-5", "standup", "--max", "3"],
      ctx,
    );
    expect(started).toMatch(/cron "0 9 \* \* 1-5"/);
    expect(started).toMatch(/max 3/);
  });

  it("accepts a quoted cron expression", async () => {
    const { ctx } = makeCtx();
    const started = await loopCommand.execute(
      ['"*/10', "*", "*", "*", '*"', "poll"],
      ctx,
    );
    expect(started).toMatch(/cron "\*\/10 \* \* \* \*"/);
  });

  it("stops one loop or all loops", async () => {
    const { ctx } = makeCtx();
    await loopCommand.execute(["1m", "a"], ctx);
    await loopCommand.execute(["1m", "b"], ctx);
    expect(await loopCommand.execute(["stop", "loop-1"], ctx)).toBe("Stopped loop-1.");
    expect(await loopCommand.execute(["stop", "loop-1"], ctx)).toMatch(/No active loop/);
    expect(await loopCommand.execute(["stop", "all"], ctx)).toBe("Stopped 1 loop(s).");
    expect(await loopCommand.execute(["list"], ctx)).toBe("(no active loops)");
  });

  it("prints usage for bad schedules, missing prompts and bad --max", async () => {
    const { ctx } = makeCtx();
    expect(await loopCommand.execute([], ctx)).toBe("(no active loops)");
    expect(await loopCommand.execute(["nonsense"], ctx)).toMatch(/Invalid schedule/);
    expect(await loopCommand.execute(["5m"], ctx)).toMatch(/Missing prompt/);
    expect(await loopCommand.execute(["5m", "x", "--max", "0"], ctx)).toMatch(
      /--max must be a positive integer/,
    );
    expect(await loopCommand.execute(["stop"], ctx)).toMatch(/Missing loop id/);
  });
});
