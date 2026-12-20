import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalAckTracker, SseFrameParser, defaultAckTimer } from "./sse.ts";
import type { AckTimer, ApprovalStreamEvent } from "./sse.ts";

const PAYLOAD = {
  id: "evt_1",
  workspaceId: "ws_1",
  type: "approval.decided",
  payload: { id: "apr_1", status: "approved" },
  createdAt: "2026-12-19T00:00:00.000Z",
};

function frame(data: unknown = PAYLOAD, id = "evt_1", eventName = "dirgha"): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\nid: ${id}\n\n`;
}

function event(id: string, status: ApprovalStreamEvent["status"], approvalId = "apr_1"): ApprovalStreamEvent {
  const result: ApprovalStreamEvent = { id, type: "approval.decided", receivedAt: 0 };
  if (status !== undefined) result.status = status;
  if (approvalId !== "") result.approvalId = approvalId;
  return result;
}

function manualTimer(): { timer: AckTimer; fire: () => void; cancelled: () => boolean } {
  let callback: (() => void) | undefined;
  let cancelled = false;
  return {
    timer: (cb) => {
      callback = cb;
      return () => {
        cancelled = true;
      };
    },
    fire: () => {
      if (!cancelled) callback?.();
    },
    cancelled: () => cancelled,
  };
}

test("parses one complete SSE frame into an approval event", () => {
  const events = new SseFrameParser().push(frame());
  assert.equal(events.length, 1);
  assert.equal(events[0]?.id, "evt_1");
  assert.equal(events[0]?.type, "approval.decided");
  assert.equal(events[0]?.approvalId, "apr_1");
  assert.equal(events[0]?.status, "approved");
});

test("buffers a frame split across chunks", () => {
  const parser = new SseFrameParser();
  const raw = frame();
  const cut = Math.floor(raw.length / 2);
  assert.deepEqual(parser.push(raw.slice(0, cut)), []);
  const events = parser.push(raw.slice(cut));
  assert.equal(events.length, 1);
  assert.equal(events[0]?.approvalId, "apr_1");
});

test("handles CRLF frames, multiple events per chunk and comment pings", () => {
  const parser = new SseFrameParser();
  const crlf = frame().replace(/\n/g, "\r\n");
  const second = frame({ ...PAYLOAD, id: "evt_2", payload: { id: "apr_2", status: "refused" } }, "evt_2");
  const events = parser.push(`: ping\n\n${crlf}${second}`);
  assert.deepEqual(
    events.map((e) => [e.id, e.approvalId, e.status]),
    [
      ["evt_1", "apr_1", "approved"],
      ["evt_2", "apr_2", "refused"],
    ],
  );
});

test("ignores malformed data and non-JSON frames", () => {
  const parser = new SseFrameParser();
  assert.deepEqual(parser.push("event: dirgha\ndata: not-json\n\n"), []);
  assert.deepEqual(parser.push("event: dirgha\n\n"), []);
});

test("falls back to the payload id when the id field is absent", () => {
  const raw = `event: dirgha\ndata: ${JSON.stringify(PAYLOAD)}\n\n`;
  const events = new SseFrameParser().push(raw);
  assert.equal(events[0]?.id, "evt_1");
});

test("tracker de-duplicates an event id after a reconnect replay", () => {
  const tracker = new ApprovalAckTracker();
  assert.ok(tracker.handle(event("evt_1", "approved")));
  assert.equal(tracker.handle(event("evt_1", "approved")), undefined);
  assert.equal(tracker.hasSeen("evt_1"), true);
});

test("tracker resolves a waiter when the decision ack arrives", async () => {
  const tracker = new ApprovalAckTracker();
  const waiting = tracker.wait("apr_1");
  tracker.handle(event("evt_1", "approved"));
  assert.deepEqual(await waiting, {
    kind: "acked",
    approvalId: "apr_1",
    status: "approved",
    eventId: "evt_1",
  });
});

test("an ack that arrived before the wait is returned immediately", async () => {
  const tracker = new ApprovalAckTracker();
  tracker.handle(event("evt_1", "refused"));
  assert.equal(tracker.outcomeFor("apr_1")?.kind, "acked");
  assert.deepEqual(await tracker.wait("apr_1"), {
    kind: "acked",
    approvalId: "apr_1",
    status: "refused",
    eventId: "evt_1",
  });
});

test("expired events resolve as expired", async () => {
  const tracker = new ApprovalAckTracker();
  const waiting = tracker.wait("apr_1");
  tracker.handle(event("evt_9", "expired"));
  assert.deepEqual(await waiting, { kind: "expired", approvalId: "apr_1", eventId: "evt_9" });
});

test("an event for another approval does not resolve this waiter", async () => {
  const tracker = new ApprovalAckTracker();
  const waiting = tracker.wait("apr_1", { timeoutMs: 10 });
  tracker.handle(event("evt_2", "approved", "apr_2"));
  const outcome = await waiting;
  assert.equal(outcome.kind, "timeout");
});

test("waiter times out through the injected timer", async () => {
  const clock = manualTimer();
  const tracker = new ApprovalAckTracker({ timer: clock.timer });
  const waiting = tracker.wait("apr_1", { timeoutMs: 5_000 });
  clock.fire();
  assert.deepEqual(await waiting, { kind: "timeout" });
});

test("a resolved waiter cancels its timer", async () => {
  const clock = manualTimer();
  const tracker = new ApprovalAckTracker({ timer: clock.timer });
  const waiting = tracker.wait("apr_1", { timeoutMs: 5_000 });
  tracker.handle(event("evt_1", "approved"));
  await waiting;
  assert.equal(clock.cancelled(), true);
});

test("handleChunk keeps parser state across chunks", () => {
  const parser = new SseFrameParser();
  const tracker = new ApprovalAckTracker();
  const raw = frame();
  const cut = raw.indexOf('"apr_1"') + 2;
  assert.deepEqual(tracker.handleChunk(raw.slice(0, cut), 0, parser), []);
  const outcomes = tracker.handleChunk(raw.slice(cut), 0, parser);
  assert.equal(outcomes.length, 1);
  assert.equal(tracker.outcomeFor("apr_1")?.kind, "acked");
});

test("default timer cancels cleanly", () => {
  const cancel = defaultAckTimer(() => {
    throw new Error("must not fire");
  }, 60_000);
  cancel();
});
