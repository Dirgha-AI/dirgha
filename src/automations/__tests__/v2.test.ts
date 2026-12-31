import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileBackgroundJobStore } from "../../agents/durable.js";
import {
  AUTOMATION_EVENT_CLAIM_HEARTBEAT_MS,
  AUTOMATION_EVENT_CLAIM_TTL_MS,
  AUTOMATION_EVENT_HISTORY_LIMIT,
  AUTOMATION_OUTPUT_TAIL_LIMIT,
  AutomationError,
  AutomationService,
  type AutomationEvent,
} from "../service.js";

const T0 = Date.parse("2026-12-30T00:00:00.000Z");

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function storeFile(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), "dirgha-automations-v2-")), "automations.json");
}

describe("event and prompt automations", () => {
  it("migrates v1 records on write without discarding their cron metadata", async () => {
    const filePath = await storeFile();
    const legacy = {
      schema: "dirgha.automations.v1",
      seq: 1,
      automations: [
        {
          id: "auto_001",
          name: "legacy",
          schedule: "0 9 * * *",
          timezone: "UTC",
          command: "printf legacy",
          enabled: true,
          overlap: "skip",
          missedRun: "skip",
          maxRetries: 1,
          createdAt: "2026-12-29T00:00:00.000Z",
          updatedAt: "2026-12-29T00:00:00.000Z",
          nextRunAt: "2026-12-30T09:00:00.000Z",
        },
      ],
    };
    await writeFile(filePath, JSON.stringify(legacy), "utf8");
    const service = new AutomationService({ filePath, now: () => T0 });
    expect(service.get("auto_001")).toMatchObject({ trigger: "schedule", schedule: "0 9 * * *" });
    // A read never rewrites the user's existing file.
    expect(JSON.parse(await readFile(filePath, "utf8")).schema).toBe("dirgha.automations.v1");
    service.add({ name: "event", event: "issue.updated", prompt: "Summarize this issue" });
    const migrated = JSON.parse(await readFile(filePath, "utf8"));
    expect(migrated.schema).toBe("dirgha.automations.v2");
    expect(migrated.automations).toHaveLength(2);
    expect(migrated.automations[0]).toMatchObject(legacy.automations[0]);
    expect(migrated.automations[1]).toMatchObject({ trigger: "event", event: "issue.updated", prompt: "Summarize this issue" });
  });

  it("requires one trigger and one workflow, and validates event names", async () => {
    const service = new AutomationService({ filePath: await storeFile(), now: () => T0 });
    expect(() => service.add({ name: "bad", event: "x" })).toThrow("exactly one workflow");
    expect(() => service.add({ name: "bad", prompt: "x" })).toThrow("exactly one trigger");
    expect(() => service.add({ name: "bad", schedule: "0 9 * * *", event: "x", command: "x" })).toThrow("exactly one trigger");
    expect(() => service.add({ name: "bad", event: "x", command: "x", prompt: "y" })).toThrow("exactly one workflow");
    expect(() => service.add({ name: "bad", event: "../x", command: "x" })).toThrow("event name");
    expect(() => service.add({ name: "bad", event: "x", command: "x", timezone: "UTC" })).toThrow("only valid");
    await expect(service.emit("../x", { id: "one" })).rejects.toThrow(AutomationError);
    await expect(service.emit("valid.event", {} as { id: string })).rejects.toThrow("event id is required");
    await expect(service.emit("valid.event", { id: "bad id" })).rejects.toThrow("event id");
    await expect(service.emit("valid.event", { id: "one", payload: { big: "x".repeat(70_000) } })).rejects.toThrow("64 KiB");
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(service.emit("valid.event", { id: "one", payload: circular })).rejects.toThrow("not JSON serializable");
  });

  it("dispatches typed payload only to matching enabled workflows", async () => {
    const filePath = await storeFile();
    const calls: Array<{ automation: string; event?: AutomationEvent; source: string }> = [];
    const service = new AutomationService({
      filePath,
      now: () => T0,
      runner: ({ automation, event, source }) => {
        calls.push({ automation: automation.name, event, source });
        return { output: "done" };
      },
    });
    const one = service.add({ name: "one", event: "issue.updated", prompt: "Review" });
    service.add({ name: "other", event: "issue.created", prompt: "Ignore" });
    const paused = service.add({ name: "paused", event: "issue.updated", command: "ignore" });
    service.pause(paused.id);
    const results = await service.emit("issue.updated", { id: "producer-42", payload: { key: "EX-17", count: 2 } });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      automationId: one.id,
      source: "event",
      status: "ok",
      attempts: 1,
      outputTail: "done",
      event: { type: "issue.updated", id: "producer-42", payload: { key: "EX-17", count: 2 } },
    });
    expect(results[0]!.runId).toBe(results[0]!.sessionId.replace(/^ses_/, "run_"));
    expect(calls).toEqual([{ automation: "one", source: "event", event: results[0]!.event }]);
    expect(service.get(one.id)).toMatchObject({ lastEventId: "producer-42", lastOutputTail: "done" });
    await expect(service.tick()).resolves.toEqual([]);
  });

  it("suppresses duplicates after restart and after waiting for an in-flight run", async () => {
    const filePath = await storeFile();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const service = new AutomationService({
      filePath,
      now: () => T0,
      runner: async () => {
        calls += 1;
        await gate;
      },
    });
    service.add({ name: "queued", event: "issue.updated", prompt: "Review", overlap: "queue" });
    const first = service.emit("issue.updated", { id: "same-event" });
    await Promise.resolve();
    const waiting = service.emit("issue.updated", { id: "same-event" });
    release();
    const [ran, duplicate] = await Promise.all([first, waiting]);
    expect(ran[0]!.status).toBe("ok");
    expect(duplicate[0]!.status).toBe("skipped-duplicate");
    expect(duplicate[0]!.runId).toBe(ran[0]!.runId);
    expect(calls).toBe(1);

    const afterRestart = new AutomationService({ filePath, now: () => T0, runner: () => { calls += 1; } });
    const repeated = await afterRestart.emit("issue.updated", { id: "same-event" });
    expect(repeated[0]!.skipped).toBe("duplicate");
    expect(calls).toBe(1);
  });

  it("bounds event history and output tails and fails without a real runner", async () => {
    const filePath = await storeFile();
    const service = new AutomationService({
      filePath,
      now: () => T0,
      runner: () => ({ output: "x".repeat(10_000) }),
    });
    const record = service.add({ name: "bounded", event: "sample", prompt: "Inspect" });
    await service.emit("sample", { id: "initial" });
    expect(service.get(record.id)?.lastOutputTail).toHaveLength(AUTOMATION_OUTPUT_TAIL_LIMIT);
    for (let index = 0; index < AUTOMATION_EVENT_HISTORY_LIMIT; index++) {
      await service.emit("sample", { id: `event-${index}` });
    }
    expect(service.get(record.id)?.recentEventIds).toHaveLength(AUTOMATION_EVENT_HISTORY_LIMIT);
    // The oldest id has been evicted; all retained ids still suppress repeats.
    expect((await service.emit("sample", { id: "event-0" }))[0]?.status).toBe("skipped-duplicate");
    const withoutRunner = new AutomationService({ filePath: await storeFile(), now: () => T0 });
    const missing = withoutRunner.add({ name: "missing", event: "sample", command: "no-op" });
    await expect(withoutRunner.run(missing.id)).rejects.toThrow("runner is not configured");
  });

  it("keeps retries on one deterministic event session", async () => {
    const sessions: string[] = [];
    const service = new AutomationService({
      filePath: await storeFile(),
      now: () => T0,
      runner: ({ sessionId }) => {
        sessions.push(sessionId);
        throw new Error("retry me");
      },
    });
    const record = service.add({ name: "retry", event: "sample", command: "x", maxRetries: 2 });
    const results = await service.emit("sample", { id: "retry-id" });
    expect(results[0]).toMatchObject({ status: "error", attempts: 3, error: "retry me" });
    expect(new Set(sessions).size).toBe(1);
    expect(service.get(record.id)?.lastError).toBe("retry me");
  });
});

describe("automation scheduler store coordination", () => {
  it("claims each due cron slot once across service instances", async () => {
    const filePath = await storeFile();
    const firstRunner: string[] = [];
    const secondRunner: string[] = [];
    const first = new AutomationService({ filePath, now: () => T0, runner: ({ runId }) => { firstRunner.push(runId); } });
    first.add({ name: "shared", schedule: "0 * * * *", command: "x" });
    const second = new AutomationService({ filePath, now: () => T0, runner: ({ runId }) => { secondRunner.push(runId); } });
    const [a, b] = await Promise.all([first.tick(T0 + 3600_000), second.tick(T0 + 3600_000)]);
    expect([...firstRunner, ...secondRunner]).toEqual(["run_auto_001_20261230010000"]);
    expect(a.length + b.length).toBe(1);
    await expect(first.tick(T0 + 3600_000)).resolves.toEqual([]);
    expect(second.list()[0]?.nextRunAt).toBe("2026-12-30T02:00:00.000Z");
  });

  it("preserves another process's additions when a long run completes", async () => {
    const filePath = await storeFile();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = new AutomationService({ filePath, now: () => T0, runner: () => gate });
    const record = running.add({ name: "long", event: "sample", prompt: "Wait" });
    const pending = running.run(record.id);
    await Promise.resolve();
    const cli = new AutomationService({ filePath, now: () => T0 });
    cli.add({ name: "new", event: "other", prompt: "Added meanwhile" });
    release();
    await pending;
    running.reload();
    expect(running.list().map((automation) => automation.name).sort()).toEqual(["long", "new"]);
    const stored = JSON.parse(await readFile(filePath, "utf8"));
    expect(stored.automations).toHaveLength(2);
  });

  it("merges event history with another process's run completion", async () => {
    const filePath = await storeFile();
    const releases = new Map<string, () => void>();
    const service = (id: string) => new AutomationService({
      filePath,
      now: () => T0,
      runner: ({ event: _event }) => new Promise<void>((resolve) => {
        releases.set(id, resolve);
      }),
    });
    const first = service("first");
    const record = first.add({ name: "shared-events", event: "sample", prompt: "Review" });
    const second = service("second");
    const a = first.emit("sample", { id: "event-a" });
    const b = second.emit("sample", { id: "event-b" });
    while (releases.size < 2) await new Promise<void>((resolve) => setImmediate(resolve));
    releases.get("second")!();
    await b;
    first.pause(record.id);
    releases.get("first")!();
    await a;
    const stored = JSON.parse(await readFile(filePath, "utf8")).automations[0];
    expect(stored.recentEventIds).toEqual(["event-b", "event-a"]);
    expect(stored.enabled).toBe(false);
  });

  it("claims an in-flight duplicate across service instances before execution", async () => {
    const filePath = await storeFile();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let runs = 0;
    const first = new AutomationService({
      filePath,
      runner: async () => {
        runs += 1;
        entered();
        await pending;
      },
    });
    const record = first.add({ name: "duplicate", event: "issue.updated", command: "handle" });
    const second = new AutomationService({ filePath, runner: () => { runs += 1; } });
    const original = first.emit("issue.updated", { id: "same-event" });
    await started;
    expect(first.get(record.id)?.pendingEventClaims).toHaveLength(1);
    expect(second.get(record.id)?.recentEventIds).toBeUndefined();
    const duplicate = await second.emit("issue.updated", { id: "same-event" });
    expect(duplicate[0]?.status).toBe("skipped-duplicate");
    expect(duplicate[0]?.runId).not.toBe("");
    expect(runs).toBe(1);
    release();
    await expect(original).resolves.toEqual([expect.objectContaining({ status: "ok" })]);
    expect(first.get(record.id)?.pendingEventClaims).toBeUndefined();
    const completed = await second.emit("issue.updated", { id: "same-event" });
    expect(completed[0]?.status).toBe("skipped-duplicate");
    expect(runs).toBe(1);
  });

  it("recovers an expired event claim without allowing the old owner to complete it", async () => {
    const filePath = await storeFile();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const first = new AutomationService({ filePath, runner: async () => { entered(); await pending; } });
    const record = first.add({ name: "expired", event: "issue.updated", command: "handle" });
    const second = new AutomationService({ filePath, runner: () => undefined });
    const interrupted = first.emit("issue.updated", { id: "retry-after-crash" });
    await started;
    const state = JSON.parse(await readFile(filePath, "utf8"));
    state.automations[0].pendingEventClaims[0].expiresAt = Date.now() - 1;
    await writeFile(filePath, JSON.stringify(state));
    expect(await second.emit("issue.updated", { id: "retry-after-crash" }))
      .toEqual([expect.objectContaining({ status: "ok" })]);
    release();
    await expect(interrupted).rejects.toThrow("claim lost before completion");
    expect(first.get(record.id)?.recentEventIds).toEqual(["retry-after-crash"]);
    expect(first.get(record.id)?.pendingEventClaims).toBeUndefined();
  });

  it("bounds claim duration and forwards lease-loss cancellation to the runner", async () => {
    expect(AUTOMATION_EVENT_CLAIM_TTL_MS).toBe(60_000);
    expect(AUTOMATION_EVENT_CLAIM_HEARTBEAT_MS).toBe(10_000);
    vi.useFakeTimers();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const filePath = await storeFile();
    const service = new AutomationService({
      filePath,
      runner: ({ signal }) => {
        entered();
        signal?.addEventListener("abort", () => { release(); }, { once: true });
        return pending;
      },
    });
    const record = service.add({ name: "renewal-timeout", event: "sample", command: "handle" });
    const original = FileBackgroundJobStore.prototype.withJobLock;
    let failRenewal = false;
    vi.spyOn(FileBackgroundJobStore.prototype, "withJobLock").mockImplementation(
      function <T>(this: FileBackgroundJobStore, id: string, fn: () => T): T {
        if (failRenewal) throw new Error("timed out waiting for background job lock automations-store");
        return original.call(this, id, fn);
      },
    );
    const running = service.emit("sample", { id: "renewal-timeout" });
    await started;
    expect((await readFile(filePath, "utf8"))).toContain("pendingEventClaims");
    failRenewal = true;
    const failed = expect(running).rejects.toThrow("event claim renewal failed: timed out waiting for background job lock");
    await vi.advanceTimersByTimeAsync(AUTOMATION_EVENT_CLAIM_HEARTBEAT_MS);
    await failed;
    failRenewal = false;
    service.reload();
    expect(service.get(record.id)?.recentEventIds).toBeUndefined();
    expect(service.get(record.id)?.pendingEventClaims).toHaveLength(1);
  });

  it("propagates a failed renewal write through the awaited delivery", async () => {
    vi.useFakeTimers();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const service = new AutomationService({
      filePath: await storeFile(),
      runner: async () => { entered(); await pending; },
    });
    service.add({ name: "renewal-write", event: "sample", command: "handle" });
    const running = service.emit("sample", { id: "renewal-write" });
    await started;
    vi.spyOn(service as unknown as { persist: () => void }, "persist").mockImplementation(() => {
      throw new Error("renewal write failed");
    });
    const failed = expect(running).rejects.toThrow("event claim renewal failed: renewal write failed");
    await vi.advanceTimersByTimeAsync(AUTOMATION_EVENT_CLAIM_HEARTBEAT_MS);
    release();
    await failed;
  });

  it("rejects decorated or missing fields in v2 records", async () => {
    const filePath = await storeFile();
    const base = {
      id: "auto_001", name: "validate", trigger: "event", event: "sample",
      prompt: "Review", enabled: true, overlap: "skip", missedRun: "skip",
      maxRetries: 0, createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(),
    };
    for (const changes of [
      { schedule: "* * * * *", timezone: "UTC", nextRunAt: new Date(T0).toISOString() },
      { trigger: undefined },
      { command: "unexpected" },
      { prompt: undefined },
      { pendingEventClaims: [{ eventId: "incomplete" }] },
      { maxRetries: -1 },
      { maxRetries: 0.5 },
      { maxRetries: 11 },
      { trigger: "schedule", schedule: "not-a-cron", timezone: "UTC", nextRunAt: new Date(T0).toISOString() },
      { trigger: "schedule", schedule: "0 9 * * *", timezone: "Not/A_Timezone", nextRunAt: new Date(T0).toISOString() },
      { trigger: "schedule", schedule: "0 9 * * *", timezone: "UTC", nextRunAt: "not-a-timestamp" },
      { model: " " },
      { cwd: " " },
    ]) {
      const persisted = { ...base, ...changes };
      if (changes.trigger === undefined && "trigger" in changes) delete (persisted as Record<string, unknown>).trigger;
      if (changes.prompt === undefined && "prompt" in changes) delete (persisted as Record<string, unknown>).prompt;
      if (changes.trigger === "schedule") delete (persisted as Record<string, unknown>).event;
      await writeFile(filePath, JSON.stringify({
        schema: "dirgha.automations.v2", seq: 1, automations: [persisted],
      }));
      expect(() => new AutomationService({ filePath })).toThrow(AutomationError);
      await expect((async () => {
        const service = new AutomationService({ filePath, runner: () => {
          throw new Error("malformed record must not execute");
        } });
        await service.emit("sample", { id: "reject-before-claim" });
      })()).rejects.toThrow(AutomationError);
    }
  });
});
