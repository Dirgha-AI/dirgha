import { describe, expect, it } from "vitest";
import { JobScheduler, LabOpsError, type LabOpsErrorCode } from "../src/index.js";

function expectCode(action: () => unknown, code: LabOpsErrorCode): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(LabOpsError);
    expect((error as LabOpsError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

describe("JobScheduler", () => {
  it("enqueues deterministic ids and exposes defensive snapshots", () => {
    const scheduler = new JobScheduler();
    const first = scheduler.enqueue({ campaign_id: "campaign-a", kind: "measure", payload: { well: "A1" } });
    const second = scheduler.enqueue({ campaign_id: "campaign-a", kind: "measure" });
    expect(first).toMatchObject({ job_id: "job-000001", state: "queued", worker_id: null, attempts: 0 });
    expect(second.job_id).toBe("job-000002");
    expect(scheduler.list().map((job) => job.job_id)).toEqual(["job-000001", "job-000002"]);

    (first.payload as unknown as { well: string }).well = "mutated";
    expect(scheduler.get("job-000001")?.payload.well).toBe("A1");
    expectCode(() => scheduler.enqueue({ campaign_id: "campaign-a", kind: "measure", job_id: "job-000001" }), "JOB_ALREADY_EXISTS");
  });

  it("lets exactly one of two racing workers claim one job", async () => {
    const scheduler = new JobScheduler();
    scheduler.enqueue({ job_id: "job-race", campaign_id: "campaign-a", kind: "measure" });

    async function worker(worker_id: string) {
      await Promise.resolve();
      try {
        return { ok: true as const, job: scheduler.claim("job-race", worker_id) };
      } catch (error) {
        return { ok: false as const, code: (error as LabOpsError).code };
      }
    }

    const outcomes = await Promise.all([worker("worker-a"), worker("worker-b")]);
    const winners = outcomes.filter((outcome) => outcome.ok);
    const losers = outcomes.filter((outcome) => !outcome.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toMatchObject({ code: "JOB_ALREADY_CLAIMED" });
    const winnerId = winners[0]!.ok ? winners[0]!.job.worker_id : null;
    expect(scheduler.get("job-race")).toMatchObject({ state: "claimed", worker_id: winnerId, attempts: 1 });
  });

  it("keeps a single winner across repeated race iterations", async () => {
    for (let iteration = 0; iteration < 25; iteration += 1) {
      const scheduler = new JobScheduler();
      const job = scheduler.enqueue({ campaign_id: `campaign-${iteration}`, kind: "measure" });
      const workers = ["w1", "w2", "w3"].map(async (worker_id, index) => {
        await Promise.resolve();
        await Promise.resolve();
        try {
          return scheduler.claim(job.job_id, `${worker_id}-${index}`).worker_id;
        } catch (error) {
          expect((error as LabOpsError).code).toBe("JOB_ALREADY_CLAIMED");
          return null;
        }
      });
      const claimed = (await Promise.all(workers)).filter((winner) => winner !== null);
      expect(claimed).toHaveLength(1);
      expect(scheduler.get(job.job_id)?.attempts).toBe(1);
    }
  });

  it("claims distinct jobs atomically with claimNext", async () => {
    const scheduler = new JobScheduler();
    scheduler.enqueue({ job_id: "job-a", campaign_id: "campaign-a", kind: "measure" });
    scheduler.enqueue({ job_id: "job-b", campaign_id: "campaign-b", kind: "measure" });
    const outcomes = await Promise.all(["w1", "w2", "w3"].map(async (worker_id) => {
      await Promise.resolve();
      return scheduler.claimNext(worker_id);
    }));
    const claimedIds = outcomes.filter((job) => job !== null).map((job) => job!.job_id).sort();
    expect(claimedIds).toEqual(["job-a", "job-b"]);
    expect(new Set(outcomes.filter((job) => job !== null).map((job) => job!.worker_id)).size).toBe(2);
    expect(outcomes.filter((job) => job === null)).toHaveLength(1);
    expect(scheduler.claimNext("w4")).toBeNull();
  });

  it("completes, fails and requeues only by the owning worker", () => {
    const scheduler = new JobScheduler();
    scheduler.enqueue({ job_id: "job-1", campaign_id: "campaign-a", kind: "measure" });
    scheduler.claim("job-1", "worker-a");

    expectCode(() => scheduler.complete("job-1", "worker-b"), "JOB_NOT_OWNED");
    expectCode(() => scheduler.fail("job-1", "worker-b", "no"), "JOB_NOT_OWNED");
    expectCode(() => scheduler.claim("job-1", "worker-b"), "JOB_ALREADY_CLAIMED");

    expect(scheduler.requeue("job-1", "worker-a")).toMatchObject({ state: "queued", worker_id: null, attempts: 1 });
    expect(scheduler.claim("job-1", "worker-b")).toMatchObject({ state: "claimed", worker_id: "worker-b", attempts: 2 });
    expect(scheduler.complete("job-1", "worker-b", { value: 4.2 })).toMatchObject({
      state: "completed",
      result: { value: 4.2 },
    });
    expectCode(() => scheduler.complete("job-1", "worker-b"), "JOB_NOT_QUEUED");
    expectCode(() => scheduler.claim("job-1", "worker-a"), "JOB_NOT_QUEUED");

    scheduler.enqueue({ job_id: "job-2", campaign_id: "campaign-a", kind: "measure" });
    scheduler.claim("job-2", "worker-a");
    expect(scheduler.fail("job-2", "worker-a", "reader offline")).toMatchObject({
      state: "failed",
      failure_reason: "reader offline",
    });
    expect(scheduler.get("missing")).toBeUndefined();
    expectCode(() => scheduler.claim("missing", "w1"), "JOB_NOT_FOUND");
  });

  it("validates inputs and rejects unknown jobs", () => {
    const scheduler = new JobScheduler();
    expectCode(() => scheduler.enqueue({ campaign_id: "", kind: "measure" }), "INVALID_INPUT");
    expectCode(() => scheduler.enqueue({ campaign_id: "c", kind: "measure", payload: [] as unknown as Record<string, unknown> }), "INVALID_INPUT");
    expectCode(() => scheduler.claim("missing", "w1"), "JOB_NOT_FOUND");
    expectCode(() => scheduler.claim("job-1", ""), "INVALID_INPUT");
  });
});
