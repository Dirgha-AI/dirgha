/**
 * Durable runner worker tests: claim ΓåÆ heartbeat ΓåÆ checkpoint ΓåÆ complete,
 * retry/terminal failure mapping, executor exceptions, lease conflicts,
 * abort/shutdown and the HTTP API client's 409/error mapping. No network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AutomationDto,
  AutomationRunDto,
  ExecutorInput,
  ExecutorResult,
  RelayArtifactSubmission,
  RelayLegContext,
  RunnerApi,
  RunnerAvatar,
  RunnerExecutor,
  RunWaitDto,
} from "../src/runner/types.ts";
import { DurableRunner, HttpRunnerApi, LeaseConflictError } from "../src/runner/worker.ts";
import { CommandExecutor } from "../src/runner/executors.ts";

type CompleteBody = Parameters<RunnerApi["complete"]>[2];

const LEASE_VALUE = "lease-abc-123";

function makeRun(overrides: Partial<AutomationRunDto> = {}): AutomationRunDto {
  return {
    id: "arun_1",
    automationId: "auto_1",
    workspaceId: "ws_1",
    status: "running",
    trigger: "manual",
    runId: null,
    error: null,
    createdAt: "2026-12-18T00:00:00.000Z",
    startedAt: "2026-12-18T00:00:01.000Z",
    finishedAt: null,
    attempt: 1,
    maxAttempts: 3,
    leaseOwner: "runner-test",
    leaseExpiresAt: "2026-12-18T00:01:01.000Z",
    heartbeatAt: null,
    nextAttemptAt: null,
    checkpointSeq: 0,
    checkpoint: null,
    updatedAt: null,
    ...overrides,
  };
}

class FakeApi implements RunnerApi {
  events: string[] = [];
  calls: { method: string; args: unknown[] }[] = [];
  run: AutomationRunDto | null = null;
  claimQueue: (AutomationRunDto | null)[] = [];
  leaseValue = LEASE_VALUE;
  automation: AutomationDto | null = { id: "auto_1", name: "Test automation", prompt: "do the work" };
  claimCalls = 0;
  heartbeats: { runId: string; leaseToken: string; extendMs: number }[] = [];
  checkpoints: { runId: string; leaseToken: string; seq: number; state: unknown }[] = [];
  completes: { runId: string; leaseToken: string; body: CompleteBody }[] = [];
  waits: {
    runId: string;
    leaseToken: string;
    body: {
      signal?: string;
      kind?: "signal" | "approval";
      approvalId?: string;
      expiresInMs?: number;
      payload?: unknown;
    };
  }[] = [];
  waitConflict = false;
  avatar: RunnerAvatar | null = null;
  avatarStatuses: { avatarId: string; status: "working" | "idle" }[] = [];
  memories: { avatarId: string; content: string; category: "fact" | "decision" }[] = [];
  registered: { name: string; capabilities: string[] }[] = [];
  runnerHeartbeats: { runnerId: string; status: "online" | "busy" | "offline" }[] = [];
  registerResultId: string | null = "rtr_test_1";
  registerError = false;
  getAvatarError = false;
  updateAvatarStatusError = false;
  writeMemoryError = false;
  heartbeatRunnerError = false;
  getAvatarCalls = 0;
  completeConflict = false;
  heartbeatConflict = false;
  conflictOnHeartbeatCall: number | null = null;
  conflictOnCheckpointSeq: number | null = null;
  transientHeartbeatFailures = 0;
  relayLeg: RelayLegContext | null = null;
  relayLegError = false;
  relayLegCalls = 0;
  relaySubmissions: { runId: string; leaseToken: string; content: string }[] = [];
  relaySubmissionResult: RelayArtifactSubmission = {
    artifact: { sha256: "sha_1", bytes: 2 },
    score: 95,
    ok: true,
    verdict: "promoted",
    accepted: true,
    bestScore: 95,
    relayStatus: "active",
    nextLegId: "rleg_2",
  };
  relaySubmitConflict = false;
  relaySubmitNull = false;
  relaySubmitError: Error | null = null;

  async claim(req: { owner: string; leaseMs: number }): Promise<{ run: AutomationRunDto | null; leaseToken?: string }> {
    this.calls.push({ method: "claim", args: [req] });
    this.events.push("claim");
    this.claimCalls += 1;
    const selected = this.claimQueue.length > 0 ? this.claimQueue.shift() ?? null : this.run;
    if (!selected) return { run: null };
    return { run: { ...selected }, leaseToken: this.leaseValue };
  }

  async getAutomation(automationId: string): Promise<AutomationDto | null> {
    this.calls.push({ method: "getAutomation", args: [automationId] });
    this.events.push("getAutomation");
    return this.automation;
  }

  async heartbeat(runId: string, leaseToken: string, extendMs: number): Promise<void> {
    this.calls.push({ method: "heartbeat", args: [runId, leaseToken, extendMs] });
    this.heartbeats.push({ runId, leaseToken, extendMs });
    this.events.push("heartbeat");
    if (this.transientHeartbeatFailures > 0) {
      this.transientHeartbeatFailures -= 1;
      throw new Error("temporary heartbeat failure");
    }
    if (this.heartbeatConflict) throw new LeaseConflictError("lease_conflict");
    if (this.conflictOnHeartbeatCall !== null && this.heartbeats.length === this.conflictOnHeartbeatCall) {
      throw new LeaseConflictError("lease_conflict");
    }
  }

  async checkpoint(runId: string, leaseToken: string, seq: number, state: unknown): Promise<void> {
    this.calls.push({ method: "checkpoint", args: [runId, leaseToken, seq, state] });
    this.checkpoints.push({ runId, leaseToken, seq, state });
    this.events.push(`checkpoint:${seq}`);
    if (this.conflictOnCheckpointSeq !== null && seq === this.conflictOnCheckpointSeq) {
      throw new LeaseConflictError("checkpoint_conflict");
    }
  }

  async complete(runId: string, leaseToken: string, body: CompleteBody): Promise<void> {
    this.calls.push({ method: "complete", args: [runId, leaseToken, body] });
    this.completes.push({ runId, leaseToken, body });
    this.events.push(`complete:${body.status}`);
    if (this.completeConflict) throw new LeaseConflictError("lease_conflict");
  }

  async waitForSignal(
    runId: string,
    leaseToken: string,
    body: {
      signal?: string;
      kind?: "signal" | "approval";
      approvalId?: string;
      expiresInMs?: number;
      payload?: unknown;
    },
  ): Promise<{ run: AutomationRunDto; wait: RunWaitDto }> {
    this.calls.push({ method: "waitForSignal", args: [runId, leaseToken, body] });
    this.waits.push({ runId, leaseToken, body });
    this.events.push("wait");
    if (this.waitConflict) throw new LeaseConflictError("lease_conflict");
    const wait: RunWaitDto = {
      id: "await_1",
      runId,
      workspaceId: "ws_1",
      signal: body.signal ?? (body.approvalId ? `approval:${body.approvalId}` : "approval"),
      kind: body.kind ?? (body.approvalId ? "approval" : "signal"),
      approvalId: body.approvalId ?? null,
      status: "waiting",
      resolution: null,
      payload: body.payload ?? {},
      result: null,
      expiresAt: "2026-12-18T01:01:01.000Z",
      createdAt: "2026-12-18T00:00:02.000Z",
      resolvedAt: null,
    };
    return { run: { ...(this.run as AutomationRunDto), status: "waiting" }, wait };
  }

  async getAvatar(avatarId: string): Promise<RunnerAvatar | null> {
    this.calls.push({ method: "getAvatar", args: [avatarId] });
    this.events.push("getAvatar");
    this.getAvatarCalls += 1;
    if (this.getAvatarError) throw new Error("getAvatar failed");
    if (!this.avatar || this.avatar.id !== avatarId) return null;
    return { ...this.avatar };
  }

  async updateAvatarStatus(avatarId: string, status: "working" | "idle"): Promise<void> {
    this.calls.push({ method: "updateAvatarStatus", args: [avatarId, status] });
    this.events.push(`avatarStatus:${status}`);
    if (this.updateAvatarStatusError) throw new Error("updateAvatarStatus failed");
    this.avatarStatuses.push({ avatarId, status });
  }

  async writeMemory(avatarId: string, content: string, category: "fact" | "decision" = "fact"): Promise<void> {
    this.calls.push({ method: "writeMemory", args: [avatarId, content, category] });
    this.events.push("writeMemory");
    if (this.writeMemoryError) throw new Error("writeMemory failed");
    this.memories.push({ avatarId, content, category });
  }

  async registerRunner(name: string, capabilities: string[]): Promise<string | null> {
    this.calls.push({ method: "registerRunner", args: [name, capabilities] });
    this.registered.push({ name, capabilities });
    this.events.push("registerRunner");
    if (this.registerError) throw new Error("registerRunner failed");
    return this.registerResultId;
  }

  async heartbeatRunner(runnerId: string, status: "online" | "busy" | "offline"): Promise<void> {
    this.calls.push({ method: "heartbeatRunner", args: [runnerId, status] });
    this.runnerHeartbeats.push({ runnerId, status });
    this.events.push(`runnerHeartbeat:${status}`);
    if (this.heartbeatRunnerError) throw new Error("heartbeatRunner failed");
  }

  async getRelayLeg(runId: string): Promise<RelayLegContext | null> {
    this.calls.push({ method: "getRelayLeg", args: [runId] });
    this.events.push("getRelayLeg");
    this.relayLegCalls += 1;
    if (this.relayLegError) throw new Error("getRelayLeg failed");
    return this.relayLeg ? { ...this.relayLeg, baseArtifact: this.relayLeg.baseArtifact ? { ...this.relayLeg.baseArtifact } : null } : null;
  }

  async submitRelayArtifact(
    runId: string,
    leaseToken: string,
    body: { content: string },
  ): Promise<RelayArtifactSubmission | null> {
    this.calls.push({ method: "submitRelayArtifact", args: [runId, leaseToken, body] });
    this.events.push("submitRelayArtifact");
    this.relaySubmissions.push({ runId, leaseToken, content: body.content });
    if (this.relaySubmitConflict) throw new LeaseConflictError("lease_conflict");
    if (this.relaySubmitError) throw this.relaySubmitError;
    if (this.relaySubmitNull) return null;
    return { ...this.relaySubmissionResult };
  }
}

class FakeExecutor implements RunnerExecutor {
  inputs: ExecutorInput[] = [];
  private readonly behavior: (input: ExecutorInput) => Promise<ExecutorResult>;

  constructor(behavior: (input: ExecutorInput) => Promise<ExecutorResult>) {
    this.behavior = behavior;
  }

  execute(input: ExecutorInput): Promise<ExecutorResult> {
    this.inputs.push(input);
    return this.behavior(input);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeRunner(api: FakeApi, executor: RunnerExecutor, overrides: Record<string, unknown> = {}): DurableRunner {
  return new DurableRunner(
    api,
    executor,
    {
      baseUrl: "http://control-plane.invalid",
      workspaceId: "ws_1",
      owner: "runner-test",
      leaseMs: 60_000,
      heartbeatIntervalMs: 10_000,
      pollIntervalMs: 10,
      ...overrides,
    },
    () => "2026-12-18T00:00:02.000Z",
  );
}

function makeAvatar(overrides: Partial<RunnerAvatar> = {}): RunnerAvatar {
  return {
    id: "avt_1",
    name: "Ada",
    role: "Release Captain",
    instructions: "Verify every gate before reporting.",
    model: "avatar-model",
    status: "idle",
    ...overrides,
  };
}

describe("DurableRunner.runOnce", () => {
  it("claims, heartbeats, checkpoints incrementally, completes succeeded", async () => {
    const api = new FakeApi();
    api.run = makeRun({ checkpointSeq: 2, checkpoint: { step: "old-2" }, attempt: 1, maxAttempts: 3 });
    const executor = new FakeExecutor(async (input) => {
      await input.onCheckpoint({ phase: "progress", step: 1 });
      await input.onCheckpoint({ phase: "progress", step: 2 });
      await sleep(40);
      return { status: "succeeded", output: "result-ok" };
    });
    const runner = makeRunner(api, executor, { heartbeatIntervalMs: 5 });

    const outcome = await runner.runOnce();

    assert.deepEqual(outcome, { outcome: "succeeded", runId: "arun_1", attempt: 1, output: "result-ok" });

    assert.equal(executor.inputs.length, 1);
    assert.equal(executor.inputs[0].run.id, "arun_1");
    assert.equal(executor.inputs[0].automation?.id, "auto_1");
    assert.deepEqual(executor.inputs[0].checkpoint, { step: "old-2" });
    assert.ok(executor.inputs[0].signal instanceof AbortSignal);
    assert.equal(executor.inputs[0].signal?.aborted, false);

    assert.ok(api.heartbeats.length >= 1, "expected at least one heartbeat");
    assert.ok(
      api.heartbeats.every((hb) => hb.leaseToken === LEASE_VALUE && hb.extendMs === 60_000 && hb.runId === "arun_1"),
    );

    assert.deepEqual(
      api.checkpoints.map((cp) => cp.seq),
      [3, 4, 5],
    );
    assert.ok(api.checkpoints.every((cp) => cp.seq > 2 && cp.leaseToken === LEASE_VALUE));
    assert.deepEqual(api.checkpoints[0].state, {
      phase: "started",
      attempt: 1,
      at: "2026-12-18T00:00:02.000Z",
    });
    assert.deepEqual(api.checkpoints[1].state, { phase: "progress", step: 1 });
    assert.deepEqual(api.checkpoints[2].state, { phase: "progress", step: 2 });

    assert.equal(api.completes.length, 1);
    assert.equal(api.completes[0].leaseToken, LEASE_VALUE);
    assert.deepEqual(api.completes[0].body, { status: "succeeded" });

    const first = (name: string) => api.events.findIndex((event) => event === name || event.startsWith(`${name}:`));
    assert.ok(first("claim") < first("heartbeat"), "claim before heartbeat");
    assert.ok(first("heartbeat") < first("checkpoint"), "heartbeat before checkpoint");
    assert.ok(first("checkpoint") < first("complete"), "checkpoint before complete");
  });

  it("completes failed retryable as retried below maxAttempts and as failed at maxAttempts", async () => {
    const api = new FakeApi();
    api.run = makeRun({ attempt: 1, maxAttempts: 3 });
    const executor = new FakeExecutor(async () => ({
      status: "failed",
      error: "boom",
      errorClass: "transient",
      retryable: true,
      retryAfterMs: 15_000,
    }));
    const runner = makeRunner(api, executor);

    const retried = await runner.runOnce();
    assert.deepEqual(retried, { outcome: "retried", runId: "arun_1", attempt: 1, error: "boom", errorClass: "transient" });
    assert.equal(api.completes.length, 1);
    assert.equal(api.completes[0].leaseToken, LEASE_VALUE);
    assert.deepEqual(api.completes[0].body, {
      status: "failed",
      error: "boom",
      errorClass: "transient",
      retryable: true,
      retryAfterMs: 15_000,
    });

    const api2 = new FakeApi();
    api2.run = makeRun({ attempt: 3, maxAttempts: 3 });
    const runner2 = makeRunner(api2, executor);
    const terminal = await runner2.runOnce();
    assert.deepEqual(terminal, { outcome: "failed", runId: "arun_1", attempt: 3, error: "boom", errorClass: "transient" });
    assert.equal(api2.completes[0].body.retryable, true);

    const api3 = new FakeApi();
    api3.run = makeRun({ attempt: 1, maxAttempts: 3 });
    const nonRetryable = new FakeExecutor(async () => ({
      status: "failed",
      error: "x".repeat(600),
      errorClass: "c".repeat(100),
      retryable: false,
    }));
    const outcome3 = await makeRunner(api3, nonRetryable).runOnce();
    assert.equal(outcome3.outcome, "failed");
    assert.equal(api3.completes[0].body.error?.length, 500);
    assert.equal(api3.completes[0].body.errorClass?.length, 80);
    assert.equal(api3.completes[0].body.retryable, false);
    assert.equal(api3.completes[0].body.retryAfterMs, undefined);
  });

  it("treats an executor exception as retryable executor_exception", async () => {
    const api = new FakeApi();
    api.run = makeRun({ attempt: 1, maxAttempts: 3 });
    const executor = new FakeExecutor(async () => {
      throw new Error("kaboom");
    });
    const runner = makeRunner(api, executor);

    const retried = await runner.runOnce();
    assert.deepEqual(retried, {
      outcome: "retried",
      runId: "arun_1",
      attempt: 1,
      error: "kaboom",
      errorClass: "executor_exception",
    });
    assert.deepEqual(api.completes[0].body, {
      status: "failed",
      error: "kaboom",
      errorClass: "executor_exception",
      retryable: true,
    });

    const api2 = new FakeApi();
    api2.run = makeRun({ attempt: 3, maxAttempts: 3 });
    const terminal = await makeRunner(api2, executor).runOnce();
    assert.deepEqual(terminal, {
      outcome: "failed",
      runId: "arun_1",
      attempt: 3,
      error: "kaboom",
      errorClass: "executor_exception",
    });
  });

  it("returns lease_conflict when complete or checkpoint gets 409", async () => {
    const api = new FakeApi();
    api.run = makeRun();
    api.completeConflict = true;
    const executor = new FakeExecutor(async () => ({ status: "succeeded", output: "ok" }));
    const outcome = await makeRunner(api, executor).runOnce();
    assert.deepEqual(outcome, { outcome: "lease_conflict", runId: "arun_1" });
    assert.equal(api.completes.length, 1);

    const api2 = new FakeApi();
    api2.run = makeRun();
    api2.conflictOnCheckpointSeq = 1;
    const neverCalled = new FakeExecutor(async () => ({ status: "succeeded" }));
    const outcome2 = await makeRunner(api2, neverCalled).runOnce();
    assert.deepEqual(outcome2, { outcome: "lease_conflict", runId: "arun_1" });
    assert.equal(neverCalled.inputs.length, 0);
    assert.equal(api2.completes.length, 0);

    const api3 = new FakeApi();
    api3.run = makeRun();
    api3.conflictOnCheckpointSeq = 2;
    const midCheckpoint = new FakeExecutor(async (input) => {
      await input.onCheckpoint({ phase: "progress" });
      return { status: "succeeded" };
    });
    const outcome3 = await makeRunner(api3, midCheckpoint).runOnce();
    assert.deepEqual(outcome3, { outcome: "lease_conflict", runId: "arun_1" });
    assert.equal(api3.completes.length, 0);
  });

  it("aborts execution and skips completion when a heartbeat loses the lease", async () => {
    const api = new FakeApi();
    api.run = makeRun();
    api.conflictOnHeartbeatCall = 2; // initial heartbeat succeeds; timer heartbeat conflicts
    const executor = new FakeExecutor(async (input) => {
      await sleep(40);
      return { status: "succeeded", output: input.signal?.aborted ? "aborted" : "not-aborted" };
    });
    const runner = makeRunner(api, executor, { heartbeatIntervalMs: 5, pollIntervalMs: 5 });

    const outcome = await runner.runOnce();

    assert.deepEqual(outcome, { outcome: "lease_conflict", runId: "arun_1" });
    assert.equal(api.completes.length, 0);
    assert.ok(api.heartbeats.length >= 2);
    assert.equal(executor.inputs[0].signal?.aborted, true);
  });

  it("returns lease_conflict for an immediate heartbeat conflict and swallows transient heartbeat errors", async () => {
    const api = new FakeApi();
    api.run = makeRun();
    api.heartbeatConflict = true;
    const executor = new FakeExecutor(async () => ({ status: "succeeded" }));
    const outcome = await makeRunner(api, executor).runOnce();
    assert.deepEqual(outcome, { outcome: "lease_conflict", runId: "arun_1" });
    assert.equal(executor.inputs.length, 0);
    assert.equal(api.checkpoints.length, 0);
    assert.equal(api.completes.length, 0);

    const api2 = new FakeApi();
    api2.run = makeRun();
    api2.transientHeartbeatFailures = 1;
    const outcome2 = await makeRunner(api2, executor).runOnce();
    assert.deepEqual(outcome2, { outcome: "succeeded", runId: "arun_1", attempt: 1 });
    assert.equal(api2.completes[0].body.status, "succeeded");
  });

  it("returns idle when claim yields no run", async () => {
    const api = new FakeApi();
    const executor = new FakeExecutor(async () => ({ status: "succeeded" }));
    const outcome = await makeRunner(api, executor).runOnce();
    assert.deepEqual(outcome, { outcome: "idle" });
    assert.equal(api.claimCalls, 1);
    assert.equal(api.calls.some((call) => call.method === "getAutomation"), false);
    assert.equal(api.checkpoints.length, 0);
    assert.equal(api.completes.length, 0);
    assert.equal(executor.inputs.length, 0);
  });

  it("aborts without completing on external shutdown and skips claiming when already aborted", async () => {
    const controller = new AbortController();
    const api = new FakeApi();
    api.run = makeRun();
    const executor = new FakeExecutor(async (input) => {
      await sleep(100);
      return { status: "succeeded", output: input.signal?.aborted ? "aborted" : "not-aborted" };
    });
    const runner = makeRunner(api, executor, { signal: controller.signal, heartbeatIntervalMs: 5 });

    setTimeout(() => controller.abort(), 15);
    const outcome = await runner.runOnce();

    assert.deepEqual(outcome, { outcome: "aborted", runId: "arun_1", attempt: 1 });
    assert.equal(api.completes.length, 0);
    assert.equal(executor.inputs[0].signal?.aborted, true);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const api2 = new FakeApi();
    api2.run = makeRun();
    const outcome2 = await makeRunner(api2, executor, { signal: alreadyAborted.signal }).runOnce();
    assert.deepEqual(outcome2, { outcome: "idle" });
    assert.equal(api2.claimCalls, 0);
  });

  it("aborts a runaway executor at its deadline and completes max_runtime_exceeded", async () => {
    const api = new FakeApi();
    api.run = makeRun({
      attempt: 1,
      maxAttempts: 3,
      heartbeatAt: "2026-12-18T00:00:01.000Z",
      deadlineAt: "2026-12-18T00:00:01.040Z",
    });
    let aborted = false;
    const executor = new FakeExecutor(
      (input) =>
        new Promise<ExecutorResult>((resolve) => {
          // A ref'd keepalive mimics a real in-flight workload so the test
          // event loop stays alive until the unref'd deadline timer fires.
          const keepAlive = setTimeout(() => {}, 60_000);
          input.signal?.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            aborted = true;
            resolve({ status: "failed", error: "aborted", errorClass: "aborted", retryable: false });
          });
        }),
    );
    const runner = makeRunner(api, executor);

    const outcome = await runner.runOnce();

    assert.equal(aborted, true);
    assert.deepEqual(outcome, {
      outcome: "retried",
      runId: "arun_1",
      attempt: 1,
      error: "max_runtime_exceeded",
      errorClass: "max_runtime_exceeded",
    });
    assert.equal(api.completes.length, 1);
    assert.deepEqual(api.completes[0].body, {
      status: "failed",
      error: "max_runtime_exceeded",
      errorClass: "max_runtime_exceeded",
      retryable: true,
    });
    const lastCheckpoint = api.checkpoints[api.checkpoints.length - 1];
    assert.equal((lastCheckpoint?.state as { phase?: string }).phase, "deadline_exceeded");

    const api2 = new FakeApi();
    api2.run = makeRun({ attempt: 3, maxAttempts: 3, maxRuntimeMs: 30 });
    const terminal = await makeRunner(api2, executor).runOnce();
    assert.deepEqual(terminal, {
      outcome: "failed",
      runId: "arun_1",
      attempt: 3,
      error: "max_runtime_exceeded",
      errorClass: "max_runtime_exceeded",
    });
    assert.equal(api2.completes[0].body.retryable, true);
  });

  it("kills a real runaway child process when the max-runtime deadline expires", async () => {
    const api = new FakeApi();
    api.run = makeRun({ attempt: 1, maxAttempts: 3, maxRuntimeMs: 150 });
    const executor = new CommandExecutor({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 60000)"],
      timeoutMs: 60_000,
    });
    const runner = makeRunner(api, executor);
    const started = Date.now();

    const outcome = await runner.runOnce();

    assert.equal(outcome.outcome, "retried");
    assert.equal(outcome.errorClass, "max_runtime_exceeded");
    assert.ok(Date.now() - started < 3000, "deadline should kill the child promptly");
    assert.deepEqual(api.completes[0].body, {
      status: "failed",
      error: "max_runtime_exceeded",
      errorClass: "max_runtime_exceeded",
      retryable: true,
    });
  });
});

describe("DurableRunner avatar, runner registry, memory and durable waits", () => {
  it("loads the bound avatar, marks working then idle, passes it to the executor and writes memory on success", async () => {
    const api = new FakeApi();
    api.run = makeRun();
    api.automation = { id: "auto_1", name: "Release sweep", prompt: "check gates", avatarId: "avt_1" };
    api.avatar = makeAvatar();
    const executor = new FakeExecutor(async (input) => {
      assert.equal(input.avatar?.id, "avt_1");
      assert.equal(input.avatar?.instructions, "Verify every gate before reporting.");
      return { status: "succeeded", output: "  all gates green  " };
    });
    const runner = makeRunner(api, executor, { autoRegister: false });

    const outcome = await runner.runOnce();
    assert.deepEqual(outcome, { outcome: "succeeded", runId: "arun_1", attempt: 1, output: "  all gates green  " });

    assert.deepEqual(
      api.avatarStatuses.map((entry) => `${entry.avatarId}:${entry.status}`),
      ["avt_1:working", "avt_1:idle"],
    );
    assert.equal(api.memories.length, 1);
    assert.deepEqual(api.memories[0], {
      avatarId: "avt_1",
      content: 'Automation "Release sweep": all gates green',
      category: "fact",
    });

    const workingIdx = api.events.indexOf("avatarStatus:working");
    const completeIdx = api.events.indexOf("complete:succeeded");
    const writeIdx = api.events.indexOf("writeMemory");
    const idleIdx = api.events.indexOf("avatarStatus:idle");
    assert.ok(workingIdx >= 0 && workingIdx < completeIdx, "working before completion");
    assert.ok(completeIdx < writeIdx && writeIdx < idleIdx, "memory after completion, idle last");
  });

  it("auto-registers once per instance and heartbeats busy then online across runs", async () => {
    const api = new FakeApi();
    api.claimQueue = [makeRun(), makeRun({ id: "arun_2" })];
    const executor = new FakeExecutor(async () => ({ status: "succeeded" }));
    const runner = makeRunner(api, executor);

    assert.equal((await runner.runOnce()).outcome, "succeeded");
    assert.equal((await runner.runOnce()).outcome, "succeeded");

    assert.deepEqual(api.registered, [{ name: "runner-test", capabilities: ["automations"] }]);
    assert.deepEqual(api.runnerHeartbeats, [
      { runnerId: "rtr_test_1", status: "busy" },
      { runnerId: "rtr_test_1", status: "online" },
      { runnerId: "rtr_test_1", status: "busy" },
      { runnerId: "rtr_test_1", status: "online" },
    ]);
    const busyIdx = api.events.indexOf("runnerHeartbeat:busy");
    const completeIdx = api.events.indexOf("complete:succeeded");
    const onlineIdx = api.events.indexOf("runnerHeartbeat:online");
    assert.ok(busyIdx >= 0 && busyIdx < completeIdx);
    assert.ok(completeIdx < onlineIdx);
  });

  it("skips registration when autoRegister is false and tolerates register failures or null ids", async () => {
    const executor = new FakeExecutor(async () => ({ status: "succeeded" }));

    const disabled = new FakeApi();
    disabled.run = makeRun();
    assert.equal((await makeRunner(disabled, executor, { autoRegister: false }).runOnce()).outcome, "succeeded");
    assert.equal(disabled.registered.length, 0);
    assert.equal(disabled.runnerHeartbeats.length, 0);

    const failing = new FakeApi();
    failing.run = makeRun();
    failing.registerError = true;
    assert.equal((await makeRunner(failing, executor).runOnce()).outcome, "succeeded");
    assert.equal(failing.registered.length, 1);
    assert.equal(failing.runnerHeartbeats.length, 0);

    const nullId = new FakeApi();
    nullId.run = makeRun();
    nullId.registerResultId = null;
    assert.equal((await makeRunner(nullId, executor).runOnce()).outcome, "succeeded");
    assert.equal(nullId.registered.length, 1);
    assert.equal(nullId.runnerHeartbeats.length, 0);
  });

  it("writes memory only for non-empty successful output on a bound avatar and caps at 480 chars", async () => {
    const emptyOutput = new FakeApi();
    emptyOutput.run = makeRun();
    emptyOutput.automation = { id: "auto_1", name: "A", prompt: "p", avatarId: "avt_1" };
    emptyOutput.avatar = makeAvatar();
    const blank = new FakeExecutor(async () => ({ status: "succeeded", output: "   \n " }));
    assert.equal((await makeRunner(emptyOutput, blank, { autoRegister: false }).runOnce()).outcome, "succeeded");
    assert.equal(emptyOutput.memories.length, 0);
    assert.deepEqual(emptyOutput.avatarStatuses.map((entry) => entry.status), ["working", "idle"]);

    const unbound = new FakeApi();
    unbound.run = makeRun();
    const output = new FakeExecutor(async () => ({ status: "succeeded", output: "hello" }));
    assert.equal((await makeRunner(unbound, output, { autoRegister: false }).runOnce()).outcome, "succeeded");
    assert.equal(unbound.memories.length, 0);
    assert.equal(unbound.getAvatarCalls, 0);

    const longOutput = new FakeApi();
    longOutput.run = makeRun();
    longOutput.automation = { id: "auto_1", name: "Long routine", prompt: "p", avatarId: "avt_1" };
    longOutput.avatar = makeAvatar();
    const huge = new FakeExecutor(async () => ({ status: "succeeded", output: "x".repeat(600) }));
    assert.equal((await makeRunner(longOutput, huge, { autoRegister: false }).runOnce()).outcome, "succeeded");
    assert.equal(longOutput.memories[0].content, `Automation "Long routine": ${"x".repeat(480)}`);
    assert.equal(longOutput.memories[0].category, "fact");
  });

  it("parks approval_required as a durable wait without burning an attempt", async () => {
    const api = new FakeApi();
    api.run = makeRun({ attempt: 1, maxAttempts: 3 });
    const executor = new FakeExecutor(async () => ({
      status: "failed",
      error: "approval needed",
      errorClass: "approval_required",
      retryAfterMs: 45_000,
    }));

    const waited = await makeRunner(api, executor, { autoRegister: false }).runOnce();
    assert.deepEqual(waited, {
      outcome: "waiting",
      runId: "arun_1",
      attempt: 1,
      waitId: "await_1",
      signal: "approval",
      expiresAt: "2026-12-18T01:01:01.000Z",
    });
    assert.deepEqual(api.checkpoints.map((cp) => cp.seq), [1, 2]);
    assert.deepEqual(api.checkpoints[1].state, {
      phase: "waiting",
      errorClass: "approval_required",
      signal: "approval",
    });
    assert.equal(api.completes.length, 0, "waiting must not complete as a failure");
    assert.equal(api.waits.length, 1);
    assert.deepEqual(api.waits[0].body, {
      signal: "approval",
      kind: "signal",
      expiresInMs: 45_000,
      payload: { error: "approval needed" },
    });

    const atMax = new FakeApi();
    atMax.run = makeRun({ attempt: 3, maxAttempts: 3 });
    const terminal = await makeRunner(atMax, executor, { autoRegister: false }).runOnce();
    assert.equal(terminal.outcome, "waiting", "a wait never fails the run even at max_attempts");
    assert.equal(atMax.completes.length, 0);
    assert.equal(atMax.waits.length, 1);

    const minimal = new FakeApi();
    minimal.run = makeRun({ attempt: 2, maxAttempts: 3 });
    const bareExecutor = new FakeExecutor(async () => ({
      status: "failed",
      errorClass: "approval_required",
      approvalId: "apr_1",
    }));
    const minimalOutcome = await makeRunner(minimal, bareExecutor, { autoRegister: false }).runOnce();
    assert.equal(minimalOutcome.outcome, "waiting");
    assert.equal(minimalOutcome.outcome === "waiting" ? minimalOutcome.signal : "", "approval:apr_1");
    assert.equal(minimal.waits[0].body.kind, "approval");
    assert.equal(minimal.waits[0].body.approvalId, "apr_1");
    assert.equal(minimal.waits[0].body.expiresInMs, 3_600_000);

    const conflicted = new FakeApi();
    conflicted.run = makeRun({ attempt: 1, maxAttempts: 3 });
    conflicted.conflictOnCheckpointSeq = 2;
    const conflictOutcome = await makeRunner(conflicted, executor, { autoRegister: false }).runOnce();
    assert.equal(conflictOutcome.outcome, "waiting");
    assert.equal(conflicted.completes.length, 0);

    const waitConflict = new FakeApi();
    waitConflict.run = makeRun({ attempt: 1, maxAttempts: 3 });
    waitConflict.waitConflict = true;
    const leaseOutcome = await makeRunner(waitConflict, executor, { autoRegister: false }).runOnce();
    assert.deepEqual(leaseOutcome, { outcome: "lease_conflict", runId: "arun_1" });
  });

  it("swallows avatar, memory and runner-heartbeat failures without failing the run", async () => {
    const avatarFail = new FakeApi();
    avatarFail.run = makeRun();
    avatarFail.automation = { id: "auto_1", name: "A", prompt: "p", avatarId: "avt_1" };
    avatarFail.avatar = makeAvatar();
    avatarFail.getAvatarError = true;
    const executor = new FakeExecutor(async (input) => {
      assert.equal(input.avatar, null);
      return { status: "succeeded", output: "still works" };
    });
    assert.equal((await makeRunner(avatarFail, executor, { autoRegister: false }).runOnce()).outcome, "succeeded");
    assert.equal(avatarFail.avatarStatuses.length, 0);
    assert.equal(avatarFail.memories.length, 0);

    const statusFail = new FakeApi();
    statusFail.run = makeRun();
    statusFail.automation = { id: "auto_1", name: "A", prompt: "p", avatarId: "avt_1" };
    statusFail.avatar = makeAvatar();
    statusFail.updateAvatarStatusError = true;
    const seesAvatar = new FakeExecutor(async (input) => {
      assert.equal(input.avatar?.id, "avt_1");
      return { status: "succeeded", output: "done" };
    });
    assert.equal((await makeRunner(statusFail, seesAvatar, { autoRegister: false }).runOnce()).outcome, "succeeded");
    assert.equal(statusFail.avatarStatuses.length, 0);
    assert.equal(statusFail.memories.length, 1);

    const memoryFail = new FakeApi();
    memoryFail.run = makeRun();
    memoryFail.automation = { id: "auto_1", name: "A", prompt: "p", avatarId: "avt_1" };
    memoryFail.avatar = makeAvatar();
    memoryFail.writeMemoryError = true;
    const succeeds = new FakeExecutor(async () => ({ status: "succeeded", output: "done" }));
    assert.equal((await makeRunner(memoryFail, succeeds, { autoRegister: false }).runOnce()).outcome, "succeeded");
    assert.deepEqual(memoryFail.avatarStatuses.map((entry) => entry.status), ["working", "idle"]);

    const runnerHeartbeatFail = new FakeApi();
    runnerHeartbeatFail.run = makeRun();
    runnerHeartbeatFail.heartbeatRunnerError = true;
    assert.equal((await makeRunner(runnerHeartbeatFail, succeeds).runOnce()).outcome, "succeeded");
    assert.equal(runnerHeartbeatFail.runnerHeartbeats.length, 2);
  });

  it("resets avatar status to idle on terminal failure and lease conflict without writing memory", async () => {
    const failing = new FakeApi();
    failing.run = makeRun({ attempt: 3, maxAttempts: 3 });
    failing.automation = { id: "auto_1", name: "A", prompt: "p", avatarId: "avt_1" };
    failing.avatar = makeAvatar();
    const failExecutor = new FakeExecutor(async () => ({
      status: "failed",
      error: "boom",
      errorClass: "terminal",
      retryable: false,
    }));
    assert.equal((await makeRunner(failing, failExecutor, { autoRegister: false }).runOnce()).outcome, "failed");
    assert.deepEqual(failing.avatarStatuses.map((entry) => entry.status), ["working", "idle"]);
    assert.equal(failing.memories.length, 0);

    const conflicted = new FakeApi();
    conflicted.run = makeRun();
    conflicted.automation = { id: "auto_1", name: "A", prompt: "p", avatarId: "avt_1" };
    conflicted.avatar = makeAvatar();
    conflicted.completeConflict = true;
    const okExecutor = new FakeExecutor(async () => ({ status: "succeeded", output: "leak" }));
    const outcome = await makeRunner(conflicted, okExecutor, { autoRegister: false }).runOnce();
    assert.deepEqual(outcome, { outcome: "lease_conflict", runId: "arun_1" });
    assert.deepEqual(conflicted.avatarStatuses.map((entry) => entry.status), ["working", "idle"]);
    assert.equal(conflicted.memories.length, 0);
  });
});

describe("DurableRunner relay legs", () => {
  function makeRelayLeg(overrides: Partial<RelayLegContext> = {}): RelayLegContext {
    return {
      runId: "arun_1",
      relayId: "rly_1",
      legId: "rleg_1",
      legNumber: 1,
      slotIndex: 0,
      goalPrompt: "minimize the numeric artifact",
      direction: "minimize",
      targetScore: 50,
      baseScore: 100,
      baseArtifact: { filename: "artifact.txt", content: "100", sha256: "sha_100" },
      avatarId: "avt_1",
      artifactPath: "artifact.txt",
      instructions: "Improve the artifact in the clean workspace.",
      model: "avatar-model",
      ...overrides,
    };
  }

  it("seeds a clean leg workspace, submits the artifact before complete, skips memory and removes the workspace", async () => {
    const root = mkdtempSync(join(tmpdir(), "dirgha-relay-worker-"));
    try {
      const api = new FakeApi();
      api.run = makeRun({ relayLegId: "rleg_1" });
      api.automation = { id: "auto_1", name: "relay:rly_1", prompt: "goal", avatarId: "avt_1" };
      api.avatar = makeAvatar();
      api.relayLeg = makeRelayLeg();
      let seenWorkspace: string | null = null;
      const executor = new FakeExecutor(async (input) => {
        assert.equal(input.relay?.legId, "rleg_1");
        assert.ok(input.workspaceDir);
        seenWorkspace = input.workspaceDir;
        assert.deepEqual(readdirSync(input.workspaceDir), ["artifact.txt"], "only the base artifact is seeded");
        assert.equal(readFileSync(join(input.workspaceDir, "artifact.txt"), "utf8"), "100");
        assert.equal(input.avatar?.id, "avt_1");
        assert.equal(input.avatar?.instructions, "Verify every gate before reporting.");
        assert.equal(input.relay?.instructions, "Improve the artifact in the clean workspace.");
        return {
          status: "succeeded",
          output: "stdout-ignored-when-artifact-present",
          artifact: { content: "90", filename: "artifact.txt" },
        };
      });
      const runner = makeRunner(api, executor, { autoRegister: false, relayWorkspaceRoot: root });

      const outcome = await runner.runOnce();

      assert.equal(outcome.outcome, "succeeded");
      assert.ok(seenWorkspace, "executor received a workspace dir");
      assert.equal(existsSync(seenWorkspace as string), false, "leg workspace removed after the run");
      assert.equal(api.relaySubmissions.length, 1);
      assert.deepEqual(api.relaySubmissions[0], { runId: "arun_1", leaseToken: LEASE_VALUE, content: "90" });
      const submitIdx = api.events.indexOf("submitRelayArtifact");
      const completeIdx = api.events.indexOf("complete:succeeded");
      assert.ok(submitIdx >= 0 && completeIdx > submitIdx, "artifact submitted before completing the run");
      const relayCheckpoint = api.checkpoints.find(
        (cp) => typeof cp.state === "object" && cp.state !== null && (cp.state as Record<string, unknown>).phase === "relay_leg",
      );
      assert.ok(relayCheckpoint, "relay_leg checkpoint recorded");
      assert.equal(relayCheckpoint?.leaseToken, LEASE_VALUE);
      assert.deepEqual(relayCheckpoint?.state, {
        phase: "relay_leg",
        relayId: "rly_1",
        legId: "rleg_1",
        legNumber: 1,
        slotIndex: 0,
        tier: null,
        mode: "single",
        targetScore: 50,
        baseArtifactSha256: "sha_100",
      });
      assert.equal(api.memories.length, 0, "relay legs never write generic memory write-back");
      assert.deepEqual(api.avatarStatuses.map((entry) => `${entry.avatarId}:${entry.status}`), [
        "avt_1:working",
        "avt_1:idle",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to executor output as the artifact, cleans up after failure and maps relay submission errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "dirgha-relay-worker-"));
    try {
      // Output fallback when the executor has no explicit artifact.
      const api = new FakeApi();
      api.run = makeRun({ relayLegId: "rleg_1" });
      api.automation = { id: "auto_1", name: "relay:rly_1", prompt: "goal", avatarId: "avt_1" };
      api.avatar = makeAvatar();
      api.relayLeg = makeRelayLeg();
      const outputOnly = new FakeExecutor(async () => ({ status: "succeeded", output: "95" }));
      assert.equal((await makeRunner(api, outputOnly, { autoRegister: false, relayWorkspaceRoot: root }).runOnce()).outcome, "succeeded");
      assert.equal(api.relaySubmissions[0]?.content, "95");
      assert.equal(api.memories.length, 0);

      // Failure path: no submission and the workspace is still removed.
      const failing = new FakeApi();
      failing.run = makeRun({ relayLegId: "rleg_1", attempt: 1, maxAttempts: 3 });
      failing.automation = { id: "auto_1", name: "relay:rly_1", prompt: "goal", avatarId: "avt_1" };
      failing.avatar = makeAvatar();
      failing.relayLeg = makeRelayLeg();
      let failedWorkspace: string | null = null;
      const boom = new FakeExecutor(async (input) => {
        failedWorkspace = input.workspaceDir ?? null;
        return { status: "failed", error: "boom", errorClass: "transient", retryable: true };
      });
      const failOutcome = await makeRunner(failing, boom, { autoRegister: false, relayWorkspaceRoot: root }).runOnce();
      assert.equal(failOutcome.outcome, "retried");
      assert.ok(failedWorkspace);
      assert.equal(existsSync(failedWorkspace as string), false);
      assert.equal(failing.relaySubmissions.length, 0);

      // Submission lease conflict -> lease_conflict and no completion.
      const conflicted = new FakeApi();
      conflicted.run = makeRun({ relayLegId: "rleg_1" });
      conflicted.relayLeg = makeRelayLeg();
      conflicted.relaySubmitConflict = true;
      const okExecutor = new FakeExecutor(async () => ({ status: "succeeded", output: "90" }));
      const conflictOutcome = await makeRunner(conflicted, okExecutor, { autoRegister: false, relayWorkspaceRoot: root }).runOnce();
      assert.deepEqual(conflictOutcome, { outcome: "lease_conflict", runId: "arun_1" });
      assert.equal(conflicted.completes.length, 0);

      // Non-conflict submission failure completes failed (non-retryable) without memory.
      const rejected = new FakeApi();
      rejected.run = makeRun({ relayLegId: "rleg_1" });
      rejected.automation = { id: "auto_1", name: "relay:rly_1", prompt: "goal", avatarId: "avt_1" };
      rejected.avatar = makeAvatar();
      rejected.relayLeg = makeRelayLeg();
      rejected.relaySubmitError = new Error("HTTP 400 invalid_request: artifact too large");
      const rejectedOutcome = await makeRunner(rejected, okExecutor, { autoRegister: false, relayWorkspaceRoot: root }).runOnce();
      assert.equal(rejectedOutcome.outcome, "failed");
      assert.equal(rejectedOutcome.outcome === "failed" ? rejectedOutcome.errorClass : null, "relay_submit_failed");
      assert.equal(rejected.completes.length, 1);
      assert.equal(rejected.completes[0]?.body.status, "failed");
      assert.equal(rejected.completes[0]?.body.retryable, false);
      assert.equal(rejected.memories.length, 0);

      // Brief fetch failure is tolerated (null) and still never writes memory for a relay-bound run.
      const lost = new FakeApi();
      lost.run = makeRun({ relayLegId: "rleg_1" });
      lost.automation = { id: "auto_1", name: "relay:rly_1", prompt: "goal", avatarId: "avt_1" };
      lost.avatar = makeAvatar();
      lost.relayLegError = true;
      let seenRelay: RelayLegContext | null | undefined = undefined;
      const plainExecutor = new FakeExecutor(async (input) => {
        seenRelay = input.relay;
        return { status: "succeeded", output: "plain output" };
      });
      const lostOutcome = await makeRunner(lost, plainExecutor, { autoRegister: false, relayWorkspaceRoot: root }).runOnce();
      assert.equal(lostOutcome.outcome, "succeeded");
      assert.equal(seenRelay, undefined);
      assert.equal(lost.memories.length, 0, "relay-bound runs skip memory even if the brief fetch failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not call the relay leg endpoint for non-relay runs", async () => {
    const api = new FakeApi();
    api.run = makeRun();
    api.automation = { id: "auto_1", name: "Normal", prompt: "p", avatarId: "avt_1" };
    api.avatar = makeAvatar();
    const executor = new FakeExecutor(async () => ({ status: "succeeded", output: "regular output" }));
    const outcome = await makeRunner(api, executor, { autoRegister: false }).runOnce();
    assert.equal(outcome.outcome, "succeeded");
    assert.equal(api.relayLegCalls, 0);
    assert.equal(api.memories.length, 1);
    assert.match(api.memories[0]?.content ?? "", /regular output/);
  });
});

describe("DurableRunner.runLoop", () => {
  it("stops cleanly when aborted during an idle poll wait", async () => {
    const api = new FakeApi();
    const executor = new FakeExecutor(async () => ({ status: "succeeded" }));
    const controller = new AbortController();
    const runner = makeRunner(api, executor, { pollIntervalMs: 5000 });

    const started = Date.now();
    setTimeout(() => controller.abort(), 20);
    await runner.runLoop(controller.signal);
    const elapsed = Date.now() - started;

    assert.ok(elapsed < 1000, `expected prompt abort, took ${elapsed}ms`);
    assert.ok(api.claimCalls >= 1);
  });

  it("processes queued runs, idles and stops on abort", async () => {
    const api = new FakeApi();
    api.run = null;
    api.claimQueue = [makeRun()];
    const executor = new FakeExecutor(async () => ({ status: "succeeded", output: "done" }));
    const controller = new AbortController();
    const runner = makeRunner(api, executor, { pollIntervalMs: 10 });

    setTimeout(() => controller.abort(), 60);
    await runner.runLoop(controller.signal);
    const claimsAtStop = api.claimCalls;

    assert.equal(api.completes.length, 1);
    assert.equal(api.completes[0].body.status, "succeeded");
    assert.ok(claimsAtStop >= 2, "loop should keep polling while idle");
    await sleep(40);
    assert.equal(api.claimCalls, claimsAtStop, "loop must stop after abort");
  });
});

describe("HttpRunnerApi", () => {
  function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  it("sends the expected routes, headers and bodies", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const run = makeRun();
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), init: init ?? {} });
      const url = String(input);
      if (url.endsWith("/automation-runs/claim")) return jsonResponse(200, { run, leaseToken: "lease-1" });
      if (url.includes("/automations/")) return jsonResponse(200, { automation: { id: "auto_1", name: "n", prompt: "p" } });
      if (url.endsWith("/heartbeat")) return jsonResponse(200, { run });
      if (url.endsWith("/checkpoint")) return jsonResponse(200, { run });
      if (url.endsWith("/complete")) return jsonResponse(200, { run });
      return jsonResponse(404, { error: { code: "not_found", message: "missing" } });
    }) as typeof fetch;

    const authValue = "auth-value-123";
    const api = new HttpRunnerApi({
      baseUrl: "http://cp.local/",
      workspaceId: "ws_1",
      token: authValue,
      fetchImpl,
    });

    const claimed = await api.claim({ owner: "runner-1", leaseMs: 60_000 });
    assert.equal(claimed.run?.id, "arun_1");
    assert.equal(claimed.leaseToken, "lease-1");

    const automation = await api.getAutomation("auto_1");
    assert.equal(automation?.id, "auto_1");

    await api.heartbeat("arun_1", "lease-1", 60_000);
    await api.checkpoint("arun_1", "lease-1", 3, { phase: "progress" });
    await api.complete("arun_1", "lease-1", { status: "failed", error: "e", errorClass: "c", retryable: true });

    assert.deepEqual(
      requests.map((request) => `${request.init.method} ${request.url}`),
      [
        "POST http://cp.local/api/v1/workspaces/ws_1/automation-runs/claim",
        "GET http://cp.local/api/v1/workspaces/ws_1/automations/auto_1",
        "POST http://cp.local/api/v1/workspaces/ws_1/automation-runs/arun_1/heartbeat",
        "POST http://cp.local/api/v1/workspaces/ws_1/automation-runs/arun_1/checkpoint",
        "POST http://cp.local/api/v1/workspaces/ws_1/automation-runs/arun_1/complete",
      ],
    );
    for (const request of requests) {
      const headers = request.init.headers as Record<string, string>;
      assert.equal(headers.Authorization, `Bearer ${authValue}`);
      if (request.init.method === "POST") assert.equal(headers["content-type"], "application/json");
    }
    assert.deepEqual(JSON.parse(String(requests[0].init.body)), { owner: "runner-1", leaseMs: 60_000 });
    assert.deepEqual(JSON.parse(String(requests[2].init.body)), { leaseToken: "lease-1", extendMs: 60_000 });
    assert.deepEqual(JSON.parse(String(requests[3].init.body)), {
      leaseToken: "lease-1",
      seq: 3,
      state: { phase: "progress" },
    });
    assert.deepEqual(JSON.parse(String(requests[4].init.body)), {
      status: "failed",
      error: "e",
      errorClass: "c",
      retryable: true,
      leaseToken: "lease-1",
    });
  });

  it("omits auth header without a token and returns null for missing automation/run", async () => {
    const requests: RequestInit[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(init ?? {});
      const url = String(input);
      if (url.endsWith("/claim")) return jsonResponse(200, { run: null });
      return jsonResponse(404, { error: { code: "not_found", message: "Automation not found" } });
    }) as typeof fetch;
    const api = new HttpRunnerApi({ baseUrl: "http://cp.local", workspaceId: "ws_1", fetchImpl });

    const claimed = await api.claim({ owner: "runner-1", leaseMs: 1000 });
    assert.deepEqual(claimed, { run: null });
    const automation = await api.getAutomation("missing");
    assert.equal(automation, null);
    assert.equal((requests[0].headers as Record<string, string>).Authorization, undefined);
  });

  it("maps 409 to LeaseConflictError without leaking the lease token", async () => {
    const fetchImpl = (async () =>
      jsonResponse(409, { error: { code: "lease_conflict", message: `mismatch for ${LEASE_VALUE}` } })) as typeof fetch;
    const api = new HttpRunnerApi({ baseUrl: "http://cp.local", workspaceId: "ws_1", fetchImpl });

    await assert.rejects(
      () => api.heartbeat("arun_1", LEASE_VALUE, 60_000),
      (error: unknown) => {
        assert.ok(error instanceof LeaseConflictError);
        assert.equal(error.status, 409);
        assert.equal(error.message.includes(LEASE_VALUE), false);
        return true;
      },
    );

    await assert.rejects(
      () => api.complete("arun_1", LEASE_VALUE, { status: "succeeded" }),
      (error: unknown) => error instanceof LeaseConflictError && error.status === 409,
    );
  });

  it("throws a short status error on other non-2xx responses", async () => {
    const fetchImpl = (async () =>
      jsonResponse(500, { error: { code: "internal", message: `boom ${LEASE_VALUE}` } })) as typeof fetch;
    const api = new HttpRunnerApi({ baseUrl: "http://cp.local", workspaceId: "ws_1", fetchImpl });

    await assert.rejects(
      () => api.checkpoint("arun_1", LEASE_VALUE, 1, { step: 1 }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.startsWith("HTTP 500"));
        assert.equal(error.message.includes(LEASE_VALUE), false);
        return true;
      },
    );
  });

  it("implements avatar, memory and runner registry routes with the shared auth conventions", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), init: init ?? {} });
      const url = String(input);
      if (url.endsWith("/avatars/avt_1")) {
        if ((init?.method ?? "GET") === "GET") {
          return jsonResponse(200, {
            avatar: {
              id: "avt_1",
              name: "Ada",
              role: "Captain",
              instructions: "check gates",
              model: "m1",
              status: "idle",
              workspaceId: "ws_1",
            },
          });
        }
        return jsonResponse(200, { avatar: { id: "avt_1" } });
      }
      if (url.endsWith("/avatars/avt_1/memories")) return jsonResponse(201, { memory: { id: "mem_1" } });
      if (url.endsWith("/runners/register")) return jsonResponse(201, { runner: { id: "rtr_1" } });
      if (url.endsWith("/runners/rtr_1/heartbeat")) return jsonResponse(200, { runner: { id: "rtr_1" } });
      return jsonResponse(404, { error: { code: "not_found", message: "missing" } });
    }) as typeof fetch;

    const authValue = "auth-value-123";
    const api = new HttpRunnerApi({
      baseUrl: "http://cp.local",
      workspaceId: "ws_1",
      token: authValue,
      fetchImpl,
    });

    const avatar = await api.getAvatar("avt_1");
    assert.deepEqual(avatar, {
      id: "avt_1",
      name: "Ada",
      role: "Captain",
      instructions: "check gates",
      model: "m1",
      roleModels: {},
      status: "idle",
    });
    assert.equal(await api.getAvatar("avt_missing"), null);

    await api.updateAvatarStatus("avt_1", "working");
    await api.writeMemory("avt_1", "remember this");
    await api.writeMemory("avt_1", "decided", "decision");
    const runnerId = await api.registerRunner("runner-test", ["automations"]);
    assert.equal(runnerId, "rtr_1");
    await api.heartbeatRunner("rtr_1", "busy");

    assert.deepEqual(
      requests.map((request) => `${request.init.method} ${request.url}`),
      [
        "GET http://cp.local/api/v1/workspaces/ws_1/avatars/avt_1",
        "GET http://cp.local/api/v1/workspaces/ws_1/avatars/avt_missing",
        "PATCH http://cp.local/api/v1/workspaces/ws_1/avatars/avt_1",
        "POST http://cp.local/api/v1/workspaces/ws_1/avatars/avt_1/memories",
        "POST http://cp.local/api/v1/workspaces/ws_1/avatars/avt_1/memories",
        "POST http://cp.local/api/v1/workspaces/ws_1/runners/register",
        "POST http://cp.local/api/v1/workspaces/ws_1/runners/rtr_1/heartbeat",
      ],
    );
    for (const request of requests) {
      const headers = request.init.headers as Record<string, string>;
      assert.equal(headers.Authorization, `Bearer ${authValue}`);
      if (request.init.method !== "GET") assert.equal(headers["content-type"], "application/json");
    }
    assert.deepEqual(JSON.parse(String(requests[2].init.body)), { status: "working" });
    assert.deepEqual(JSON.parse(String(requests[3].init.body)), { content: "remember this", category: "fact" });
    assert.deepEqual(JSON.parse(String(requests[4].init.body)), { content: "decided", category: "decision" });
    assert.deepEqual(JSON.parse(String(requests[5].init.body)), { name: "runner-test", capabilities: ["automations"] });
    assert.deepEqual(JSON.parse(String(requests[6].init.body)), { status: "busy" });
  });

  it("returns null for a registration response without a runner id and propagates other failures", async () => {
    const nullApi = new HttpRunnerApi({
      baseUrl: "http://cp.local",
      workspaceId: "ws_1",
      fetchImpl: (async () => jsonResponse(201, { runner: null })) as typeof fetch,
    });
    assert.equal(await nullApi.registerRunner("r", []), null);

    const failing = new HttpRunnerApi({
      baseUrl: "http://cp.local",
      workspaceId: "ws_1",
      fetchImpl: (async () => jsonResponse(500, { error: { code: "internal", message: "boom" } })) as typeof fetch,
    });
    await assert.rejects(() => failing.registerRunner("r", []), /HTTP 500/);
    await assert.rejects(() => failing.writeMemory("avt_1", "x"), /HTTP 500/);
  });

  it("fetches relay leg briefs and submits relay artifacts with the lease token", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const relayLeg = {
      runId: "arun_1",
      relayId: "rly_1",
      legId: "rleg_1",
      legNumber: 2,
      slotIndex: 0,
      goalPrompt: "minimize",
      direction: "minimize",
      targetScore: 88,
      baseScore: 95,
      baseArtifact: { filename: "artifact.txt", content: "95", sha256: "sha_95" },
      avatarId: null,
      artifactPath: "artifact.txt",
      instructions: null,
      model: null,
    };
    const outcome = {
      artifact: { sha256: "sha_90", bytes: 2 },
      score: 90,
      ok: true,
      verdict: "promoted",
      accepted: true,
      bestScore: 90,
      relayStatus: "active",
      nextLegId: "rleg_3",
    };
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), init: init ?? {} });
      const url = String(input);
      if (url.endsWith("/automation-runs/arun_1/relay-leg")) return jsonResponse(200, { leg: relayLeg });
      if (url.endsWith("/automation-runs/arun_plain/relay-leg")) return jsonResponse(200, { leg: null });
      if (url.endsWith("/automation-runs/arun_1/relay-artifact")) return jsonResponse(200, outcome);
      if (url.endsWith("/automation-runs/arun_conflict/relay-artifact")) {
        return jsonResponse(409, { error: { code: "lease_conflict", message: "Lease token does not match the active lease" } });
      }
      return jsonResponse(404, { error: { code: "not_found", message: "missing" } });
    }) as typeof fetch;
    const api = new HttpRunnerApi({ baseUrl: "http://cp.local", workspaceId: "ws_1", token: "tok-1", fetchImpl });

    const leg = await api.getRelayLeg("arun_1");
    assert.deepEqual(leg, {
      ...relayLeg,
      tier: null,
      mode: undefined,
      slotCount: undefined,
      roleModels: {},
    });
    assert.equal(await api.getRelayLeg("arun_plain"), null);
    assert.equal(await api.getRelayLeg("arun_missing"), null);

    const submitted = await api.submitRelayArtifact("arun_1", "lease-1", { content: "90" });
    assert.deepEqual(submitted, outcome);
    assert.equal(await api.submitRelayArtifact("arun_missing", "lease-1", { content: "90" }), null);
    await assert.rejects(
      () => api.submitRelayArtifact("arun_conflict", LEASE_VALUE, { content: "90" }),
      (error: unknown) => {
        assert.ok(error instanceof LeaseConflictError);
        assert.equal(error.message.includes(LEASE_VALUE), false);
        return true;
      },
    );

    assert.deepEqual(
      requests.map((request) => `${request.init.method} ${request.url}`),
      [
        "GET http://cp.local/api/v1/workspaces/ws_1/automation-runs/arun_1/relay-leg",
        "GET http://cp.local/api/v1/workspaces/ws_1/automation-runs/arun_plain/relay-leg",
        "GET http://cp.local/api/v1/workspaces/ws_1/automation-runs/arun_missing/relay-leg",
        "POST http://cp.local/api/v1/workspaces/ws_1/automation-runs/arun_1/relay-artifact",
        "POST http://cp.local/api/v1/workspaces/ws_1/automation-runs/arun_missing/relay-artifact",
        "POST http://cp.local/api/v1/workspaces/ws_1/automation-runs/arun_conflict/relay-artifact",
      ],
    );
    const submitRequest = requests[3];
    assert.deepEqual(JSON.parse(String(submitRequest?.init.body)), { leaseToken: "lease-1", content: "90" });
    assert.equal((submitRequest?.init.headers as Record<string, string>).Authorization, "Bearer tok-1");
  });
});
