/**
 * Durable runner behaviour: idempotent submit, crash/resume from the last
 * checkpoint, durable wait/signal without attempt burn, cancel, bounded
 * retry with backoff across restarts, outbox replay, event dedupe,
 * checkpoint caps, timeout and cleanup.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DurableRunner, remainingDelay, type DurableRunnerOptions } from "../durable-runner.js";
import { RunnerCapabilityError, dedupeRunnerEvents } from "../iface.js";
import type { AdapterContext, AdapterJob, AdapterResult } from "../iface.js";
import { MemoryJournalStore, validateJournal } from "../journal.js";
import {
  CrashStore,
  FakeClock,
  ManualTimer,
  ScriptedAdapter,
  collect,
  eventually,
  okResult,
} from "./test-doubles.js";

const tmpDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-runner-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Harness {
  clock: FakeClock;
  timer: ManualTimer;
  store: MemoryJournalStore;
  adapter: ScriptedAdapter;
  runner: DurableRunner;
  workspaceRoot: string;
  opts: Partial<DurableRunnerOptions>;
}

function harness(
  handler: (job: AdapterJob, ctx: AdapterContext) => Promise<AdapterResult>,
  opts: Partial<DurableRunnerOptions> = {},
): Harness {
  const clock = new FakeClock();
  const timer = new ManualTimer(clock);
  const store = new MemoryJournalStore();
  const adapter = new ScriptedAdapter(handler);
  const workspaceRoot = opts.workspaceRoot ?? tempDir();
  const runner = new DurableRunner({
    store,
    adapter,
    clock: clock.now,
    timers: timer,
    workspaceRoot,
    ...opts,
  });
  return { clock, timer, store, adapter, runner, workspaceRoot, opts };
}

const CMD = ["/bin/sh", "-c", "true"];

async function statusOf(runner: DurableRunner, runId: string) {
  return runner.status(runId);
}

describe("DurableRunner basics", () => {
  it("submits, executes, streams events, and reports status", async () => {
    const h = harness(async (_job, ctx) => {
      ctx.onOutput({ stream: "stdout", text: "hello" });
      return okResult("hello");
    });
    const sub = await h.runner.submit({ runKey: "basic", command: CMD });
    expect(sub.deduped).toBe(false);
    await eventually(async () => (await statusOf(h.runner, sub.runId))?.status === "succeeded");
    const events = await collect(h.runner.stream(sub.runId));
    const types = events.map((event) => event.type);
    expect(types).toContain("run.queued");
    expect(types).toContain("run.started");
    expect(types).toContain("run.output");
    expect(types).toContain("run.succeeded");
    const info = await statusOf(h.runner, sub.runId);
    expect(info?.attempt).toBe(1);
    expect(info?.exitCode).toBe(0);
  });

  it("is idempotent by run key, including concurrent submits", async () => {
    const h = harness(async () => okResult());
    const [a, b] = await Promise.all([
      h.runner.submit({ runKey: "same", command: CMD }),
      h.runner.submit({ runKey: "same", command: CMD }),
    ]);
    expect(a.runId).toBe(b.runId);
    expect([a.deduped, b.deduped].filter(Boolean).length).toBeGreaterThanOrEqual(1);
    const again = await h.runner.submit({ runKey: "same", command: CMD });
    expect(again.deduped).toBe(true);
    await eventually(() => h.adapter.calls.length === 1);
    expect(h.adapter.calls).toHaveLength(1);
  });

  it("rejects a job the adapter cannot satisfy", async () => {
    const h = harness(async () => okResult());
    await expect(
      h.runner.submit({
        runKey: "needs-sandbox",
        command: CMD,
        requiredCapabilities: { isolationTier: "sandbox" },
      }),
    ).rejects.toBeInstanceOf(RunnerCapabilityError);
    await expect(
      h.runner.submit({
        runKey: "needs-deny",
        command: CMD,
        requiredCapabilities: { network: "deny" },
      }),
    ).rejects.toBeInstanceOf(RunnerCapabilityError);
    const ok = await h.runner.submit({
      runKey: "platform-ok",
      command: CMD,
      requiredCapabilities: { platform: process.platform },
    });
    expect(ok.runId).toBeTypeOf("string");
  });
});

describe("DurableRunner crash recovery", () => {
  it("resumes from the last durable checkpoint without redoing earlier steps", async () => {
    const inner = new MemoryJournalStore();
    const crashing = new CrashStore(inner);
    crashing.failOn = (records) =>
      records[0].type === "run.checkpoint" && records[0].data.checkpointSeq === 3;

    const effects: number[] = [];
    const handler = async (job: AdapterJob, ctx: AdapterContext): Promise<AdapterResult> => {
      const start = (job.checkpoint as { step?: number } | undefined)?.step ?? 0;
      for (let i = start; i < 3; i++) {
        effects.push(i);
        await ctx.checkpoint({ step: i + 1 });
      }
      return okResult();
    };

    const clock = new FakeClock();
    const workspaceRoot = tempDir();
    const runner1 = new DurableRunner({
      store: crashing,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: new ManualTimer(clock),
      workspaceRoot,
    });
    const sub = await runner1.submit({ runKey: "crash", command: CMD });
    await eventually(() => crashing.dead);
    await runner1.close();

    const adapter2 = new ScriptedAdapter(handler);
    const runner2 = new DurableRunner({
      store: inner,
      adapter: adapter2,
      clock: clock.now,
      timers: new ManualTimer(clock),
      workspaceRoot,
    });
    const report = await runner2.recover();
    expect(report.resumed).toBe(1);
    await eventually(async () => (await runner2.status(sub.runId))?.status === "succeeded");

    // Steps 0 and 1 were durably checkpointed, so only step 2 repeats.
    expect(effects).toEqual([0, 1, 2, 2]);
    expect(adapter2.calls).toHaveLength(1);
    const info = await runner2.status(sub.runId);
    expect(info?.attempt).toBe(1);
    const records = await inner.read(sub.runId);
    expect(records).not.toBeNull();
    validateJournal(sub.runId, records!);
    const resubmit = await runner2.submit({ runKey: "crash", command: CMD });
    expect(resubmit.deduped).toBe(true);
  });
});

describe("DurableRunner durable wait/signal", () => {
  it("survives a crash while waiting, resumes on signal, and does not burn an attempt", async () => {
    const inner = new MemoryJournalStore();
    let effects = 0;
    const handler = async (_job: AdapterJob, ctx: AdapterContext): Promise<AdapterResult> => {
      const value = await ctx.outbox("prep", async () => {
        effects += 1;
        return effects;
      });
      const result = await ctx.waitForSignal("approval", { timeoutMs: 10_000 });
      return okResult(JSON.stringify({ value, result }));
    };

    const clock = new FakeClock();
    const workspaceRoot = tempDir();
    const runner1 = new DurableRunner({
      store: inner,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: new ManualTimer(clock),
      workspaceRoot,
    });
    const sub = await runner1.submit({ runKey: "wait", command: CMD });
    await eventually(async () => (await runner1.status(sub.runId))?.status === "waiting");
    expect(effects).toBe(1);
    await runner1.close();

    const timer2 = new ManualTimer(clock);
    const runner2 = new DurableRunner({
      store: inner,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: timer2,
      workspaceRoot,
    });
    const report = await runner2.recover();
    expect(report.waiting).toBe(1);
    const before = await runner2.status(sub.runId);
    expect(before?.status).toBe("waiting");
    expect(before?.attempt).toBe(1);

    const signal = await runner2.signal(sub.runId, "approval", { approved: true }, { signalKey: "sig-1" });
    expect(signal.accepted).toBe(true);
    await eventually(async () => (await runner2.status(sub.runId))?.status === "succeeded");
    expect(effects).toBe(1); // outbox result reused, effect not repeated
    const after = await runner2.status(sub.runId);
    expect(after?.attempt).toBe(1);

    const duplicate = await runner2.signal(sub.runId, "approval", {}, { signalKey: "sig-1" });
    expect(duplicate.duplicate).toBe(true);
  });

  it("wakes on the wait deadline and reports timedOut", async () => {
    const h = harness(async (_job, ctx) => {
      const result = await ctx.waitForSignal("approval", { timeoutMs: 1_000 });
      return okResult(result.timedOut ? "timeout" : "signalled");
    });
    const sub = await h.runner.submit({ runKey: "deadline", command: CMD });
    await eventually(async () => (await statusOf(h.runner, sub.runId))?.status === "waiting");
    h.timer.advance(1_000);
    await eventually(async () => (await statusOf(h.runner, sub.runId))?.status === "succeeded");
    const events = await collect(h.runner.stream(sub.runId));
    const signal = events.find((event) => event.type === "run.signal");
    expect(signal?.data?.timedOut).toBe(true);
    const info = await statusOf(h.runner, sub.runId);
    expect(info?.attempt).toBe(1);
  });
});

describe("DurableRunner cancel", () => {
  it("cancels a running run once and aborts the adapter", async () => {
    const h = harness(async (_job, ctx) => {
      await new Promise<void>((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return okResult();
    });
    const sub = await h.runner.submit({ runKey: "cancel", command: CMD });
    await eventually(() => h.adapter.calls.length === 1);
    const first = await h.runner.cancel(sub.runId, "user");
    expect(first).toEqual({ cancelled: true, status: "cancelled" });
    const second = await h.runner.cancel(sub.runId);
    expect(second.cancelled).toBe(false);
    expect(second.status).toBe("cancelled");
    const events = await collect(h.runner.stream(sub.runId));
    expect(events.map((event) => event.type)).toContain("run.cancelled");
  });
});

describe("DurableRunner retries", () => {
  it("retries with bounded exponential backoff then succeeds", async () => {
    let calls = 0;
    const h = harness(
      async () => {
        calls += 1;
        if (calls < 3) return { exitCode: 1, stdout: "", stderr: "boom" };
        return okResult("done");
      },
      { retry: { baseDelayMs: 100, maxDelayMs: 1_000 }, defaultMaxAttempts: 3 },
    );
    const sub = await h.runner.submit({ runKey: "retry", command: CMD });
    await eventually(() => h.adapter.calls.length === 1);
    await eventually(() => h.timer.scheduled.filter((delay) => delay <= 1_000).length === 1);
    h.timer.advance(100);
    await eventually(() => h.adapter.calls.length === 2);
    await eventually(() => h.timer.scheduled.filter((delay) => delay <= 1_000).length === 2);
    h.timer.advance(200);
    await eventually(() => h.adapter.calls.length === 3);
    await eventually(async () => (await statusOf(h.runner, sub.runId))?.status === "succeeded");
    expect(h.timer.scheduled.filter((delay) => delay <= 1_000)).toEqual([100, 200]);
    const info = await statusOf(h.runner, sub.runId);
    expect(info?.attempt).toBe(3);
  });

  it("re-arms the retry timer from the journal after a restart", async () => {
    let calls = 0;
    const handler = async (): Promise<AdapterResult> => {
      calls += 1;
      return calls === 1 ? { exitCode: 1, stdout: "", stderr: "boom" } : okResult();
    };
    const inner = new MemoryJournalStore();
    const clock = new FakeClock();
    const workspaceRoot = tempDir();
    const runner1 = new DurableRunner({
      store: inner,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: new ManualTimer(clock),
      workspaceRoot,
      retry: { baseDelayMs: 1_000, maxDelayMs: 10_000 },
    });
    const sub = await runner1.submit({ runKey: "retry-restart", command: CMD, maxAttempts: 2 });
    await eventually(() => calls === 1);
    await runner1.close();

    clock.advance(400);
    const timer2 = new ManualTimer(clock);
    const runner2 = new DurableRunner({
      store: inner,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: timer2,
      workspaceRoot,
      retry: { baseDelayMs: 1_000, maxDelayMs: 10_000 },
    });
    await runner2.recover();
    expect(timer2.scheduled).toContain(600); // 1000 - 400 elapsed
    timer2.advance(600);
    await eventually(async () => (await runner2.status(sub.runId))?.status === "succeeded");
    expect(calls).toBe(2);
    expect((await runner2.status(sub.runId))?.attempt).toBe(2);
  });

  it("catches up an already-due retry immediately after restart", async () => {
    let calls = 0;
    const handler = async (): Promise<AdapterResult> => {
      calls += 1;
      return calls === 1 ? { exitCode: 1, stdout: "", stderr: "boom" } : okResult();
    };
    const inner = new MemoryJournalStore();
    const clock = new FakeClock();
    const workspaceRoot = tempDir();
    const runner1 = new DurableRunner({
      store: inner,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: new ManualTimer(clock),
      workspaceRoot,
      retry: { baseDelayMs: 1_000, maxDelayMs: 10_000 },
    });
    const sub = await runner1.submit({ runKey: "retry-catchup", command: CMD, maxAttempts: 2 });
    await eventually(() => calls === 1);
    await runner1.close();

    clock.advance(5_000);
    const timer2 = new ManualTimer(clock);
    const runner2 = new DurableRunner({
      store: inner,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: timer2,
      workspaceRoot,
      retry: { baseDelayMs: 1_000, maxDelayMs: 10_000 },
    });
    await runner2.recover();
    expect(timer2.scheduled).toContain(0);
    timer2.runDue();
    await eventually(async () => (await runner2.status(sub.runId))?.status === "succeeded");
  });
});

describe("DurableRunner outbox", () => {
  it("replays an interrupted side effect once when the consumer dedupes by key", async () => {
    const inner = new MemoryJournalStore();
    const crashing = new CrashStore(inner);
    // Crash after the effect ran but before its result was journaled.
    crashing.failOn = (records) => records[0].type === "run.outbox_done";
    let effectCalls = 0;
    const downstream = new Map<string, number>();
    const handler = async (_job: AdapterJob, ctx: AdapterContext): Promise<AdapterResult> => {
      const value = await ctx.outbox("charge", async () => {
        // The downstream double is idempotent by key, as a real payment
        // processor would be: a replay returns the first result.
        if (!downstream.has("charge")) {
          effectCalls += 1;
          downstream.set("charge", effectCalls);
        }
        return downstream.get("charge")!;
      });
      return okResult(String(value));
    };

    const clock = new FakeClock();
    const workspaceRoot = tempDir();
    const runner1 = new DurableRunner({
      store: crashing,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: new ManualTimer(clock),
      workspaceRoot,
    });
    const sub = await runner1.submit({ runKey: "outbox-crash", command: CMD });
    await eventually(() => crashing.dead);
    await runner1.close();
    expect(effectCalls).toBe(1);

    const runner2 = new DurableRunner({
      store: inner,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: new ManualTimer(clock),
      workspaceRoot,
    });
    await runner2.recover();
    await eventually(async () => (await runner2.status(sub.runId))?.status === "succeeded");
    expect(effectCalls).toBe(1);
  });

  it("does not repeat a completed side effect after a crash", async () => {
    const inner = new MemoryJournalStore();
    const crashing = new CrashStore(inner);
    crashing.failOn = (records) => records[0].type === "run.succeeded";
    let effects = 0;
    const handler = async (_job: AdapterJob, ctx: AdapterContext): Promise<AdapterResult> => {
      const value = await ctx.outbox("send", async () => {
        effects += 1;
        return 42;
      });
      ctx.onOutput({ stream: "stdout", text: String(value) });
      return okResult(String(value));
    };

    const clock = new FakeClock();
    const workspaceRoot = tempDir();
    const runner1 = new DurableRunner({
      store: crashing,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: new ManualTimer(clock),
      workspaceRoot,
    });
    const sub = await runner1.submit({ runKey: "outbox", command: CMD });
    await eventually(() => crashing.dead);
    await runner1.close();
    expect(effects).toBe(1);

    const runner2 = new DurableRunner({
      store: inner,
      adapter: new ScriptedAdapter(handler),
      clock: clock.now,
      timers: new ManualTimer(clock),
      workspaceRoot,
    });
    await runner2.recover();
    await eventually(async () => (await runner2.status(sub.runId))?.status === "succeeded");
    expect(effects).toBe(1);
    const events = await collect(runner2.stream(sub.runId));
    expect(events.some((event) => event.type === "run.output" && event.data?.text === "42")).toBe(true);
  });
});

describe("DurableRunner events", () => {
  it("delivers at-least-once and dedupes on the consumer side", async () => {
    const h = harness(async (_job, ctx) => {
      ctx.onOutput({ stream: "stdout", text: "chunk" });
      return okResult("chunk");
    });
    const sub = await h.runner.submit({ runKey: "events", command: CMD });
    await eventually(async () => (await statusOf(h.runner, sub.runId))?.status === "succeeded");

    const first = await collect(h.runner.stream(sub.runId));
    const second = await collect(h.runner.stream(sub.runId));
    expect(second).toEqual(first); // reconnect repeats events

    const seen = new Set<string>();
    const dedupedFirst = await collect(dedupeRunnerEvents(fromArray(first), seen));
    const dedupedSecond = await collect(dedupeRunnerEvents(fromArray(second), seen));
    expect(dedupedFirst.length).toBe(first.length);
    expect(dedupedSecond).toHaveLength(0);
  });

  it("replays from a sequence offset", async () => {
    const h = harness(async () => okResult());
    const sub = await h.runner.submit({ runKey: "offset", command: CMD });
    await eventually(async () => (await statusOf(h.runner, sub.runId))?.status === "succeeded");
    const all = await collect(h.runner.stream(sub.runId));
    const fromThird = await collect(h.runner.stream(sub.runId, { fromSeq: all[1].seq }));
    expect(fromThird.map((event) => event.seq)).toEqual(all.slice(2).map((event) => event.seq));
  });
});

describe("DurableRunner limits and hygiene", () => {
  it("caps checkpoint size and fails the run", async () => {
    const h = harness(
      async (_job, ctx) => {
        await ctx.checkpoint({ big: "x".repeat(70 * 1024) });
        return okResult();
      },
      { defaultMaxAttempts: 1 },
    );
    const sub = await h.runner.submit({ runKey: "big-checkpoint", command: CMD });
    await eventually(async () => (await statusOf(h.runner, sub.runId))?.status === "failed");
    const info = await statusOf(h.runner, sub.runId);
    expect(info?.error).toContain("above the");
  });

  it("kills a runaway executor at the timeout without retrying", async () => {
    const h = harness(
      async (_job, ctx) => {
        await new Promise<void>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return okResult();
      },
      { defaultMaxAttempts: 3 },
    );
    const sub = await h.runner.submit({ runKey: "timeout", command: CMD, timeoutMs: 100 });
    await eventually(() => h.adapter.calls.length === 1);
    h.timer.advance(100);
    await eventually(async () => (await statusOf(h.runner, sub.runId))?.status === "failed");
    const info = await statusOf(h.runner, sub.runId);
    expect(info?.error).toContain("timed out");
    expect(info?.attempt).toBe(1);
  });

  it("never persists secret env values, but passes them to the adapter", async () => {
    let seenToken = "";
    const h = harness(async (job) => {
      seenToken = job.env.API_TOKEN ?? "";
      return okResult();
    });
    const sub = await h.runner.submit({
      runKey: "secrets",
      command: CMD,
      env: { API_TOKEN: "super-secret-value", PATH: "/bin" },
    });
    await eventually(async () => (await statusOf(h.runner, sub.runId))?.status === "succeeded");
    expect(seenToken).toBe("super-secret-value");
    const records = await h.store.read(sub.runId);
    const raw = JSON.stringify(records);
    expect(raw).not.toContain("super-secret-value");
    expect(raw).toContain("[redacted]");
    expect(raw).toContain("/bin");
  });

  it("cleans up the workspace on success and removes terminal state on request", async () => {
    let runCwd = "";
    const workspaceRoot = tempDir();
    const h = harness(
      async (job) => {
        runCwd = job.cwd;
        return okResult();
      },
      { workspaceRoot, cleanupWorkspaces: true },
    );
    const sub = await h.runner.submit({ runKey: "cleanup", command: CMD });
    await eventually(async () => (await statusOf(h.runner, sub.runId))?.status === "succeeded");
    expect(runCwd.startsWith(workspaceRoot)).toBe(true);
    expect(existsSync(runCwd)).toBe(false);
    await expect(h.runner.remove(sub.runId)).resolves.toBe(true);
    await expect(h.runner.status(sub.runId)).resolves.toBeNull();
  });

  it("enforces a per-workspace concurrency cap", async () => {
    let active = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    const h = harness(
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => releases.push(resolve));
        active -= 1;
        return okResult();
      },
      { maxConcurrent: 4, maxPerWorkspace: 1 },
    );
    const first = await h.runner.submit({ runKey: "ws-1", command: CMD, workspaceId: "ws" });
    const second = await h.runner.submit({ runKey: "ws-2", command: CMD, workspaceId: "ws" });
    await eventually(() => releases.length === 1);
    expect(peak).toBe(1);
    releases[0]();
    await eventually(() => releases.length === 2);
    releases[1]();
    await eventually(async () => (await statusOf(h.runner, first.runId))?.status === "succeeded");
    await eventually(async () => (await statusOf(h.runner, second.runId))?.status === "succeeded");
    expect(peak).toBe(1);
  });

  it("starts higher-priority ready runs first", async () => {
    const started: string[] = [];
    const releases: (() => void)[] = [];
    const h = harness(
      async (job) => {
        started.push(job.runKey);
        await new Promise<void>((resolve) => releases.push(resolve));
        return okResult();
      },
      { maxConcurrent: 1 },
    );
    await h.runner.submit({ runKey: "first", command: CMD, priority: 0 });
    await eventually(() => releases.length === 1);
    await h.runner.submit({ runKey: "low", command: CMD, priority: 0 });
    await h.runner.submit({ runKey: "high", command: CMD, priority: 10 });
    await h.runner.submit({ runKey: "mid", command: CMD, priority: 5 });
    releases[0]();
    await eventually(() => releases.length === 2);
    releases[1]();
    await eventually(() => releases.length === 3);
    releases[2]();
    await eventually(() => started.length === 4);
    expect(started).toEqual(["first", "high", "mid", "low"]);
  });
});

describe("remainingDelay (clock skew)", () => {
  it("re-arms for the remaining delay, catches up missed timers, caps backwards jumps", () => {
    expect(remainingDelay(1_000, 400, 1_000)).toBe(600);
    expect(remainingDelay(1_000, 1_000, 1_000)).toBe(0);
    expect(remainingDelay(1_000, 5_000, 1_000)).toBe(0); // missed timer: fire now
    expect(remainingDelay(1_000, -5_000, 1_000)).toBe(1_000); // clock jumped backwards
  });
});

async function* fromArray<T>(items: readonly T[]): AsyncIterable<T> {
  yield* items;
}
