import test from "node:test";
import assert from "node:assert/strict";
import {
  ACTIVATION_STAGES,
  ActivationFunnel,
  isOpaqueSessionId,
} from "./funnel.ts";

test("counts each session once per stage, in order", () => {
  const funnel = new ActivationFunnel();
  assert.equal(funnel.record({ stage: "install", sessionId: "s1" }), true);
  assert.equal(funnel.record({ stage: "install", sessionId: "s1" }), false);
  assert.equal(funnel.record({ stage: "first_open", sessionId: "s1" }), true);
  // Out of order: a session that reached first_open cannot go back to install.
  assert.equal(funnel.record({ stage: "install", sessionId: "s1" }), false);

  const snapshot = funnel.snapshot();
  assert.equal(snapshot.totalSessions, 1);
  assert.equal(snapshot.steps[0].sessions, 1);
  assert.equal(snapshot.steps[1].sessions, 1);
  assert.equal(snapshot.steps[2].sessions, 0);
});

test("rejects unknown stages and anything that looks like PII", () => {
  const funnel = new ActivationFunnel();
  assert.equal(funnel.record({ stage: "not_a_stage", sessionId: "s1" }), false);
  assert.equal(
    funnel.record({ stage: "install", sessionId: "alice@example.com" }),
    false,
  );
  assert.equal(
    funnel.record({ stage: "install", sessionId: "+1 415 555 0100" }),
    false,
  );
  assert.equal(funnel.record({ stage: "install", sessionId: "   " }), false);
  assert.equal(
    funnel.record({ stage: "install", sessionId: "x".repeat(200) }),
    false,
  );
  assert.equal(funnel.snapshot().totalSessions, 0);
});

test("opaque session id validation", () => {
  assert.equal(isOpaqueSessionId("anon_7f3a9c"), true);
  assert.equal(isOpaqueSessionId("550e8400-e29b-41d4-a716-446655440000"), true);
  assert.equal(isOpaqueSessionId("bob@example.com"), false);
  assert.equal(isOpaqueSessionId("4155550100"), false);
  assert.equal(isOpaqueSessionId(""), false);
});

test("computes conversion and drop-off between stages", () => {
  const funnel = new ActivationFunnel();
  funnel.recordMany([
    { stage: "install", sessionId: "s1" },
    { stage: "install", sessionId: "s2" },
    { stage: "install", sessionId: "s3" },
    { stage: "install", sessionId: "s4" },
    { stage: "first_open", sessionId: "s2" },
    { stage: "first_open", sessionId: "s3" },
    { stage: "sign_in", sessionId: "s3" },
  ]);

  const { steps, totalSessions } = funnel.snapshot();
  assert.equal(totalSessions, 4);
  assert.deepEqual(
    steps.slice(0, 3).map((step) => step.stage),
    ACTIVATION_STAGES.slice(0, 3),
  );
  assert.deepEqual(
    steps.slice(0, 3).map((step) => step.sessions),
    [4, 2, 1],
  );
  assert.deepEqual(
    steps.slice(0, 3).map((step) => step.conversionFromStart),
    [1, 0.5, 0.25],
  );
  assert.deepEqual(
    steps.slice(0, 3).map((step) => step.conversionFromPrevious),
    [1, 0.5, 0.5],
  );
  assert.deepEqual(
    steps.slice(0, 3).map((step) => step.dropOffFromPrevious),
    [0, 2, 1],
  );
});

test("bounds distinct sessions", () => {
  const funnel = new ActivationFunnel({ maxSessions: 2 });
  assert.equal(funnel.record({ stage: "install", sessionId: "a" }), true);
  assert.equal(funnel.record({ stage: "install", sessionId: "b" }), true);
  assert.equal(funnel.record({ stage: "install", sessionId: "c" }), false);
  // Existing sessions keep flowing.
  assert.equal(funnel.record({ stage: "first_open", sessionId: "a" }), true);
  assert.equal(funnel.snapshot().totalSessions, 2);
});

test("snapshots carry counters only, never session ids", () => {
  const funnel = new ActivationFunnel();
  funnel.record({ stage: "install", sessionId: "secret-session" });
  const json = JSON.stringify(funnel.snapshot());
  assert.ok(!json.includes("secret-session"));
});

test("empty funnel and reset are honest", () => {
  const funnel = new ActivationFunnel();
  const empty = funnel.snapshot();
  assert.equal(empty.totalSessions, 0);
  assert.equal(empty.steps[0].conversionFromStart, 0);

  funnel.record({ stage: "install", sessionId: "s1" });
  funnel.reset();
  assert.equal(funnel.snapshot().totalSessions, 0);
});
