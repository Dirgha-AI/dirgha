import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendJobEvent,
  attachWatcher,
  BACKGROUND_JOB_SCHEMA,
  checkpointOf,
  claimJob,
  createBackgroundJob,
  detachWatcher,
  FileBackgroundJobStore,
  finishJob,
  getJobSnapshot,
  normalizeManifest,
  releaseLease,
  renewLease,
  runDurableJob,
  type BackgroundJobManifest,
} from "../durable.js";
import type { BackgroundRunHooks, BackgroundRunRequest, BackgroundRunResult, BackgroundRunner } from "../background.js";
import type { CustomAgentDefinition } from "../definitions.js";

function definition(overrides: Partial<CustomAgentDefinition> = {}): CustomAgentDefinition {
  return {
    name: "helper",
    description: "A helper",
    tools: { allow: ["fs_read"], deny: [] },
    prompt: "You help carefully.",
    path: "/repo/.dirgha/agents/helper.md",
    source: "project",
    ...overrides,
  };
}

async function storeWithDir(): Promise<FileBackgroundJobStore> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-durable-"));
  return new FileBackgroundJobStore({ dir });
}

function fakeRunner(behaviour: (request: BackgroundRunRequest, hooks: BackgroundRunHooks) => Promise<BackgroundRunResult>): BackgroundRunner & { calls: number } {
  const runner = {
    calls: 0,
    async run(request: BackgroundRunRequest, hooks: BackgroundRunHooks): Promise<BackgroundRunResult> {
      runner.calls++;
      return behaviour(request, hooks);
    },
  };
  return runner;
}

describe("durable background jobs", () => {
  it("creates a queued manifest and advances the checkpoint on each event", async () => {
    const store = await storeWithDir();
    const job = createBackgroundJob(store, {
      definition: definition(),
      task: "do the thing",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read", "shell"],
      now: 1000,
    });
    expect(job.state).toBe("queued");
    expect(job.checkpointSeq).toBe(1);
    expect(job.tools).toEqual(["fs_read"]);

    const appended = appendJobEvent(store, job.id, { type: "progress", lastLine: "halfway", usage: { inputTokens: 5, outputTokens: 2 } }, { now: 2000 });
    expect(appended.ok).toBe(true);
    if (!appended.ok) return;
    expect(appended.event.seq).toBe(2);
    expect(appended.manifest.checkpointSeq).toBe(2);
    expect(appended.manifest.usage).toEqual({ inputTokens: 5, outputTokens: 2 });

    const snapshot = getJobSnapshot(store, job.id, 1);
    expect(snapshot?.events.map((event) => event.seq)).toEqual([2]);
    expect(snapshot?.checkpoint.seq).toBe(2);

    const lines = (await readFile(store.eventsPath(job.id), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
  });

  it("refuses a second live supervisor through the lease and lets an expired lease resume from the exact checkpoint", async () => {
    const store = await storeWithDir();
    const job = createBackgroundJob(store, {
      definition: definition(),
      task: "resume me",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const first = claimJob(store, job.id, { owner: "supervisor-a", now: 2000, ttlMs: 1000 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.resumed).toBe(false);
    const progress = appendJobEvent(store, job.id, { type: "progress", lastLine: "at step 3" }, { now: 2500, owner: "supervisor-a" });
    expect(progress.ok).toBe(true);

    const held = claimJob(store, job.id, { owner: "supervisor-b", now: 2600, ttlMs: 1000 });
    expect(held.ok).toBe(false);
    if (held.ok) return;
    expect(held.reason).toBe("lease-held");
    expect(held.holder).toBe("supervisor-a");

    // A crash left the lease to expire: the next supervisor resumes at the last checkpoint.
    const resumed = claimJob(store, job.id, { owner: "supervisor-b", now: 4000, ttlMs: 1000 });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.resumed).toBe(true);
    expect(resumed.fromSeq).toBe(progress.ok ? progress.event.seq : -1);
    expect(resumed.events.map((event) => event.type)).toEqual(["resumed", "state"]);
    expect(resumed.checkpoint.state).toBe("running");
    expect(resumed.manifest.attempt).toBe(2);

    // The original owner lost its lease and can no longer append or finish.
    const stale = appendJobEvent(store, job.id, { type: "progress", lastLine: "ghost" }, { now: 4100, owner: "supervisor-a" });
    expect(stale).toEqual({ ok: false, reason: "lease-lost" });
    const staleFinish = finishJob(store, job.id, {
      owner: "supervisor-a",
      state: "completed",
      lastLine: "done",
      usage: { inputTokens: 0, outputTokens: 0 },
      now: 4200,
    });
    expect(staleFinish.ok).toBe(false);
    if (!staleFinish.ok) expect(staleFinish.reason).toBe("lease-lost");
    expect(renewLease(store, job.id, "supervisor-a", { now: 4100 })).toBe(false);
    expect(renewLease(store, job.id, "supervisor-b", { now: 4100, ttlMs: 1000 })).toBe(true);
  });

  it("runs a job to completion with progress checkpoints and clears the lease", async () => {
    const store = await storeWithDir();
    const job = createBackgroundJob(store, {
      definition: definition(),
      task: "finish this",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const runner = fakeRunner(async (_request, hooks) => {
      hooks.update({ lastLine: "step 1", usage: { inputTokens: 1, outputTokens: 1 } });
      hooks.update({ lastLine: "step 2", sessionId: "run_ses" });
      return { output: "all done\n", usage: { inputTokens: 10, outputTokens: 4 }, sessionId: "run_ses" };
    });
    const outcome = await runDurableJob({ store, jobId: job.id, owner: "supervisor-a", runner, now: () => 5000 });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.resumedFrom).toBe(1);
    expect(outcome.manifest.state).toBe("completed");
    expect(outcome.manifest.lease).toBeUndefined();
    expect(outcome.manifest.lastLine).toBe("all done");
    expect(outcome.manifest.usage).toEqual({ inputTokens: 10, outputTokens: 4 });
    expect(outcome.checkpoint.seq).toBe(5);
    expect(outcome.events.map((event) => event.type)).toEqual(["created", "state", "progress", "progress", "output"].slice(1));

    const terminal = await runDurableJob({ store, jobId: job.id, owner: "supervisor-b", runner, now: () => 5100 });
    expect(terminal).toMatchObject({ ok: false, reason: "terminal" });
  });

  it("records a failed run and stops writing once the lease is lost mid-run", async () => {
    const store = await storeWithDir();
    const failedJob = createBackgroundJob(store, {
      definition: definition(),
      task: "explode",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const failing = fakeRunner(async () => {
      throw new Error("runner crashed");
    });
    const failed = await runDurableJob({ store, jobId: failedJob.id, owner: "supervisor-a", runner: failing, now: () => 2000 });
    expect(failed.ok).toBe(true);
    if (!failed.ok) return;
    expect(failed.manifest.state).toBe("failed");
    expect(failed.manifest.error).toBe("runner crashed");

    let clock = 3000;
    const stolenJob = createBackgroundJob(store, {
      definition: definition(),
      task: "stolen lease",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const slow = fakeRunner(async (_request, hooks) => {
      hooks.update({ lastLine: "working" });
      clock = 999_999; // a second supervisor claims the expired lease while this one is stalled
      const other = claimJob(store, stolenJob.id, { owner: "supervisor-b", now: clock, ttlMs: 1000 });
      expect(other.ok).toBe(true);
      clock += 10;
      hooks.update({ lastLine: "should not land" });
      return { output: "late output", usage: { inputTokens: 0, outputTokens: 0 } };
    });
    const lost = await runDurableJob({
      store,
      jobId: stolenJob.id,
      owner: "supervisor-a",
      runner: slow,
      now: () => clock,
      leaseTtlMs: 5000,
    });
    expect(lost).toMatchObject({ ok: false, reason: "lease-lost" });
    const state = store.loadManifest(stolenJob.id)!;
    expect(state.state).toBe("running");
    expect(state.lease?.owner).toBe("supervisor-b");
    expect(store.readEvents(stolenJob.id).some((event) => event.type === "output")).toBe(false);
  });

  it("attaches and detaches watchers idempotently without touching the run state", async () => {
    const store = await storeWithDir();
    const job = createBackgroundJob(store, {
      definition: definition(),
      task: "watch me",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const attached = attachWatcher(store, job.id, { watcherId: "wat_1", label: "desktop", now: 1100 });
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;
    expect(attached.attached).toBe(true);
    expect(attached.manifest.attachments).toHaveLength(1);
    const again = attachWatcher(store, job.id, { watcherId: "wat_1", now: 1200 });
    expect(again.ok && again.attached).toBe(false);
    expect(again.ok && again.manifest.attachments).toHaveLength(1);
    expect(again.ok && again.checkpoint.state).toBe("queued");

    const detached = detachWatcher(store, job.id, "wat_1", { now: 1300 });
    expect(detached.ok && detached.removed).toBe(true);
    const detachedAgain = detachWatcher(store, job.id, "wat_1", { now: 1400 });
    expect(detachedAgain.ok && detachedAgain.removed).toBe(false);
    expect(attachWatcher(store, "missing", {}).ok).toBe(false);
    expect(releaseLease(store, job.id, "nobody")).toBe(false);
  });

  it("normalizes older manifests and refuses unknown schema versions", async () => {
    const store = await storeWithDir();
    const job = createBackgroundJob(store, {
      definition: definition(),
      task: "legacy",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const old = {
      schema: BACKGROUND_JOB_SCHEMA,
      id: job.id,
      name: "legacy",
      task: "legacy",
      definition: definition(),
      tools: ["fs_read"],
      cwd: "/repo",
      ownerSessionId: "ses_1",
      state: "queued",
      createdAt: 1,
      updatedAt: 1,
    } as unknown as BackgroundJobManifest;
    const normalized = normalizeManifest(old);
    expect(normalized?.checkpointSeq).toBe(0);
    expect(normalized?.attempt).toBe(0);
    expect(normalized?.attachments).toEqual([]);
    expect(normalizeManifest({ ...old, schema: "dirgha.background-job.v0" })).toBeUndefined();
    expect(normalizeManifest({ ...old, state: "exploded" })).toBeUndefined();

    await writeFile(store.manifestPath(job.id), JSON.stringify({ ...old, schema: "nope" }));
    expect(store.loadManifest(job.id)).toBeUndefined();
    expect(checkpointOf(job).state).toBe("queued");
  });

  it("heartbeats the lease so a long quiet run keeps its lease and a rival claim is refused", async () => {
    const store = await storeWithDir();
    const job = createBackgroundJob(store, {
      definition: definition(),
      task: "long quiet run",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    let rival: ReturnType<typeof claimJob> | undefined;
    let peer: ReturnType<typeof claimJob> | undefined;
    const runner = fakeRunner(async (_request, hooks) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      peer = claimJob(store, job.id, { owner: "supervisor-c", now: Date.now(), ttlMs: 120 });
      rival = claimJob(store, job.id, { owner: "supervisor-b", now: Date.now(), ttlMs: 120 });
      await new Promise((resolve) => setTimeout(resolve, 120));
      hooks.update({ lastLine: "late progress from the surviving owner" });
      return { output: "done after a quiet stretch\n", usage: { inputTokens: 3, outputTokens: 2 } };
    });
    const outcome = await runDurableJob({
      store,
      jobId: job.id,
      owner: "supervisor-a",
      runner,
      leaseTtlMs: 120,
      heartbeatMs: 25,
      now: () => Date.now(),
    });
    expect(peer?.ok).toBe(false);
    expect(rival?.ok).toBe(false);
    if (rival && !rival.ok) expect(rival.reason).toBe("lease-held");
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.manifest.state).toBe("completed");
    expect(outcome.manifest.lease).toBeUndefined();
    expect(outcome.manifest.lastLine).toBe("done after a quiet stretch");
  });

  it("hands a resumed run the prior checkpoint, session and events instead of a fresh request", async () => {
    const store = await storeWithDir();
    const job = createBackgroundJob(store, {
      definition: definition(),
      task: "resume with context",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const first = claimJob(store, job.id, { owner: "supervisor-a", now: 2000, ttlMs: 1000 });
    expect(first.ok).toBe(true);
    const progress = appendJobEvent(
      store,
      job.id,
      {
        type: "progress",
        lastLine: "at step 3",
        usage: { inputTokens: 4, outputTokens: 1 },
        sessionId: "ses_prior",
      },
      { now: 2500, owner: "supervisor-a" },
    );
    expect(progress.ok).toBe(true);
    const priorSeq = progress.ok ? progress.event.seq : -1;

    let seen: BackgroundRunRequest | undefined;
    const runner = fakeRunner(async (request) => {
      seen = request;
      return { output: "resumed and finished\n", usage: { inputTokens: 2, outputTokens: 1 }, sessionId: "ses_prior" };
    });
    const resumed = await runDurableJob({
      store,
      jobId: job.id,
      owner: "supervisor-b",
      runner,
      now: () => 4000,
      leaseTtlMs: 1000,
    });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.resumedFrom).toBe(priorSeq);
    expect(seen?.resume).toMatchObject({
      attempt: 2,
      fromSeq: priorSeq,
      previousLastLine: "at step 3",
      previousUsage: { inputTokens: 4, outputTokens: 1 },
      sessionId: "ses_prior",
    });
    expect(seen?.resume?.events.map((event) => event.type)).toEqual(["created", "state", "progress"]);
    expect(seen?.resume?.events.map((event) => event.seq)).toEqual([1, 2, priorSeq]);

    let freshRequest: BackgroundRunRequest | undefined;
    const freshJob = createBackgroundJob(store, {
      definition: definition(),
      task: "fresh run",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const freshRunner = fakeRunner(async (request) => {
      freshRequest = request;
      return { output: "fresh done\n", usage: { inputTokens: 0, outputTokens: 0 } };
    });
    const freshOutcome = await runDurableJob({
      store,
      jobId: freshJob.id,
      owner: "supervisor-a",
      runner: freshRunner,
      now: () => 2000,
    });
    expect(freshOutcome.ok).toBe(true);
    expect(freshRequest?.resume).toBeUndefined();
  });

  it("serializes manifest mutations through the job lock file", async () => {
    const store = await storeWithDir();
    const job = createBackgroundJob(store, {
      definition: definition(),
      task: "locked",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const lockPath = join(store.dir, `${job.id}.lock`);

    // A stale lock left by a crashed process is broken.
    await writeFile(lockPath, "stale\n");
    const past = new Date(Date.now() - 60_000);
    await utimes(lockPath, past, past);
    expect(attachWatcher(store, job.id, { watcherId: "wat_lock", now: 1100 }).ok).toBe(true);
    expect(existsSync(lockPath)).toBe(false);

    // A fresh lock blocks another process until the timeout.
    const blocked = new FileBackgroundJobStore({ dir: store.dir, lockTimeoutMs: 30 });
    await writeFile(lockPath, "held\n");
    expect(() => blocked.withJobLock(job.id, () => 1)).toThrow(/timed out/);
    await unlink(lockPath);

    // The lock is re-entrant within one store instance.
    expect(store.withJobLock(job.id, () => store.withJobLock(job.id, () => 42))).toBe(42);

    // Invalid ids report unknown instead of throwing from the lock/path guard.
    expect(attachWatcher(store, "../escape", { watcherId: "wat_x" })).toEqual({
      ok: false,
      reason: "unknown",
    });
    expect(detachWatcher(store, "../escape", "wat_x")).toEqual({ ok: false, reason: "unknown" });
    expect(getJobSnapshot(store, "../escape")).toBeUndefined();
  });

  it("reconciles an event log written ahead of the manifest after a crash", async () => {
    const store = await storeWithDir();
    const job = createBackgroundJob(store, {
      definition: definition(),
      task: "crash window",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const stored = store.loadManifest(job.id)!;
    store.appendEvent(job.id, {
      seq: stored.checkpointSeq + 1,
      at: 2000,
      type: "output",
      state: "completed",
      lastLine: "finished before the crash",
      usage: { inputTokens: 1, outputTokens: 2 },
    });
    const raw = JSON.parse(await readFile(store.manifestPath(job.id), "utf8")) as {
      state: string;
    };
    expect(raw.state).toBe("queued");

    const reconciled = store.loadManifest(job.id)!;
    expect(reconciled.state).toBe("completed");
    expect(reconciled.checkpointSeq).toBe(2);
    expect(reconciled.lastLine).toBe("finished before the crash");
    const claim = claimJob(store, job.id, { owner: "supervisor-b", now: 3000 });
    expect(claim.ok).toBe(false);
    if (!claim.ok) expect(claim.reason).toBe("terminal");
  });

  it("appends events in constant parse work instead of replaying the whole log", async () => {
    const store = await storeWithDir();
    const job = createBackgroundJob(store, {
      definition: definition(),
      task: "long running job",
      cwd: "/repo",
      ownerSessionId: "ses_1",
      knownTools: ["fs_read"],
      now: 1000,
    });
    const appends = 50;
    const baselineRead = store.readEvents.bind(store);
    let eventsRead = 0;
    store.readEvents = (id, afterSeq, afterOffset) => {
      const events = baselineRead(id, afterSeq, afterOffset);
      eventsRead += events.length;
      return events;
    };
    for (let i = 0; i < appends; i++) {
      const appended = appendJobEvent(
        store,
        job.id,
        { type: "progress", lastLine: `step ${i}`, usage: { inputTokens: i, outputTokens: i } },
        { now: 2000 + i },
      );
      expect(appended.ok).toBe(true);
    }
    // Before the tail cursor each append re-read and parsed every prior event
    // twice (quadratic: about 2 * sum(1..50) = 2,550 events here); after it,
    // the checkpointed log is read from its tail, so no prior events are
    // replayed per append.
    expect(eventsRead).toBeLessThan(appends * 4);
    const events = store.readEvents(job.id);
    expect(events.map((event) => event.seq)).toEqual(
      Array.from({ length: appends + 1 }, (_value, index) => index + 1),
    );
    expect(events[events.length - 1]?.seq).toBe(appends + 1);
  });
});
