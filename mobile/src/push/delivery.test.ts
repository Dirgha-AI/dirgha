import assert from "node:assert/strict";
import { test } from "node:test";
import { createPushDelivery, deliveryStateFor } from "./delivery.ts";
import { createMemoryPushInbox } from "./inbox.ts";
import { buildPushPayload } from "./redaction.ts";
import type { PushLogEntry } from "./types.ts";

function setup() {
  const inbox = createMemoryPushInbox({
    now: () => new Date("2026-12-19T12:00:00.000Z"),
    idFactory: (() => {
      let n = 0;
      return () => `inbox_${++n}`;
    })(),
  });
  const navigated: string[] = [];
  const logs: PushLogEntry[] = [];
  const delivery = createPushDelivery({
    inbox,
    navigate: (deepLink) => navigated.push(deepLink),
    logger: (entry) => logs.push(entry),
  });
  return { inbox, navigated, logs, delivery };
}

test("foreground delivery mirrors into inbox without navigating", () => {
  const { inbox, navigated, delivery } = setup();
  const payload = buildPushPayload({ kind: "run", ids: { runId: "run_1" } });
  const outcome = delivery.onNotificationReceived({ data: { ...payload } });
  assert.equal(outcome.handled, true);
  assert.equal(outcome.state, "foreground");
  assert.equal(outcome.navigated, false);
  assert.equal(outcome.route, "/runs/run_1");
  assert.deepEqual(navigated, []);
  const items = inbox.list();
  assert.equal(items.length, 1);
  assert.equal(items[0]?.deliveryState, "foreground");
  assert.equal(items[0]?.deepLink, "/runs/run_1");
  assert.equal(inbox.unreadCount(), 1);
});

test("background tap navigates to the approval deep link and marks the inbox item read", () => {
  const { inbox, navigated, delivery } = setup();
  const payload = buildPushPayload({ kind: "approval", ids: { approvalId: "apr_7" } });
  const outcome = delivery.onActionPerformed(
    { actionId: "tap", notification: { data: { ...payload } } },
    { coldStart: false },
  );
  assert.equal(outcome.handled, true);
  assert.equal(outcome.state, "background");
  assert.equal(outcome.navigated, true);
  assert.equal(outcome.route, "/approvals/apr_7");
  assert.deepEqual(navigated, ["/approvals/apr_7"]);
  const item = inbox.list()[0];
  assert.equal(item?.deliveryState, "background");
  assert.equal(item?.read, true);
  assert.equal(inbox.unreadCount(), 0);
});

test("killed cold-start tap is classified as killed and routes to the run", () => {
  const { navigated, delivery } = setup();
  const payload = buildPushPayload({ kind: "run", ids: { runId: "run_9" } });
  const outcome = delivery.onActionPerformed(
    { actionId: "tap", notification: { data: { ...payload } } },
    { coldStart: true },
  );
  assert.equal(outcome.state, "killed");
  assert.equal(outcome.route, "/runs/run_9");
  assert.deepEqual(navigated, ["/runs/run_9"]);

  assert.equal(deliveryStateFor({ appActive: true, coldStart: true }), "foreground");
  assert.equal(deliveryStateFor({ appActive: false, coldStart: true }), "killed");
  assert.equal(deliveryStateFor({ appActive: false, coldStart: false }), "background");
});

test("invalid or tampered payloads are ignored, never navigated", () => {
  const { inbox, navigated, logs, delivery } = setup();
  const payload = buildPushPayload({ kind: "approval", ids: { approvalId: "apr_7" } });
  const tampered = { ...payload, deepLink: "https://evil.example/steal" };
  const received = delivery.onNotificationReceived({ data: tampered });
  assert.equal(received.handled, false);
  assert.equal(received.reason, "invalid_payload");
  const tapped = delivery.onActionPerformed(
    { actionId: "tap", notification: { data: tampered } },
    { coldStart: true },
  );
  assert.equal(tapped.handled, false);
  assert.equal(tapped.state, "killed");
  assert.deepEqual(navigated, []);
  assert.equal(inbox.list().length, 0);
  assert.ok(logs.some((entry) => entry.event === "push_payload_rejected"));
});

test("sensitive fields in an incoming payload never reach inbox or logs", () => {
  const { inbox, logs, delivery } = setup();
  const payload = buildPushPayload({ kind: "approval", ids: { approvalId: "apr_7" } });
  delivery.onNotificationReceived({
    data: { ...payload, prompt: "secret prompt", diff: "+secret diff", phi: "secret phi" },
  });
  const inboxText = JSON.stringify(inbox.list());
  const logText = JSON.stringify(logs);
  for (const secret of ["secret prompt", "secret diff", "secret phi"]) {
    assert.equal(inboxText.includes(secret), false);
    assert.equal(logText.includes(secret), false);
  }
});
