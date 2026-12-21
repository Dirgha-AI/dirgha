/**
 * Deterministic crash-recovery / lease-expiry test for the durable runner.
 *
 * Exercises the real `DurableRunner` (src/runner/worker.ts) against the real
 * durable-run store (src/automations/store.ts) with an injected fake clock:
 *
 *   1. Worker A claims the run, checkpoints completed step "fetch", then its
 *      lease is abandoned (simulated crash: no complete, no further heartbeats).
 *   2. The clock advances past the lease expiry. Worker B claims; the store
 *      reclaims the expired lease inline (lease_expired -> retry -> claimed,
 *      attempt 2) and hands the persisted checkpoint to the executor.
 *   3. Worker B skips the already-completed "fetch" step and runs only
 *      "transform", so "fetch" executes exactly once across both attempts.
 *
 * No sleeps, no wall-clock waits, no network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Repository } from "../src/db/repository.ts";
import {
  LeaseConflictError as StoreLeaseConflictError,
  automationById,
  automationRunById,
  checkpointAutomationRun,
  claimAutomationRun,
  completeAutomationRun,
  createAutomation,
  createAutomationRun,
  heartbeatAutomationRun,
  listAutomationRunEvents,
} from "../src/automations/store.ts";
import type { AutomationRunDto, ExecutorResult, RunnerApi, RunnerConfig } from "../src/runner/types.ts";
import { DurableRunner, LeaseConflictError } from "../src/runner/worker.ts";

/**
 * RunnerApi backed directly by the durable-run store with a shared fake clock.
 * Only the transport is in-memory; every state transition is the real store
 * implementation (fenced leases, checkpoints, reclaim, event journal).
 */
class StoreRunnerApi implements RunnerApi {
  private readonly repo: Repository;
  private readonly workspaceId: string;
  private readonly nowIso: () => string;

  constructor(repo: Repository, workspaceId: string, nowIso: () => string) {
    this.repo = repo;
    this.workspaceId = workspaceId;
    this.nowIso = nowIso;
  }

  private rethrowLeaseConflict(error: unknown): never {
    if (error instanceof StoreLeaseConflictError) throw new LeaseConflictError(error.message);
    throw error;
  }

  async claim(req: {
    owner: string;
    leaseMs: number;
    maxRuntimeMs?: number;
    capabilities?: string[];
    runnerId?: string;
  }): Promise<{ run: AutomationRunDto | null; leaseToken?: string }> {
    const claimed = claimAutomationRun(this.repo, this.workspaceId, {
      owner: req.owner,
      leaseMs: req.leaseMs,
      ...(req.maxRuntimeMs !== undefined ? { maxRuntimeMs: req.maxRuntimeMs } : {}),
      ...(req.capabilities !== undefined ? { capabilities: req.capabilities } : {}),
      ...(req.runnerId !== undefined ? { runnerId: req.runnerId } : {}),
      nowIso: this.nowIso(),
    });
    if (!claimed) return { run: null };
    return { run: claimed.run, leaseToken: claimed.leaseToken };
  }

  async getAutomation(automationId: string) {
    const row = automationById(this.repo, this.workspaceId, automationId);
    return row ? { id: row.id, name: row.name, prompt: row.prompt } : null;
  }

  async heartbeat(runId: string, leaseToken: string, extendMs: number): Promise<void> {
    try {
      heartbeatAutomationRun(this.repo, this.workspaceId, runId, {
        leaseToken,
        extendMs,
        nowIso: this.nowIso(),
      });
    } catch (error) {
      this.rethrowLeaseConflict(error);
    }
  }

  async checkpoint(runId: string, leaseToken: string, seq: number, state: unknown): Promise<void> {
    try {
      checkpointAutomationRun(this.repo, this.workspaceId, runId, {
        leaseToken,
        seq,
        state,
        nowIso: this.nowIso(),
      });
    } catch (error) {
      this.rethrowLeaseConflict(error);
    }
  }

  async complete(
    runId: string,
    leaseToken: string,
    body: Parameters<RunnerApi["complete"]>[2],
  ): Promise<void> {
    try {
      completeAutomationRun(this.repo, this.workspaceId, runId, {
        ...body,
        leaseToken,
        nowIso: this.nowIso(),
      });
    } catch (error) {
      this.rethrowLeaseConflict(error);
    }
  }

  async getAvatar() {
    return null;
  }

  async updateAvatarStatus(): Promise<void> {
    // No bound avatar in this test.
  }

  async writeMemory(): Promise<void> {
    // No bound avatar in this test.
  }

  async registerRunner(): Promise<string | null> {
    return null;
  }

  async heartbeatRunner(): Promise<void> {
    // Presence is advisory; not exercised here.
  }

  async getRelayLeg() {
    return null;
  }

  async waitForSignal(): Promise<never> {
    throw new Error("waitForSignal is not used by this test");
  }

  async submitRelayArtifact() {
    return null;
  }
}

function runnerConfig(workspaceId: string, owner: string, signal?: AbortSignal): RunnerConfig {
  return {
    baseUrl: "http://control-plane.invalid",
    workspaceId,
    owner,
    leaseMs: 1_000,
    heartbeatIntervalMs: 60_000,
    pollIntervalMs: 1,
    autoRegister: false,
    ...(signal ? { signal } : {}),
  };
}

describe("DurableRunner crash recovery on lease expiry", () => {
  it("reclaims an expired lease and resumes from checkpoint without re-running a completed step", async () => {
    const repo = new Repository(":memory:");
    const t0 = "2030-01-01T00:00:00.000Z";
    let nowMs = Date.parse(t0);
    const nowIso = () => new Date(nowMs).toISOString();

    try {
      const userId = "usr_crash_recovery";
      repo.createUser({
        id: userId,
        email: "crash-recovery@example.com",
        name: "Crash Recovery",
        passwordHash: "not-used",
        createdAt: t0,
      });
      const workspaceId = "ws_crash_recovery";
      repo.createWorkspace({
        id: workspaceId,
        name: "Crash Recovery",
        slug: "crash-recovery",
        createdBy: userId,
        createdAt: t0,
      });

      const automation = createAutomation(repo, {
        id: "auto_crash_recovery",
        workspaceId,
        name: "Two-step job",
        prompt: "fetch then transform",
        triggerType: "webhook",
        schedule: null,
        timezone: null,
        hookTokenHash: null,
        createdBy: userId,
        createdAt: t0,
        nextRunAt: null,
      });
      const runId = "arun_crash_recovery";
      createAutomationRun(repo, {
        id: runId,
        automationId: automation.id,
        workspaceId,
        status: "queued",
        trigger: "manual",
        runId: null,
        createdAt: t0,
      });

      const api = new StoreRunnerApi(repo, workspaceId, nowIso);
      const executed: string[] = [];
      const fetchCheckpoint = {
        completedSteps: ["fetch"],
        fetched: { id: 42 },
      };

      // Worker A: claims, completes "fetch" and persists its checkpoint, then
      // crashes (aborted without completing or heartbeating again).
      const crashController = new AbortController();
      const workerA = new DurableRunner(
        api,
        {
          async execute(input): Promise<ExecutorResult> {
            executed.push("fetch");
            await input.onCheckpoint(fetchCheckpoint);
            crashController.abort();
            // Never resolve: the worker abandoned the run without completing.
            return await new Promise<ExecutorResult>(() => {});
          },
        },
        runnerConfig(workspaceId, "worker-a-crashed", crashController.signal),
        nowIso,
      );

      const firstOutcome = await workerA.runOnce();
      assert.deepEqual(firstOutcome, { outcome: "aborted", runId, attempt: 1 });
      assert.deepEqual(executed, ["fetch"], "worker A ran only the first step");

      const crashedRow = automationRunById(repo, runId);
      assert.ok(crashedRow);
      assert.equal(crashedRow.status, "running", "abandoned run still holds its lease");
      assert.equal(crashedRow.attempt, 1);
      assert.equal(crashedRow.checkpointSeq, 2);
      assert.deepEqual(crashedRow.checkpoint, fetchCheckpoint);

      // Lease expires at t0 + 1000ms; advance the deterministic clock exactly
      // to expiry so the next claim must reclaim the abandoned lease.
      nowMs = Date.parse(t0) + 1_000;

      // Worker B: claims the reclaimed run, resumes from the persisted
      // checkpoint and skips the already-completed "fetch" step.
      let resumedCheckpoint: unknown = null;
      let resumedRunSnapshot: { attempt: number; checkpointSeq: number } | null = null;
      const workerB = new DurableRunner(
        api,
        {
          async execute(input): Promise<ExecutorResult> {
            resumedCheckpoint = input.checkpoint;
            resumedRunSnapshot = {
              attempt: input.run.attempt,
              checkpointSeq: input.run.checkpointSeq,
            };
            const checkpoint = input.checkpoint as typeof fetchCheckpoint;
            if (!checkpoint.completedSteps.includes("fetch")) {
              executed.push("fetch");
            }
            executed.push("transform");
            await input.onCheckpoint({
              completedSteps: ["fetch", "transform"],
              fetched: checkpoint.fetched,
              transformed: true,
            });
            return { status: "succeeded", output: "fetch->transform" };
          },
        },
        runnerConfig(workspaceId, "worker-b-recovery"),
        nowIso,
      );

      const secondOutcome = await workerB.runOnce();
      assert.deepEqual(secondOutcome, {
        outcome: "succeeded",
        runId,
        attempt: 2,
        output: "fetch->transform",
      });

      assert.deepEqual(resumedCheckpoint, fetchCheckpoint, "worker B receives worker A's checkpoint");
      assert.deepEqual(resumedRunSnapshot, { attempt: 2, checkpointSeq: 2 });
      assert.deepEqual(
        executed,
        ["fetch", "transform"],
        "the already-completed fetch step must not be executed a second time",
      );

      const finalRow = automationRunById(repo, runId);
      assert.ok(finalRow);
      assert.equal(finalRow.status, "succeeded");
      assert.equal(finalRow.attempt, 2, "reclaim consumed the next attempt");
      assert.equal(finalRow.checkpointSeq, 4);
      assert.deepEqual(finalRow.checkpoint, {
        completedSteps: ["fetch", "transform"],
        fetched: { id: 42 },
        transformed: true,
      });

      const events = listAutomationRunEvents(repo, workspaceId, runId);
      assert.deepEqual(
        events.map((event) => event.kind),
        [
          "claimed",
          "heartbeat",
          "checkpoint",
          "checkpoint",
          "lease_expired",
          "retry",
          "claimed",
          "heartbeat",
          "checkpoint",
          "checkpoint",
          "succeeded",
        ],
      );
      const leaseExpired = events.find((event) => event.kind === "lease_expired");
      assert.deepEqual(leaseExpired?.data, { owner: "worker-a-crashed", attempt: 1 });
      const reclaimRetry = events.find((event) => event.kind === "retry");
      assert.equal((reclaimRetry?.data as { errorClass?: string }).errorClass, "lease_expired");
      const secondClaim = events.filter((event) => event.kind === "claimed")[1];
      assert.equal((secondClaim?.data as { attempt?: number }).attempt, 2);
      assert.equal((secondClaim?.data as { owner?: string }).owner, "worker-b-recovery");
      assert.equal(events.at(-1)?.kind, "succeeded");
    } finally {
      repo.close();
    }
  });
});
