/**
 * Durable runner worker tests: claim ΓåÆ heartbeat ΓåÆ checkpoint ΓåÆ complete,
 * retry/terminal failure mapping, executor exceptions, lease conflicts,
 * abort/shutdown and the HTTP API client's 409/error mapping. No network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  AutomationDto,
  AutomationRunDto,
  ExecutorInput,
  ExecutorResult,
  RunnerApi,
  RunnerExecutor,
} from "../src/runner/types.ts";
import { DurableRunner, HttpRunnerApi, LeaseConflictError } from "../src/runner/worker.ts";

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
  completeConflict = false;
  heartbeatConflict = false;
  conflictOnHeartbeatCall: number | null = null;
  conflictOnCheckpointSeq: number | null = null;
  transientHeartbeatFailures = 0;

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
});
