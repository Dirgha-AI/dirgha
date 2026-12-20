/**
 * Durable waits and signals: park a run in `waiting` on a named signal or
 * approval, resume without burning an attempt, idempotent delivery, expiry,
 * cancellation and SIGKILL/restart recovery with a deterministic fake clock.
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { Repository } from "../src/db/repository.ts";
import { EventBus } from "../src/events/bus.ts";
import { createApp } from "../src/app.ts";
import { canonicalizeJcs, sha256Hex } from "../src/lib/crypto.ts";
import { sweepExpiredWaits } from "../src/automations/store.ts";
import { DurableRunner, HttpRunnerApi } from "../src/runner/worker.ts";
import { MockExecutor } from "../src/runner/executors.ts";
import { api, type TestServer } from "./support.ts";
import { createWorkspace, mintTokenOrFail, registerUser, type AuthSession } from "./auth-helpers.ts";

interface RunDto {
  id: string;
  automationId: string;
  workspaceId: string;
  status: string;
  attempt: number;
  maxAttempts: number;
  error: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  nextAttemptAt: string | null;
  finishedAt: string | null;
  checkpointSeq: number;
  checkpoint: unknown;
  waitResult: unknown;
  resumeWithoutAttempt: boolean;
}

interface WaitDto {
  id: string;
  runId: string;
  signal: string;
  kind: string;
  approvalId: string | null;
  status: string;
  resolution: string | null;
  result: unknown;
  expiresAt: string;
  resolvedAt: string | null;
}

interface SignalDto {
  id: string;
  signal: string;
  idempotencyKey: string;
  outcome: string;
}

interface EventDto {
  seq: number;
  kind: string;
  data: Record<string, unknown>;
}

interface ApprovalDto {
  id: string;
  status: string;
  expiresAt: string;
}

interface FakeClockServer extends TestServer {
  now(): Date;
  advance(ms: number): void;
}

const T0 = "2030-01-01T00:00:00.000Z";

async function fakeClockServer(): Promise<FakeClockServer> {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-cp-waits-"));
  const config = {
    ...loadConfig({ DIRGHA_MASTER_KEY: "test-master-key-not-a-secret-0123456789abcdef" } as NodeJS.ProcessEnv),
    dbPath: join(dir, "test.sqlite"),
    secureCookies: false,
  };
  const repo = new Repository(config.dbPath);
  const events = new EventBus();
  let current = new Date(T0);
  const app = createApp({ config, repo, events, now: () => current });
  const server: Server = createServer((req, res) => {
    void app.handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    repo,
    config,
    events,
    now: () => current,
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface Fixture {
  server: FakeClockServer;
  owner: AuthSession;
  workspaceId: string;
}

async function fixture(): Promise<Fixture> {
  const server = await fakeClockServer();
  const owner = await registerUser(server, "owner-waits@example.com");
  const workspace = await createWorkspace(server, owner, "Durable Waits");
  return { server, owner, workspaceId: workspace.id };
}

async function createAutomation(fx: Fixture): Promise<string> {
  const created = await api<{ automation: { id: string } }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations`,
    {
      body: { name: "Wait test", prompt: "Do work", triggerType: "interval", schedule: "60" },
      cookie: fx.owner.cookie,
      csrf: fx.owner.csrfToken,
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.automation.id;
}

async function queueRun(fx: Fixture, automationId: string): Promise<RunDto> {
  const queued = await api<{ run: RunDto }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automations/${automationId}/run`,
    { cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  return queued.body.run;
}

async function claimRun(fx: Fixture, owner = "worker-1"): Promise<{ run: RunDto | null; leaseToken?: string }> {
  const claimed = await api<{ run: RunDto | null; leaseToken?: string }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/claim`,
    { body: { owner, leaseMs: 60_000 }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  return claimed.body;
}

async function parkWait(
  fx: Fixture,
  runId: string,
  leaseToken: string,
  body: Record<string, unknown>,
): Promise<{ run: RunDto; wait: WaitDto }> {
  const waited = await api<{ run: RunDto; wait: WaitDto }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/wait`,
    { body: { leaseToken, ...body }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(waited.status, 201, JSON.stringify(waited.body));
  return waited.body;
}

async function waitsOf(
  fx: Fixture,
  runId: string,
): Promise<{ run: RunDto; waits: WaitDto[]; signals: SignalDto[] }> {
  const result = await api<{ run: RunDto; waits: WaitDto[]; signals: SignalDto[] }>(
    fx.server.baseUrl,
    "GET",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/waits`,
    { cookie: fx.owner.cookie },
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function eventsOf(fx: Fixture, runId: string): Promise<{ run: RunDto; events: EventDto[] }> {
  const result = await api<{ run: RunDto; events: EventDto[] }>(
    fx.server.baseUrl,
    "GET",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/events`,
    { cookie: fx.owner.cookie },
  );
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

async function deliverSignal(
  fx: Fixture,
  runId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const result = await api<Record<string, unknown>>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/signal`,
    { body, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  return { status: result.status, body: result.body };
}

async function completeRun(fx: Fixture, runId: string, leaseToken: string): Promise<RunDto> {
  const done = await api<{ run: RunDto }>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${runId}/complete`,
    { body: { leaseToken, status: "succeeded" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return done.body.run;
}

const APPROVAL_INPUT = { command: "echo hello", cwd: "/srv/app" };
const APPROVAL_DIGEST = sha256Hex(canonicalizeJcs(APPROVAL_INPUT));

async function createApproval(fx: Fixture, ttlSeconds = 30): Promise<ApprovalDto> {
  const created = await api<{ approval: ApprovalDto }>(fx.server.baseUrl, "POST", "/api/v1/approvals", {
    body: {
      workspaceId: fx.workspaceId,
      tool: "shell",
      action: "exec",
      target: "host-1",
      input: APPROVAL_INPUT,
      hostDigest: APPROVAL_DIGEST,
      ttlSeconds,
    },
    cookie: fx.owner.cookie,
    csrf: fx.owner.csrfToken,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.approval;
}

async function decideApproval(
  fx: Fixture,
  approvalId: string,
  decision: "approve" | "refuse",
): Promise<{ status: number; body: Record<string, unknown> }> {
  const result = await api<Record<string, unknown>>(
    fx.server.baseUrl,
    "POST",
    `/api/v1/approvals/${approvalId}/decide`,
    { body: { decision }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
  );
  return { status: result.status, body: result.body };
}

describe("durable wait and signal delivery", () => {
  it("parks waiting without attempts, resumes idempotently and handles unknown/expired signals", async () => {
    const fx = await fixture();
    try {
      const automationId = await createAutomation(fx);
      const run = await queueRun(fx, automationId);
      const claimed = await claimRun(fx);
      assert.ok(claimed.run && claimed.leaseToken);
      assert.equal(claimed.run.attempt, 1);

      const parked = await parkWait(fx, run.id, claimed.leaseToken, {
        signal: "human-go",
        expiresInMs: 60_000,
        payload: { step: "gate" },
      });
      assert.equal(parked.run.status, "waiting");
      assert.equal(parked.run.attempt, 1, "waiting does not consume an attempt");
      assert.equal(parked.run.leaseOwner, null);
      assert.equal(parked.run.nextAttemptAt, null);
      assert.equal(parked.wait.signal, "human-go");
      assert.equal(parked.wait.status, "waiting");
      assert.equal((await claimRun(fx, "worker-2")).run, null, "a waiting run is not claimable");

      const unknown = await deliverSignal(fx, run.id, { signal: "wrong-signal", idempotencyKey: "unknown-1" });
      assert.equal(unknown.status, 404);
      assert.equal((unknown.body.error as { code: string }).code, "wait_not_found");

      fx.server.advance(1_000);
      const first = await deliverSignal(fx, run.id, {
        signal: "human-go",
        idempotencyKey: "sig-1",
        payload: { answer: 42 },
      });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal(first.body.delivered, true);
      assert.equal(first.body.duplicate, false);
      assert.equal(first.body.outcome, "resumed");
      const resumedRun = first.body.run as RunDto;
      assert.equal(resumedRun.status, "queued");
      assert.equal(resumedRun.attempt, 1);
      assert.equal(resumedRun.resumeWithoutAttempt, true);
      assert.deepEqual((resumedRun.waitResult as Record<string, unknown>).payload, { answer: 42 });
      assert.equal((resumedRun.waitResult as Record<string, unknown>).status, "resumed");

      const duplicate = await deliverSignal(fx, run.id, {
        signal: "human-go",
        idempotencyKey: "sig-1",
        payload: { answer: 99 },
      });
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.body.delivered, false);
      assert.equal(duplicate.body.duplicate, true);
      assert.equal(duplicate.body.outcome, "resumed");
      assert.equal((duplicate.body.run as RunDto).attempt, 1);
      const history = await waitsOf(fx, run.id);
      assert.equal(history.signals.length, 1, "duplicate delivery must not insert a second signal");
      assert.equal(history.waits.length, 1);
      assert.equal(history.waits[0]?.status, "resumed");
      const events = await eventsOf(fx, run.id);
      assert.equal(events.events.filter((event) => event.kind === "signaled").length, 1);

      const conflict = await deliverSignal(fx, run.id, {
        signal: "other-signal",
        idempotencyKey: "sig-1",
      });
      assert.equal(conflict.status, 409);
      assert.equal((conflict.body.error as { code: string }).code, "signal_conflict");

      const resumedClaim = await claimRun(fx, "worker-3");
      assert.ok(resumedClaim.run && resumedClaim.leaseToken);
      assert.equal(resumedClaim.run.id, run.id);
      assert.equal(resumedClaim.run.attempt, 1, "resuming keeps the attempt count unchanged");
      const claimedEvents = await eventsOf(fx, run.id);
      const claimEvent = claimedEvents.events.filter((event) => event.kind === "claimed").at(-1);
      assert.equal(claimEvent?.data.resumed, true);
      const done = await completeRun(fx, run.id, resumedClaim.leaseToken);
      assert.equal(done.status, "succeeded");
      assert.equal(done.attempt, 1);

      // Expired signal wakes the run and is rejected at delivery time.
      const run2 = await queueRun(fx, automationId);
      const claim2 = await claimRun(fx, "worker-exp");
      assert.ok(claim2.run && claim2.leaseToken);
      await parkWait(fx, run2.id, claim2.leaseToken, { signal: "late", expiresInMs: 1_000 });
      fx.server.advance(1_001);
      const late = await deliverSignal(fx, run2.id, { signal: "late", idempotencyKey: "late-1" });
      assert.equal(late.status, 409);
      assert.equal((late.body.error as { code: string }).code, "wait_expired");
      const lateHistory = await waitsOf(fx, run2.id);
      assert.equal(lateHistory.run.status, "queued");
      assert.equal(lateHistory.run.attempt, 1);
      assert.equal(lateHistory.waits[0]?.status, "expired");
      assert.equal((lateHistory.run.waitResult as Record<string, unknown>).status, "expired");
      assert.ok(lateHistory.signals.some((signal) => signal.outcome === "expired"));
      const claim2Resume = await claimRun(fx, "worker-exp-2");
      assert.equal(claim2Resume.run?.id, run2.id);
      assert.equal(claim2Resume.run?.attempt, 1);
      assert.ok(claim2Resume.leaseToken);
      await completeRun(fx, run2.id, claim2Resume.leaseToken);

      // Sweep expires a parked wait even if no signal arrives.
      const run3 = await queueRun(fx, automationId);
      const claim3 = await claimRun(fx, "worker-sweep");
      assert.ok(claim3.run && claim3.leaseToken);
      await parkWait(fx, run3.id, claim3.leaseToken, { signal: "sweep-me", expiresInMs: 1_000 });
      fx.server.advance(1_001);
      assert.deepEqual(sweepExpiredWaits(fx.server.repo, fx.server.now().toISOString()), { expired: 1 });
      const swept = await waitsOf(fx, run3.id);
      assert.equal(swept.run.status, "queued");
      assert.equal(swept.run.attempt, 1);
      assert.equal(swept.waits[0]?.status, "expired");
    } finally {
      await fx.server.close();
    }
  });

  it("wakes runs on approval approve/refuse/expiry per policy", async () => {
    const fx = await fixture();
    try {
      const automationId = await createAutomation(fx);

      // Approve resumes without consuming an attempt.
      const approvalA = await createApproval(fx, 30);
      const runA = await queueRun(fx, automationId);
      const claimA = await claimRun(fx, "worker-a");
      assert.ok(claimA.run && claimA.leaseToken);
      const parkedA = await parkWait(fx, runA.id, claimA.leaseToken, {
        approvalId: approvalA.id,
        expiresInMs: 600_000,
      });
      assert.equal(parkedA.wait.kind, "approval");
      assert.equal(parkedA.wait.signal, `approval:${approvalA.id}`);
      assert.equal(parkedA.wait.expiresAt, approvalA.expiresAt, "approval wait is bounded by the approval window");
      fx.server.advance(5_000);
      const approved = await decideApproval(fx, approvalA.id, "approve");
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      const afterApprove = await waitsOf(fx, runA.id);
      assert.equal(afterApprove.run.status, "queued");
      assert.equal(afterApprove.run.attempt, 1);
      assert.equal(afterApprove.waits[0]?.status, "resumed");
      assert.equal(afterApprove.waits[0]?.resolution, "approved");
      assert.equal((afterApprove.run.waitResult as Record<string, unknown>).status, "resumed");
      assert.equal(
        ((afterApprove.run.waitResult as Record<string, unknown>).payload as Record<string, unknown>).decision,
        "approve",
      );
      const claimA2 = await claimRun(fx, "worker-a2");
      assert.equal(claimA2.run?.id, runA.id);
      assert.equal(claimA2.run?.attempt, 1);
      assert.ok(claimA2.leaseToken);
      await completeRun(fx, runA.id, claimA2.leaseToken);

      // Refuse terminates the run per policy.
      const approvalR = await createApproval(fx, 30);
      const runR = await queueRun(fx, automationId);
      const claimR = await claimRun(fx, "worker-r");
      assert.ok(claimR.run && claimR.leaseToken);
      await parkWait(fx, runR.id, claimR.leaseToken, { approvalId: approvalR.id });
      const refused = await decideApproval(fx, approvalR.id, "refuse");
      assert.equal(refused.status, 200, JSON.stringify(refused.body));
      const afterRefuse = await waitsOf(fx, runR.id);
      assert.equal(afterRefuse.run.status, "failed");
      assert.equal(afterRefuse.run.error, "approval_refused");
      assert.equal(afterRefuse.run.attempt, 1);
      assert.ok(afterRefuse.run.finishedAt);
      assert.equal(afterRefuse.waits[0]?.status, "refused");
      const refuseEvents = await eventsOf(fx, runR.id);
      assert.ok(refuseEvents.events.some((event) => event.kind === "failed"));
      assert.equal((await claimRun(fx, "worker-r2")).run, null);

      // Expiry wakes the run with an expired decision and keeps the attempt count.
      const approvalE = await createApproval(fx, 30);
      const runE = await queueRun(fx, automationId);
      const claimE = await claimRun(fx, "worker-e");
      assert.ok(claimE.run && claimE.leaseToken);
      await parkWait(fx, runE.id, claimE.leaseToken, { approvalId: approvalE.id });
      fx.server.advance(31_000);
      const listed = await api<{ approvals: ApprovalDto[] }>(
        fx.server.baseUrl,
        "GET",
        `/api/v1/approvals?workspaceId=${fx.workspaceId}`,
        { cookie: fx.owner.cookie },
      );
      assert.equal(listed.status, 200);
      const expiredApproval = listed.body.approvals.find((approval) => approval.id === approvalE.id);
      assert.ok(expiredApproval && expiredApproval.status.startsWith("expired"));
      const afterExpiry = await waitsOf(fx, runE.id);
      assert.equal(afterExpiry.run.status, "queued");
      assert.equal(afterExpiry.run.attempt, 1);
      assert.equal(afterExpiry.waits[0]?.status, "expired");
      assert.equal(afterExpiry.waits[0]?.resolution, "approval_expired");
      const expiredResult = afterExpiry.run.waitResult as Record<string, unknown>;
      assert.equal(expiredResult.status, "expired");
      assert.equal((expiredResult.payload as Record<string, unknown>).decision, "expired");
      const expiryEvents = await eventsOf(fx, runE.id);
      assert.ok(expiryEvents.events.some((event) => event.kind === "wait_expired"));
      const claimE2 = await claimRun(fx, "worker-e2");
      assert.equal(claimE2.run?.id, runE.id);
      assert.equal(claimE2.run?.attempt, 1);
      assert.ok(claimE2.leaseToken);
      await completeRun(fx, runE.id, claimE2.leaseToken);
    } finally {
      await fx.server.close();
    }
  });

  it("cancels a waiting run, closes its wait and rejects later signals", async () => {
    const fx = await fixture();
    try {
      const automationId = await createAutomation(fx);
      const run = await queueRun(fx, automationId);
      const claimed = await claimRun(fx);
      assert.ok(claimed.run && claimed.leaseToken);
      await parkWait(fx, run.id, claimed.leaseToken, { signal: "operator" });

      const cancelled = await api<{ run: RunDto; wait: WaitDto | null }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${run.id}/cancel`,
        { body: { reason: "operator cancelled" }, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
      assert.equal(cancelled.body.run.status, "cancelled");
      assert.equal(cancelled.body.run.error, "operator cancelled");
      assert.equal(cancelled.body.run.attempt, 1);
      assert.equal(cancelled.body.wait?.status, "cancelled");
      const events = await eventsOf(fx, run.id);
      assert.deepEqual(
        events.events.map((event) => event.kind),
        ["claimed", "waiting", "wait_cancelled", "cancelled"],
      );

      const late = await deliverSignal(fx, run.id, { signal: "operator", idempotencyKey: "after-cancel" });
      assert.equal(late.status, 409);
      assert.equal((late.body.error as { code: string }).code, "wait_resolved");
      assert.equal((await claimRun(fx, "worker-2")).run, null);

      const again = await api<{ run: RunDto }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${run.id}/cancel`,
        { body: {}, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(again.status, 200);
      assert.equal(again.body.run.status, "cancelled");

      const run2 = await queueRun(fx, automationId);
      const claim2 = await claimRun(fx, "worker-3");
      assert.ok(claim2.run && claim2.leaseToken);
      await completeRun(fx, run2.id, claim2.leaseToken);
      const terminalCancel = await api<{ error: { code: string } }>(
        fx.server.baseUrl,
        "POST",
        `/api/v1/workspaces/${fx.workspaceId}/automation-runs/${run2.id}/cancel`,
        { body: {}, cookie: fx.owner.cookie, csrf: fx.owner.csrfToken },
      );
      assert.equal(terminalCancel.status, 409);
      assert.equal(terminalCancel.body.error.code, "run_conflict");
    } finally {
      await fx.server.close();
    }
  });

  it("resumes after a SIGKILL while waiting with zero duplicate side effects", async () => {
    const fx = await fixture();
    try {
      const automationId = await createAutomation(fx);
      const token = await mintTokenOrFail(fx.server, fx.owner, fx.workspaceId, "wait-runner", "approver");
      const approval = await createApproval(fx, 600);
      const run = await queueRun(fx, automationId);

      let sideEffects = 0;
      const resumes: unknown[] = [];
      const makeExecutor = () =>
        new MockExecutor(async (input) => {
          if (input.resume) {
            resumes.push(input.resume);
            const checkpoint = input.checkpoint as Record<string, unknown> | null;
            assert.equal(checkpoint?.sideEffectDone, true, "the work checkpoint survives the wait");
            return {
              status: "succeeded",
              output: `resumed:${String((input.resume.payload as Record<string, unknown> | null)?.decision)}`,
            };
          }
          sideEffects += 1;
          await input.onCheckpoint({ phase: "work", sideEffectDone: true });
          return {
            status: "failed",
            error: "approval needed",
            errorClass: "approval_required",
            approvalId: approval.id,
            waitTimeoutMs: 60_000,
          };
        });

      const runnerApi = new HttpRunnerApi({
        baseUrl: fx.server.baseUrl,
        workspaceId: fx.workspaceId,
        token: token.token,
      });
      const runner1 = new DurableRunner(runnerApi, makeExecutor(), {
        baseUrl: fx.server.baseUrl,
        workspaceId: fx.workspaceId,
        owner: "runner-before-kill",
        leaseMs: 30_000,
        heartbeatIntervalMs: 100,
        autoRegister: false,
      });

      const waiting = await runner1.runOnce();
      assert.equal(waiting.outcome, "waiting");
      assert.equal(sideEffects, 1);
      const parked = await waitsOf(fx, run.id);
      assert.equal(parked.run.status, "waiting");
      assert.equal(parked.run.attempt, 1);
      assert.equal(parked.waits[0]?.status, "waiting");
      assert.equal(parked.waits[0]?.approvalId, approval.id);
      assert.equal((await claimRun(fx, "other")).run, null);

      // Simulate SIGKILL: runner1 is simply abandoned while the run waits.
      assert.equal(runner1 instanceof DurableRunner, true);

      fx.server.advance(1_000);
      const approved = await decideApproval(fx, approval.id, "approve");
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      const duplicateDecision = await decideApproval(fx, approval.id, "approve");
      assert.equal(duplicateDecision.status, 409, "a second decision cannot wake the run twice");

      const runner2 = new DurableRunner(runnerApi, makeExecutor(), {
        baseUrl: fx.server.baseUrl,
        workspaceId: fx.workspaceId,
        owner: "runner-after-restart",
        leaseMs: 30_000,
        heartbeatIntervalMs: 100,
        autoRegister: false,
      });
      const resumed = await runner2.runOnce();
      assert.equal(resumed.outcome, "succeeded");
      assert.equal(resumed.outcome === "succeeded" ? resumed.output : "", "resumed:approve");
      assert.equal(sideEffects, 1, "resuming must not repeat the completed side effect");
      assert.equal(resumes.length, 1);
      assert.equal((resumes[0] as { status: string }).status, "resumed");
      const final = await waitsOf(fx, run.id);
      assert.equal(final.run.status, "succeeded");
      assert.equal(final.run.attempt, 1, "kill + resume leaves the attempt count unchanged");
      assert.equal(final.waits.length, 1);
      assert.equal(final.signals.length, 1);
      assert.equal((await claimRun(fx, "worker-after")).run, null);
    } finally {
      await fx.server.close();
    }
  });
});
