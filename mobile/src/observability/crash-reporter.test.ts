import test from "node:test";
import assert from "node:assert/strict";
import { BoundedBreadcrumbs } from "./breadcrumbs.ts";
import {
  CrashReporter,
  MemoryCrashSink,
  UnavailableCrashSink,
} from "./crash-reporter.ts";
import type { CrashEvent, CrashSink } from "./crash-reporter.ts";

function reporter(
  overrides: Partial<ConstructorParameters<typeof CrashReporter>[0]> = {},
): CrashReporter {
  return new CrashReporter({
    sink: new MemoryCrashSink(),
    consent: "granted",
    now: () => 1_000,
    ...overrides,
  });
}

test("consent is required: unknown or denied sends nothing", () => {
  for (const consent of ["unknown", "denied"] as const) {
    const sink = new MemoryCrashSink();
    const reporterWithConsent = reporter({ sink, consent });
    assert.equal(reporterWithConsent.status.state, "disabled");
    assert.equal(reporterWithConsent.status.reason, `consent-${consent}`);
    assert.equal(reporterWithConsent.captureError(new Error("boom")), false);
    assert.equal(sink.events.length, 0);
  }
});

test("granting consent later activates the reporter", () => {
  const sink = new MemoryCrashSink();
  const instance = reporter({ sink, consent: "denied" });
  instance.setConsent("granted");
  assert.equal(instance.status.state, "active");
  assert.equal(instance.captureMessage("hello"), true);
  assert.equal(sink.events.length, 1);
});

test("an unavailable sink is reported honestly and never fakes delivery", async () => {
  const sink = new UnavailableCrashSink();
  const instance = reporter({ sink });
  assert.equal(sink.available, false);
  assert.equal(instance.status.state, "disabled");
  assert.equal(instance.status.reason, "sink-unavailable");
  assert.equal(instance.captureError(new Error("boom")), false);
  assert.equal(await instance.flush(), false);
});

test("captures a redacted error with context and breadcrumbs", () => {
  const sink = new MemoryCrashSink();
  const breadcrumbs = new BoundedBreadcrumbs({ max: 2 });
  const instance = reporter({
    sink,
    breadcrumbs,
    release: "2.0.4",
    environment: "production",
  });
  breadcrumbs.add({ category: "nav", message: "opened approvals" });
  breadcrumbs.add({ category: "push", message: "delivered" });
  breadcrumbs.add({ category: "push", message: "acked" });

  const error = new Error("decide failed for alice@example.com");
  assert.equal(
    instance.captureError(error, { endpoint: "/approvals", token: "abc123" }),
    true,
  );

  const [event] = sink.events;
  assert.equal(event.kind, "error");
  assert.equal(event.severity, "error");
  assert.equal(event.message, "decide failed for [REDACTED]");
  assert.equal(event.release, "2.0.4");
  assert.equal(event.environment, "production");
  assert.deepEqual(event.context, {
    endpoint: "/approvals",
    token: "[REDACTED]",
  });
  assert.deepEqual(
    event.breadcrumbs.map((crumb) => crumb.message),
    ["delivered", "acked"],
  );
  assert.ok(event.stack.length > 0);
  assert.ok(event.stack.every((frame) => typeof frame === "string"));
});

test("bounds stack frames", () => {
  const sink = new MemoryCrashSink();
  const instance = reporter({ sink, maxStackFrames: 2 });
  const error = new Error("deep");
  error.stack = ["Error: deep", "at a", "at b", "at c", "at d"].join("\n");
  instance.captureError(error);
  assert.equal(sink.events[0].stack.length, 2);
});

test("the event budget is bounded and reported", () => {
  const sink = new MemoryCrashSink();
  const instance = reporter({ sink, maxEvents: 2 });
  assert.equal(instance.captureMessage("one"), true);
  assert.equal(instance.captureMessage("two"), true);
  assert.equal(instance.captureMessage("three"), false);
  assert.equal(sink.events.length, 2);
  assert.equal(instance.status.state, "budget-exhausted");
  const trail = instance.breadcrumbs.snapshot();
  assert.ok(
    trail.some((crumb) => crumb.message.includes("event budget exhausted")),
  );
});

test("a throwing sink never breaks the app", () => {
  const throwing: CrashSink = {
    name: "throwing",
    available: true,
    send() {
      throw new Error("transport down");
    },
  };
  const instance = reporter({ sink: throwing });
  assert.equal(instance.captureError(new Error("boom")), false);
});

test("a rejecting sink is swallowed", async () => {
  const rejecting: CrashSink = {
    name: "rejecting",
    available: true,
    async send() {
      throw new Error("transport down");
    },
  };
  const instance = reporter({ sink: rejecting });
  assert.equal(instance.captureMessage("boom"), true);
  await Promise.resolve();
});

test("flush delegates to the sink and reports failure honestly", async () => {
  const ok = reporter();
  assert.equal(await ok.flush(), true);

  const noFlush: CrashSink = { name: "no-flush", available: true, send() {} };
  assert.equal(await reporter({ sink: noFlush }).flush(), false);

  const failing: CrashSink = {
    name: "failing",
    available: true,
    send() {},
    async flush() {
      return false;
    },
  };
  assert.equal(await reporter({ sink: failing }).flush(), false);
});

test("non-Error throws are captured as redacted data", () => {
  const sink = new MemoryCrashSink();
  const instance = reporter({ sink });
  instance.captureError({ reason: "bad", email: "a@b.co" });
  const [event] = sink.events;
  assert.equal(event.name, "NonError");
  assert.ok(!event.message.includes("a@b.co"));

  instance.captureError("plain string failure");
  assert.equal(sink.events[1].message, "plain string failure");
});

test("events carry no session or user identifiers", () => {
  const sink = new MemoryCrashSink();
  const instance = reporter({ sink });
  instance.captureError(new Error("boom"), { userId: "u_1", deviceId: "d_1" });
  const event = sink.events[0] as CrashEvent & Record<string, unknown>;
  assert.equal(event.userId, undefined);
  assert.equal(event.sessionId, undefined);
  assert.deepEqual(event.context, {
    userId: "[REDACTED]",
    deviceId: "[REDACTED]",
  });
});
