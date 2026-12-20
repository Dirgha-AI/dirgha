/**
 * Shared test doubles for the runner suites: a fake clock, a manual timer,
 * a scripted adapter, a crash-injecting journal store and small async
 * helpers. Not a test file itself.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type {
  AdapterContext,
  AdapterJob,
  AdapterResult,
  RunnerAdapter,
  RunnerCapabilities,
  RunnerEvent,
} from "../iface.js";
import type { JournalRecord, JournalStore } from "../journal.js";
import type { RunnerTimer } from "../durable-runner.js";

export class FakeClock {
  ms: number;

  constructor(start = Date.parse("2026-12-19T00:00:00Z")) {
    this.ms = start;
  }

  now = (): Date => new Date(this.ms);

  advance(ms: number): void {
    this.ms += ms;
  }

  set(ms: number): void {
    this.ms = ms;
  }
}

export class ManualTimer implements RunnerTimer {
  readonly clock: FakeClock;
  readonly scheduled: number[] = [];
  private seq = 1;
  private readonly tasks = new Map<number, { at: number; fn: () => void }>();

  constructor(clock: FakeClock) {
    this.clock = clock;
  }

  schedule(delayMs: number, fn: () => void): () => void {
    const id = this.seq++;
    const delay = Math.max(0, delayMs);
    this.scheduled.push(delay);
    this.tasks.set(id, { at: this.clock.ms + delay, fn });
    return () => {
      this.tasks.delete(id);
    };
  }

  get pending(): number {
    return this.tasks.size;
  }

  /** Run every task whose deadline has passed (snapshot, so new tasks wait). */
  runDue(): number {
    let fired = 0;
    const snapshot = [...this.tasks.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [id, task] of snapshot) {
      if (task.at > this.clock.ms) continue;
      this.tasks.delete(id);
      fired += 1;
      task.fn();
    }
    return fired;
  }

  advance(ms: number): number {
    this.clock.advance(ms);
    return this.runDue();
  }
}

export function adapterCapabilities(
  overrides: Partial<RunnerCapabilities> = {},
): RunnerCapabilities {
  return {
    adapter: "scripted",
    isolationTier: "none",
    platform: process.platform,
    streaming: false,
    cancel: true,
    durable: false,
    fileMaterialization: true,
    worktreeMaterialization: true,
    snapshot: false,
    network: "allow",
    secrets: false,
    maxConcurrency: null,
    ...overrides,
  };
}

export type AdapterHandler = (
  job: AdapterJob,
  ctx: AdapterContext,
) => Promise<AdapterResult>;

export class ScriptedAdapter implements RunnerAdapter {
  readonly name: string;
  readonly calls: AdapterJob[] = [];
  readonly contexts: AdapterContext[] = [];
  handler: AdapterHandler;
  private readonly caps: RunnerCapabilities;

  constructor(handler: AdapterHandler, opts: { name?: string; caps?: Partial<RunnerCapabilities> } = {}) {
    this.handler = handler;
    this.name = opts.name ?? "scripted";
    this.caps = adapterCapabilities({ adapter: this.name, ...opts.caps });
  }

  capabilities(): RunnerCapabilities {
    return this.caps;
  }

  async execute(job: AdapterJob, ctx: AdapterContext): Promise<AdapterResult> {
    this.calls.push(job);
    this.contexts.push(ctx);
    return this.handler(job, ctx);
  }
}

export function okResult(stdout = "", stderr = ""): AdapterResult {
  return { exitCode: 0, stdout, stderr };
}

/**
 * Journal store that can simulate a process crash: once `failOn` matches
 * (or `dead` is set), every append throws. Reads keep working so a new
 * runner can recover the durable prefix.
 */
export class CrashStore implements JournalStore {
  readonly kind: string;
  dead = false;
  failOn?: (records: readonly JournalRecord[]) => boolean;
  private readonly inner: JournalStore;

  constructor(inner: JournalStore) {
    this.inner = inner;
    this.kind = `crash(${inner.kind})`;
  }

  read(runId: string): Promise<JournalRecord[] | null> {
    return this.inner.read(runId);
  }

  async append(runId: string, records: readonly JournalRecord[]): Promise<void> {
    if (this.dead || (this.failOn && this.failOn(records))) {
      this.dead = true;
      throw new Error("simulated crash: journal store unavailable");
    }
    await this.inner.append(runId, records);
  }

  list(): Promise<string[]> {
    return this.inner.list();
  }

  remove(runId: string): Promise<void> {
    return this.inner.remove(runId);
  }
}

export async function collect(
  events: AsyncIterable<RunnerEvent>,
): Promise<RunnerEvent[]> {
  const out: RunnerEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

/** Poll until `fn` returns truthy (real timers; bounded). */
export async function eventually<T>(
  fn: () => T | Promise<T>,
  timeoutMs = 5_000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("eventually: timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
