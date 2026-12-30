import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AutomationError,
  AutomationService,
  isValidTimezone,
  nextCronTimeInZone,
} from "../service.js";
import { parseCron } from "../../cli/loop.js";

async function storeFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-automations-"));
  return join(dir, "automations.json");
}

const T0 = Date.parse("2026-12-30T00:00:00.000Z");

describe("automations service", () => {
  it("adds, lists, removes and deduplicates by idempotency key", async () => {
    const filePath = await storeFile();
    const service = new AutomationService({ filePath, now: () => T0 });
    const a = service.add({
      name: "nightly",
      schedule: "0 9 * * *",
      command: "dirgha run nightly",
      idempotencyKey: "req-1",
    });
    expect(a.id).toBe("auto_001");
    expect(a.nextRunAt).toBe("2026-12-30T09:00:00.000Z");
    expect(a.overlap).toBe("skip");
    expect(a.missedRun).toBe("skip");
    expect(a.timezone).toBe("UTC");
    const again = service.add({
      name: "nightly",
      schedule: "0 9 * * *",
      command: "dirgha run nightly",
      idempotencyKey: "req-1",
    });
    expect(again.id).toBe(a.id);
    expect(service.list()).toHaveLength(1);
    service.remove(a.id);
    expect(service.list()).toHaveLength(0);
  });

  it("rejects invalid schedules, timezones and commands", async () => {
    const filePath = await storeFile();
    const service = new AutomationService({ filePath, now: () => T0 });
    expect(() => service.add({ name: "bad", schedule: "not cron", command: "x" })).toThrow(
      AutomationError,
    );
    expect(() =>
      service.add({ name: "bad", schedule: "0 9 * * *", command: "x", timezone: "Mars/Olympus" }),
    ).toThrow(AutomationError);
    expect(() => service.add({ name: "bad", schedule: "0 9 * * *", command: "  " })).toThrow(
      AutomationError,
    );
    expect(isValidTimezone("America/New_York")).toBe(true);
    expect(isValidTimezone("Not/AZone")).toBe(false);
  });

  it("computes timezone-aware next runs across a DST boundary", async () => {
    const spec = parseCron("0 9 * * *");
    const beforeDst = Date.parse("2026-03-07T00:00:00.000Z");
    const dayOfDst = Date.parse("2026-03-08T00:00:00.000Z");
    expect(new Date(nextCronTimeInZone(spec, beforeDst, "America/New_York")).toISOString()).toBe(
      "2026-03-07T14:00:00.000Z",
    );
    expect(new Date(nextCronTimeInZone(spec, dayOfDst, "America/New_York")).toISOString()).toBe(
      "2026-03-08T13:00:00.000Z",
    );
    const kolkata = parseCron("30 9 * * *");
    expect(
      new Date(nextCronTimeInZone(kolkata, Date.parse("2026-12-30T00:00:00.000Z"), "Asia/Kolkata")).toISOString(),
    ).toBe("2026-12-30T04:00:00.000Z");
  });

  it("runs due automations once, advances nextRunAt and records the run id", async () => {
    const filePath = await storeFile();
    const calls: string[] = [];
    const service = new AutomationService({
      filePath,
      now: () => T0,
      runner: ({ runId, automation }) => {
        calls.push(`${automation.name}:${runId}`);
      },
    });
    const a = service.add({ name: "hourly", schedule: "0 * * * *", command: "echo hi" });
    const results = await service.tick(T0 + 60 * 60 * 1000);
    expect(calls).toEqual(["hourly:run_auto_001_20261230010000"]);
    expect(results[0]).toMatchObject({ automationId: a.id, status: "ok", attempts: 1 });
    const updated = service.get(a.id)!;
    expect(updated.lastStatus).toBe("ok");
    expect(updated.lastRunId).toBe("run_auto_001_20261230010000");
    expect(updated.nextRunAt).toBe("2026-12-30T02:00:00.000Z");
    // A second tick at the same instant finds nothing due.
    expect(await service.tick(T0 + 60 * 60 * 1000)).toEqual([]);
  });

  it("follows the missed-run policy (skip vs run-once)", async () => {
    const filePath = await storeFile();
    const calls: string[] = [];
    const service = new AutomationService({
      filePath,
      now: () => T0,
      runner: ({ automation }) => {
        calls.push(automation.name);
      },
    });
    const skip = service.add({ name: "skip", schedule: "0 9 * * *", command: "x", missedRun: "skip" });
    const once = service.add({ name: "once", schedule: "0 9 * * *", command: "x", missedRun: "run-once" });
    const late = Date.parse("2026-12-31T10:00:00.000Z");
    const results = await service.tick(late);
    const skipResult = results.find((r) => r.automationId === skip.id)!;
    const onceResult = results.find((r) => r.automationId === once.id)!;
    expect(skipResult.status).toBe("skipped-missed");
    expect(skipResult.skipped).toBe("missed");
    expect(onceResult.status).toBe("ok");
    expect(onceResult.scheduledFor).toBe("2026-12-30T09:00:00.000Z");
    expect(calls).toEqual(["once"]);
    expect(service.get(skip.id)!.nextRunAt).toBe("2027-01-01T09:00:00.000Z");
    expect(service.get(once.id)!.nextRunAt).toBe("2027-01-01T09:00:00.000Z");
  });

  it("skips an overlapping run by default and can queue instead", async () => {
    const filePath = await storeFile();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const service = new AutomationService({
      filePath,
      now: () => T0,
      runner: async () => {
        started += 1;
        await gate;
      },
    });
    const a = service.add({ name: "slow", schedule: "0 * * * *", command: "x" });
    const first = service.run(a.id);
    await Promise.resolve();
    const overlap = await service.run(a.id);
    expect(overlap.status).toBe("skipped-overlap");
    expect(overlap.skipped).toBe("overlap");
    release();
    await first;
    expect(started).toBe(1);

    // queue policy waits for the in-flight run and then runs.
    const qPath = await storeFile();
    let qRelease!: () => void;
    const qGate = new Promise<void>((resolve) => {
      qRelease = resolve;
    });
    let qStarted = 0;
    const queued = new AutomationService({
      filePath: qPath,
      now: () => T0,
      runner: async () => {
        qStarted += 1;
        if (qStarted === 1) await qGate;
      },
    });
    const b = queued.add({ name: "queued", schedule: "0 * * * *", command: "x", overlap: "queue" });
    const qFirst = queued.run(b.id);
    await Promise.resolve();
    const qSecond = queued.run(b.id);
    qRelease();
    const [r1, r2] = await Promise.all([qFirst, qSecond]);
    expect([r1.status, r2.status]).toEqual(["ok", "ok"]);
    expect(qStarted).toBe(2);
  });

  it("bounds retries and records the final error", async () => {
    const filePath = await storeFile();
    let attempts = 0;
    const service = new AutomationService({
      filePath,
      now: () => T0,
      runner: () => {
        attempts += 1;
        if (attempts < 3) throw new Error(`boom ${attempts}`);
      },
    });
    const a = service.add({ name: "flaky", schedule: "0 9 * * *", command: "x", maxRetries: 2 });
    const result = await service.run(a.id);
    expect(result.status).toBe("ok");
    expect(result.attempts).toBe(3);
    expect(service.get(a.id)!.lastError).toBeUndefined();

    const failPath = await storeFile();
    const failing = new AutomationService({
      filePath: failPath,
      now: () => T0,
      runner: () => {
        throw new Error("always");
      },
    });
    const b = failing.add({ name: "fail", schedule: "0 9 * * *", command: "x", maxRetries: 1 });
    const failed = await failing.run(b.id);
    expect(failed.status).toBe("error");
    expect(failed.attempts).toBe(2);
    expect(failing.get(b.id)!.lastStatus).toBe("error");
    expect(failing.get(b.id)!.lastError).toContain("always");
  });

  it("dry-run reports expected ids without mutating the store", async () => {
    const filePath = await storeFile();
    let ran = 0;
    const service = new AutomationService({
      filePath,
      now: () => T0,
      runner: () => {
        ran += 1;
      },
    });
    const a = service.add({ name: "dry", schedule: "0 9 * * *", command: "x" });
    const result = await service.run(a.id, { dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.runId).toMatch(/^run_auto_001_/);
    expect(result.sessionId).toMatch(/^ses_auto_001_/);
    expect(ran).toBe(0);
    expect(service.get(a.id)!.lastRunAt).toBeUndefined();
    // A fresh service reads the same untouched state.
    const reopened = new AutomationService({ filePath });
    expect(reopened.get(a.id)!.lastRunAt).toBeUndefined();
  });

  it("pauses, resumes and fails closed on a corrupt store", async () => {
    const filePath = await storeFile();
    const service = new AutomationService({ filePath, now: () => T0 });
    const a = service.add({ name: "pausable", schedule: "0 * * * *", command: "x" });
    service.pause(a.id);
    expect(service.get(a.id)!.enabled).toBe(false);
    expect(await service.tick(T0 + 60 * 60 * 1000)).toEqual([]);
    const resumed = service.resume(a.id);
    expect(resumed.enabled).toBe(true);
    expect(resumed.nextRunAt).toBe("2026-12-30T01:00:00.000Z");

    const badPath = await storeFile();
    await writeFile(badPath, "{broken", "utf8");
    expect(() => new AutomationService({ filePath: badPath })).toThrow(AutomationError);
  });
});
