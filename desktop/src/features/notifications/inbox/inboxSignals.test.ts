import { describe, expect, it } from "vitest";

import type { Approval, Event, JsonValue, Thread } from "../../../generated/app-server";
import {
  approvalEntry,
  MAX_CENTER_ENTRIES,
  notificationCenterReducer,
  type NotificationEntry,
} from "../notificationCenter.logic";
import { DEFAULT_NOTIFICATION_PREFS, type NotificationPrefs } from "../prefs";
import {
  eventToInboxEntry,
  safeRelativeArtifactPath,
  sanitizeRunErrorCode,
} from "./inboxSignals";
import {
  createInboxSignalSubscriber,
  MAX_INBOX_SIGNAL_DEDUPE,
  subscribeToInboxSignals,
} from "./inboxSignalsSubscriber";

const NOW = new Date(2026, 11, 19, 12, 0).getTime();

function prefs(patch: Partial<NotificationPrefs> = {}): NotificationPrefs {
  return { ...DEFAULT_NOTIFICATION_PREFS, ...patch };
}

function turnEvent(
  type: "turn.completed" | "turn.failed" = "turn.completed",
  turn: Record<string, unknown> = {},
  eventOverrides: Partial<Event> = {},
): Event {
  return {
    eventId: `event-${String(turn.id ?? "turn-1")}`,
    sequence: 1,
    type,
    threadId: "thread-a",
    turnId: String(turn.id ?? "turn-1"),
    itemId: null,
    timestamp: "2026-12-19T12:00:00Z",
    payload: {
      turn: {
        id: "turn-1",
        threadId: "thread-a",
        ordinal: 1,
        prompt: "do not leak this prompt",
        status: "completed",
        stopReason: "completed",
        errorCode: null,
        errorMessage: null,
        startedAt: "2026-12-19T11:59:00Z",
        completedAt: "2026-12-19T12:00:00Z",
        ...turn,
      } as unknown as JsonValue,
    },
    ...eventOverrides,
  };
}

function artifactEvent(turnId: string, storagePath: string): Event {
  return {
    eventId: `event-artifact-${turnId}`,
    sequence: 2,
    type: "artifact.created",
    threadId: "thread-a",
    turnId,
    itemId: null,
    timestamp: "2026-12-19T12:00:00Z",
    payload: {
      artifact: {
        id: `artifact-${turnId}`,
        threadId: "thread-a",
        turnId,
        workflowRunId: null,
        kind: "report",
        name: "report.md",
        mediaType: "text/markdown",
        storagePath,
        byteSize: 12,
        metadata: {},
        createdAt: "2026-12-19T12:00:00Z",
      } as unknown as JsonValue,
    },
  };
}

describe("run outcome mapping", () => {
  it("maps a completed turn to a generic runFinished entry with its session and artifact", () => {
    const entry = eventToInboxEntry(turnEvent("turn.completed", { id: "turn-9" }), {
      prefs: prefs(),
      now: NOW,
      artifacts: [
        { threadId: "thread-a", turnId: "turn-9", storagePath: "runs/turn-9/report.md" },
      ],
    });
    expect(entry).toEqual({
      id: "run:turn-9",
      category: "runFinished",
      title: "Run finished",
      body: "The run finished successfully.",
      target: {
        threadId: "thread-a",
        turnId: "turn-9",
        filePath: "runs/turn-9/report.md",
      },
      createdAt: NOW,
      read: false,
    });
    expect(JSON.stringify(entry)).not.toContain("do not leak this prompt");
  });

  it("maps a failed turn with only its sanitized error code, never raw error text", () => {
    const entry = eventToInboxEntry(
      turnEvent("turn.completed", {
        id: "turn-fail",
        status: "failed",
        errorCode: "MODEL_AUTH_FAILED",
        errorMessage: "upstream rejected key sk-live-secret-123",
      }),
      { prefs: prefs(), now: NOW },
    );
    expect(entry).toMatchObject({
      id: "run:turn-fail",
      category: "error",
      title: "Run failed",
      body: "The run failed with code MODEL_AUTH_FAILED.",
      target: { threadId: "thread-a", turnId: "turn-fail" },
    });
    const text = JSON.stringify(entry);
    expect(text).not.toContain("sk-live-secret-123");
    expect(text).not.toContain("upstream rejected");
    expect(text).not.toContain("do not leak this prompt");
  });

  it("fails closed on unsafe error codes and artifact paths", () => {
    expect(sanitizeRunErrorCode("Bearer sk-secret/123")).toBe("UNKNOWN_ERROR");
    expect(sanitizeRunErrorCode("x".repeat(80))).toBe("UNKNOWN_ERROR");
    expect(sanitizeRunErrorCode(null)).toBe("UNKNOWN_ERROR");
    expect(safeRelativeArtifactPath("/etc/passwd")).toBeUndefined();
    expect(safeRelativeArtifactPath("https://example.com/x")).toBeUndefined();
    expect(safeRelativeArtifactPath("../escape.txt")).toBeUndefined();
    expect(safeRelativeArtifactPath("runs/report.md")).toBe("runs/report.md");
    const failed = eventToInboxEntry(
      turnEvent("turn.failed", { id: "turn-bad", status: "failed", errorCode: "bad code with secrets" }),
      { prefs: prefs(), now: NOW },
    );
    expect(failed?.body).toBe("The run failed with code UNKNOWN_ERROR.");
  });

  it("keeps the existing approval mapping intact", () => {
    const approval: Approval = {
      id: "apr-1",
      threadId: "thread-a",
      turnId: "turn-1",
      itemId: "item-1",
      category: "command",
      status: "pending",
      request: { toolName: "bash" },
      decision: null,
      requestedAt: "2026-12-19T11:00:00Z",
      resolvedAt: null,
    };
    const thread = { id: "thread-a", title: "Alpha" } as Thread;
    const entry = approvalEntry(approval, thread, NOW);
    expect(entry).toMatchObject({
      id: "approval:apr-1",
      category: "approval",
      target: {
        threadId: "thread-a",
        approvalId: "apr-1",
        turnId: "turn-1",
        itemId: "item-1",
      },
    });
  });

  it("does not create entries when the matching category pref is off", () => {
    const done = turnEvent("turn.completed", { id: "turn-ok" });
    const failed = turnEvent("turn.completed", {
      id: "turn-err",
      status: "failed",
      errorCode: "E_FAIL",
    });
    expect(eventToInboxEntry(done, { prefs: prefs({ taskComplete: false }), now: NOW })).toBeNull();
    expect(eventToInboxEntry(done, { prefs: prefs({ errors: false }), now: NOW })).not.toBeNull();
    expect(eventToInboxEntry(failed, { prefs: prefs({ errors: false }), now: NOW })).toBeNull();
    expect(eventToInboxEntry(failed, { prefs: prefs({ taskComplete: false }), now: NOW })).not.toBeNull();
  });

  it("returns null for non-outcome and non-terminal events", () => {
    expect(
      eventToInboxEntry({ ...turnEvent(), type: "item.created" }, {
        prefs: prefs(),
        now: NOW,
      }),
    ).toBeNull();
    expect(
      eventToInboxEntry(turnEvent("turn.completed", { status: "running" }), {
        prefs: prefs(),
        now: NOW,
      }),
    ).toBeNull();
  });
});

describe("inbox signal subscriber", () => {
  function subscriber(overrides: Partial<Parameters<typeof createInboxSignalSubscriber>[0]> = {}) {
    const recorded: NotificationEntry[] = [];
    const value = createInboxSignalSubscriber({
      record: (entry) => recorded.push(entry),
      loadPrefs: () => prefs(),
      now: () => NOW,
      ...overrides,
    });
    return { value, recorded };
  }

  it("dedupes repeat deliveries for one run outcome", () => {
    const s = subscriber();
    const event = turnEvent("turn.completed", { id: "turn-dedupe" });
    expect(s.value.handleEvent(event)?.id).toBe("run:turn-dedupe");
    expect(s.value.handleEvent(event)).toBeNull();
    expect(s.value.handleEvent({ ...event, eventId: "event-redelivered" })).toBeNull();
    expect(s.recorded).toHaveLength(1);
    expect(s.value.seenCount()).toBe(1);
  });

  it("uses artifacts seen on the event stream for deep links", () => {
    const s = subscriber();
    s.value.handleEvent(artifactEvent("turn-art", "runs/turn-art/out.md"));
    const entry = s.value.handleEvent(turnEvent("turn.completed", { id: "turn-art" }));
    expect(entry?.target?.filePath).toBe("runs/turn-art/out.md");
  });

  it("respects preference opt-outs at delivery time", () => {
    const s = subscriber({ loadPrefs: () => prefs({ taskComplete: false }) });
    expect(s.value.handleEvent(turnEvent("turn.completed", { id: "turn-off" }))).toBeNull();
    expect(s.recorded).toHaveLength(0);
  });

  it("wires through a subscription and unsubscribes cleanly", () => {
    const s = subscriber();
    const handlers: Array<(event: Event) => void> = [];
    const stop = subscribeToInboxSignals((fn) => {
      handlers.push(fn);
      return () => {
        handlers.length = 0;
      };
    }, s.value);
    handlers[0]?.(turnEvent("turn.completed", { id: "turn-sub" }));
    expect(s.recorded).toHaveLength(1);
    stop();
    handlers[0]?.(turnEvent("turn.completed", { id: "turn-after" }));
    expect(s.recorded).toHaveLength(1);
  });

  it("keeps entries within the bounded store and the dedupe set bounded", () => {
    let state = { entries: [] as NotificationEntry[] };
    let recorded = 0;
    const s = subscriber({
      record: (entry) => {
        recorded += 1;
        state = notificationCenterReducer(state, { type: "add", entry });
      },
    });
    for (let index = 0; index < 250; index += 1) {
      s.value.handleEvent(
        turnEvent("turn.completed", { id: `turn-${index}` }, { eventId: `event-${index}` }),
      );
    }
    expect(state.entries.length).toBeLessThanOrEqual(MAX_CENTER_ENTRIES);
    expect(state.entries).toHaveLength(MAX_CENTER_ENTRIES);
    expect(new Set(state.entries.map((entry) => entry.id)).size).toBe(
      state.entries.length,
    );
    expect(s.value.seenCount()).toBe(MAX_INBOX_SIGNAL_DEDUPE);
    // A recent outcome is still deduped while its id is remembered.
    expect(
      s.value.handleEvent(turnEvent("turn.completed", { id: "turn-249" })),
    ).toBeNull();
    expect(recorded).toBe(250);
  });
});
