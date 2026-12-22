import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalRoundTrip } from "./decide.ts";
import { BiometricStepUp } from "./biometrics.ts";
import type { BiometricGate } from "./biometrics.ts";
import { ApprovalOutbox, MemoryOutboxStore } from "./outbox.ts";
import { ApprovalAckTracker } from "./sse.ts";
import type { AckTimer } from "./sse.ts";
import type {
  ApprovalApi,
  ApprovalSummary,
  DecideApiResult,
  DecideRequest,
  GetApiResult,
} from "./types.ts";

function approval(overrides: Partial<ApprovalSummary> = {}): ApprovalSummary {
  return {
    id: "apr_1",
    tool: "shell",
    action: "run",
    target: "npm test",
    status: "pending",
    requestedAt: "2026-12-19T00:00:00.000Z",
    expiresAt: "2026-12-19T01:00:00.000Z",
    ...overrides,
  };
}

function decided(decision: DecideRequest["decision"]): DecideApiResult {
  return { kind: "ok", approval: approval({ status: decision === "approve" ? "approved" : "refused" }) };
}

interface HarnessOptions {
  decide?: (request: DecideRequest) => DecideApiResult | Promise<DecideApiResult>;
  get?: (approvalId: string) => GetApiResult | Promise<GetApiResult>;
  reauthenticate?: () => boolean | Promise<boolean>;
  biometrics?: BiometricGate;
  ackOnOk?: boolean;
  ackStatus?: ApprovalSummary["status"];
  now?: number;
  timer?: AckTimer;
  ackTimeoutMs?: number;
}

function createHarness(options: HarnessOptions = {}) {
  const requests: DecideRequest[] = [];
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const tracker = new ApprovalAckTracker(options.timer === undefined ? {} : { timer: options.timer });
  let now = options.now ?? Date.parse("2026-12-19T00:30:00.000Z");
  let reauthCalls = 0;
  let biometricCalls = 0;
  let idCounter = 0;

  const api: ApprovalApi = {
    get: async (approvalId) => options.get?.(approvalId) ?? { kind: "ok", approval: approval() },
    decide: async (request) => {
      requests.push(request);
      const result: DecideApiResult = options.decide
        ? await options.decide(request)
        : decided(request.decision);
      if (result.kind === "ok" && options.ackOnOk !== false) {
        tracker.handle({
          id: `evt_${requests.length}`,
          type: "approval.decided",
          approvalId: result.approval.id,
          status: options.ackStatus ?? result.approval.status,
          receivedAt: now,
        });
      }
      return result;
    },
  };

  const baseBiometrics: BiometricGate =
    options.biometrics ??
    ({ availability: async () => "available", authenticate: async () => ({ ok: true }) } as BiometricGate);
  const biometrics: BiometricGate = {
    availability: () => baseBiometrics.availability(),
    authenticate: (request) => {
      biometricCalls += 1;
      return baseBiometrics.authenticate(request);
    },
  };

  const roundTrip = new ApprovalRoundTrip({
    api,
    session: {
      reauthenticate: async () => {
        reauthCalls += 1;
        return options.reauthenticate ? await options.reauthenticate() : true;
      },
    },
    stepUp: new BiometricStepUp(biometrics),
    acks: tracker,
    outbox: new ApprovalOutbox({ store: new MemoryOutboxStore(), baseBackoffMs: 10, maxAttempts: 3 }),
    clock: { now: () => now },
    ids: () => `key_${++idCounter}`,
    logger: (event, fields) => logs.push({ event, fields }),
    ...(options.ackTimeoutMs === undefined ? {} : { ackTimeoutMs: options.ackTimeoutMs }),
  });

  return {
    roundTrip,
    tracker,
    requests,
    logs,
    open: (overrides: Partial<ApprovalSummary> = {}) => roundTrip.open(approval(overrides)),
    advance: (ms: number) => {
      now += ms;
    },
    reauthCalls: () => reauthCalls,
    biometricCalls: () => biometricCalls,
  };
}

function manualTimer(): { timer: AckTimer; fire: () => void; armed: () => boolean } {
  let callback: (() => void) | undefined;
  let armed = false;
  return {
    timer: (cb) => {
      callback = cb;
      armed = true;
      return () => {
        armed = false;
      };
    },
    fire: () => {
      armed = false;
      callback?.();
    },
    armed: () => armed,
  };
}

async function waitFor(predicate: () => boolean, attempts = 30): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition was not met");
}

test("approve runs biometric step-up, decides once and acks", async () => {
  const h = createHarness();
  h.open();
  const outcome = await h.roundTrip.decide("approve");

  assert.equal(outcome.kind, "acked");
  assert.equal(h.biometricCalls(), 1);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0]?.decision, "approve");
  assert.equal(h.requests[0]?.idempotencyKey, "key_1");
  const state = h.roundTrip.view();
  assert.equal(state?.phase, "acked");
  assert.equal(state?.approval.status, "approved");
});

test("deny needs no biometric step-up", async () => {
  const h = createHarness();
  h.open();
  const outcome = await h.roundTrip.decide("deny");
  assert.equal(outcome.kind, "acked");
  assert.equal(h.biometricCalls(), 0);
  assert.equal(h.requests[0]?.decision, "deny");
});

test("approve is blocked when biometrics are unavailable", async () => {
  const h = createHarness({
    biometrics: { availability: async () => "unavailable", authenticate: async () => ({ ok: true }) },
  });
  h.open();
  const outcome = await h.roundTrip.decide("approve");
  assert.deepEqual(outcome, { kind: "step_up_required", reason: "unavailable" });
  assert.equal(h.requests.length, 0);
  assert.equal(h.roundTrip.view()?.phase, "pending");
});

test("a cancelled biometric sends nothing", async () => {
  const h = createHarness({
    biometrics: { availability: async () => "available", authenticate: async () => ({ ok: false, reason: "cancelled" }) },
  });
  h.open();
  const outcome = await h.roundTrip.decide("approve");
  assert.deepEqual(outcome, { kind: "step_up_required", reason: "cancelled" });
  assert.equal(h.requests.length, 0);
});

test("double tap sends exactly one request", async () => {
  let release: ((result: DecideApiResult) => void) | undefined;
  const h = createHarness({
    decide: () =>
      new Promise<DecideApiResult>((resolve) => {
        release = resolve;
      }),
  });
  h.open();

  const first = h.roundTrip.decide("approve");
  const second = await h.roundTrip.decide("approve");
  assert.deepEqual(second, { kind: "in_flight" });

  await waitFor(() => release !== undefined);
  release?.(decided("approve"));
  assert.equal((await first).kind, "acked");
  assert.equal(h.requests.length, 1);
  assert.ok(h.logs.some((entry) => entry.event === "approval_decide_double_tap"));
});

test("401 re-authenticates and retries with the same idempotency key", async () => {
  let calls = 0;
  const h = createHarness({
    decide: () => {
      calls += 1;
      return calls === 1 ? { kind: "unauthorized" } : decided("approve");
    },
  });
  h.open();
  const outcome = await h.roundTrip.decide("approve");
  assert.equal(outcome.kind, "acked");
  assert.equal(h.reauthCalls(), 1);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[0]?.idempotencyKey, h.requests[1]?.idempotencyKey);
});

test("401 with no re-auth stops with an unauthorized state", async () => {
  const h = createHarness({ decide: () => ({ kind: "unauthorized" }), reauthenticate: () => false });
  h.open();
  const outcome = await h.roundTrip.decide("approve");
  assert.deepEqual(outcome, { kind: "unauthorized" });
  assert.equal(h.requests.length, 1);
  assert.equal(h.roundTrip.view()?.phase, "unauthorized");
});

test("409 refreshes the approval instead of applying the decision", async () => {
  const h = createHarness({
    decide: () => ({ kind: "conflict", message: "Approval is already approved" }),
    get: () => ({ kind: "ok", approval: approval({ status: "approved", decidedBy: "someone_else" }) }),
  });
  h.open();
  const outcome = await h.roundTrip.decide("approve");
  assert.equal(outcome.kind, "already_decided");
  if (outcome.kind === "already_decided") assert.equal(outcome.approval.status, "approved");
  assert.equal(h.roundTrip.view()?.approval.status, "approved");
});

test("410 marks the approval expired", async () => {
  const h = createHarness({ decide: () => ({ kind: "expired" }) });
  h.open();
  const outcome = await h.roundTrip.decide("approve");
  assert.equal(outcome.kind, "expired");
  assert.equal(h.roundTrip.view()?.phase, "expired");
  assert.equal(h.roundTrip.view()?.approval.status, "expired");
});

test("an approval past its expiry is never sent", async () => {
  const h = createHarness({ now: Date.parse("2026-12-19T02:00:00.000Z") });
  h.open();
  const outcome = await h.roundTrip.decide("deny");
  assert.equal(outcome.kind, "expired");
  assert.equal(h.requests.length, 0);
});

test("offline queues the decision and replay reuses its key", async () => {
  let online = false;
  const h = createHarness({
    decide: () => (online ? decided("approve") : { kind: "offline" }),
  });
  h.open();
  const queued = await h.roundTrip.decide("approve");
  assert.equal(queued.kind, "queued");
  assert.equal(h.roundTrip.view()?.phase, "queued");

  online = true;
  const report = await h.roundTrip.drainOutbox();
  assert.equal(report.sent, 1);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[0]?.idempotencyKey, h.requests[1]?.idempotencyKey);
  await waitFor(() => h.roundTrip.view()?.phase === "acked");
  assert.equal(h.roundTrip.view()?.phase, "acked");
});

test("a retryable 5xx rolls back to pending and keeps the key", async () => {
  let calls = 0;
  const h = createHarness({
    decide: () => {
      calls += 1;
      return calls === 1 ? { kind: "error", status: 503, retryable: true } : decided("approve");
    },
  });
  h.open();
  const first = await h.roundTrip.decide("approve");
  assert.equal(first.kind, "failed");
  if (first.kind === "failed") assert.equal(first.retryable, true);
  const rolledBack = h.roundTrip.view();
  assert.equal(rolledBack?.phase, "pending");
  assert.equal(rolledBack?.optimistic, undefined);

  const retried = await h.roundTrip.decide("approve");
  assert.equal(retried.kind, "acked");
  assert.equal(h.requests[0]?.idempotencyKey, h.requests[1]?.idempotencyKey);
});

test("ack timeout refreshes and acks when the server already decided", async () => {
  const timer = manualTimer();
  const h = createHarness({
    ackOnOk: false,
    ackTimeoutMs: 1_000,
    timer: timer.timer,
    get: () => ({ kind: "ok", approval: approval({ status: "approved" }) }),
  });
  h.open();
  const pending = h.roundTrip.decide("approve");
  await waitFor(timer.armed);
  timer.fire();
  const outcome = await pending;
  assert.equal(outcome.kind, "acked");
  assert.equal(h.roundTrip.view()?.phase, "acked");
});

test("ack timeout with a still-pending server rolls back with a retry message", async () => {
  const timer = manualTimer();
  const h = createHarness({
    ackOnOk: false,
    ackTimeoutMs: 1_000,
    timer: timer.timer,
    get: () => ({ kind: "ok", approval: approval() }),
  });
  h.open();
  const pending = h.roundTrip.decide("approve");
  await waitFor(timer.armed);
  timer.fire();
  const outcome = await pending;
  assert.equal(outcome.kind, "failed");
  if (outcome.kind === "failed") assert.equal(outcome.message, "ack_timeout");
  assert.equal(h.roundTrip.view()?.phase, "pending");
  assert.ok(h.logs.some((entry) => entry.event === "approval_ack_timeout"));
});

test("an ack that disagrees reconciles to the server state", async () => {
  const h = createHarness({
    ackOnOk: false,
    get: () => ({ kind: "ok", approval: approval({ status: "refused" }) }),
  });
  h.open();
  h.tracker.handle({
    id: "evt_other",
    type: "approval.decided",
    approvalId: "apr_1",
    status: "refused",
    receivedAt: 0,
  });
  const outcome = await h.roundTrip.decide("approve");
  assert.equal(outcome.kind, "already_decided");
  assert.equal(h.roundTrip.view()?.approval.status, "refused");
});

test("the optimistic phases are emitted before the ack", async () => {
  const h = createHarness();
  h.open();
  const phases: string[] = [];
  h.roundTrip.subscribe((state) => phases.push(state.phase));
  await h.roundTrip.decide("approve");
  assert.deepEqual(phases, ["step_up", "submitting", "awaiting_ack", "acked"]);
});

test("deciding an already decided approval sends nothing", async () => {
  const h = createHarness();
  h.open({ status: "approved" });
  const outcome = await h.roundTrip.decide("approve");
  assert.equal(outcome.kind, "already_decided");
  assert.equal(h.requests.length, 0);
  assert.equal(h.biometricCalls(), 0);
});

test("deciding a cancelled approval sends nothing and goes terminal", async () => {
  const h = createHarness();
  h.open({ status: "cancelled" });
  const outcome = await h.roundTrip.decide("approve");
  assert.equal(outcome.kind, "already_decided");
  assert.equal(h.requests.length, 0);
  assert.equal(h.biometricCalls(), 0);
  const state = h.roundTrip.view();
  assert.equal(state?.phase, "cancelled");
  assert.match(state?.message ?? "", /cancelled\. Nothing was decided/);
});

test("a 409 that reveals a cancelled record is terminal and offers no retry", async () => {
  const h = createHarness({
    decide: () => ({ kind: "conflict", message: "Approval was cancelled" }),
    get: () => ({ kind: "ok", approval: approval({ status: "cancelled" }) }),
  });
  h.open();
  const outcome = await h.roundTrip.decide("approve");
  assert.equal(outcome.kind, "already_decided");
  const state = h.roundTrip.view();
  assert.equal(state?.phase, "cancelled");
  assert.equal(state?.approval.status, "cancelled");
});

test("a 200 whose record is already cancelled never waits for an ack", async () => {
  const h = createHarness({
    ackOnOk: false,
    decide: () => ({ kind: "ok", approval: approval({ status: "cancelled" }) }),
  });
  h.open();
  const outcome = await h.roundTrip.decide("deny");
  assert.equal(outcome.kind, "already_decided");
  assert.equal(h.roundTrip.view()?.phase, "cancelled");
});

test("outbox replay of a cancelled record drops the item and reports it", async () => {
  let online = false;
  const h = createHarness({
    decide: () => (online ? { kind: "ok", approval: approval({ status: "cancelled" }) } : { kind: "offline" }),
  });
  h.open();
  assert.equal((await h.roundTrip.decide("approve")).kind, "queued");
  online = true;
  const report = await h.roundTrip.drainOutbox();
  assert.equal(report.cancelled, 1);
  assert.equal(report.sent, 0);
  assert.equal(h.roundTrip.view()?.phase, "cancelled");
  assert.equal((await h.roundTrip.view())?.approval.status, "cancelled");
});
