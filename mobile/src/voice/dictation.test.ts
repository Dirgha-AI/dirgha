import { describe, expect, it } from "vitest";
import {
  createDictationController,
  insertTranscript,
  type DictationPhase,
  type DictationState,
} from "./dictation";
import type {
  SpeechAdapter,
  SpeechPermissionState,
  SpeechPermissionStatus,
  SpeechSession,
  SpeechSessionHandlers,
  SpeechStartOptions,
} from "./adapter";

class FakeSession implements SpeechSession {
  mode = "unknown" as const;
  stopCalls = 0;
  cancelCalls = 0;
  handlers: SpeechSessionHandlers;

  constructor(handlers: SpeechSessionHandlers) {
    this.handlers = handlers;
  }
  async stop() {
    this.stopCalls += 1;
  }
  async cancel() {
    this.cancelCalls += 1;
  }
  partial(text: string) {
    this.handlers.onResult({ transcript: text, isFinal: false });
  }
  final(text: string) {
    this.handlers.onResult({ transcript: text, isFinal: true });
  }
  end() {
    this.handlers.onEnd();
  }
  fail(code: "not-allowed" | "network" | "unknown", message = "boom") {
    this.handlers.onError({ code, message });
  }
}

class FakeAdapter implements SpeechAdapter {
  kind = "native" as const;
  available = true;
  reason?: string;
  permission: SpeechPermissionState = "granted";
  requested: SpeechPermissionState | null = null;
  startError: Error | null = null;
  checkCalls = 0;
  requestCalls = 0;
  startCalls = 0;
  sessions: FakeSession[] = [];
  startGate: Promise<void> | null = null;

  async checkPermission(): Promise<SpeechPermissionStatus> {
    this.checkCalls += 1;
    return { state: this.permission };
  }
  async requestPermission(): Promise<SpeechPermissionStatus> {
    this.requestCalls += 1;
    return { state: this.requested ?? this.permission };
  }
  async start(handlers: SpeechSessionHandlers, _options?: SpeechStartOptions) {
    this.startCalls += 1;
    if (this.startGate) await this.startGate;
    if (this.startError) throw this.startError;
    const session = new FakeSession(handlers);
    this.sessions.push(session);
    return session;
  }
}

function setup(adapter = new FakeAdapter(), isOnline = () => true) {
  const inserted: string[] = [];
  const states: DictationState[] = [];
  const controller = createDictationController({
    adapter,
    isOnline,
    onTranscript: (text) => inserted.push(text),
    onStateChange: (state) => states.push(state),
  });
  return {
    adapter,
    controller,
    inserted,
    states,
    phases: () => states.map((state) => state.phase),
  };
}

describe("dictation controller", () => {
  it("starts with granted permission, streams partials and inserts on release", async () => {
    const { adapter, controller, inserted, phases } = setup();
    await controller.press();
    expect(adapter.checkCalls).toBe(1);
    expect(adapter.startCalls).toBe(1);
    expect(controller.getState().phase).toBe("listening");
    expect(controller.getState().holding).toBe(true);

    adapter.sessions[0]?.partial("hello wor");
    expect(controller.getState().transcript).toBe("hello wor");
    expect(inserted).toEqual([]); // partials never reach the composer

    await controller.release();
    expect(adapter.sessions[0]?.stopCalls).toBe(1);
    expect(inserted).toEqual(["hello wor"]);
    expect(controller.getState().phase).toBe("idle");
    expect(controller.getState().holding).toBe(false);
    expect(phases()).toContain("requesting-permission");
  });

  it("inserts a final transcript exactly once", async () => {
    const { adapter, controller, inserted } = setup();
    await controller.press();
    adapter.sessions[0]?.final("ship it");
    adapter.sessions[0]?.end();
    await controller.release();
    expect(inserted).toEqual(["ship it"]);
    expect(adapter.sessions[0]?.stopCalls).toBe(0);
  });

  it("falls back to the partial when release ends without a final", async () => {
    const { adapter, controller, inserted } = setup();
    await controller.press();
    adapter.sessions[0]?.partial("half a thought");
    await controller.release();
    expect(inserted).toEqual(["half a thought"]);
  });

  it("does not start when permission is denied", async () => {
    const adapter = new FakeAdapter();
    adapter.permission = "denied";
    const { controller, inserted, phases } = setup(adapter);
    await controller.press();
    expect(adapter.requestCalls).toBe(0);
    expect(adapter.startCalls).toBe(0);
    expect(controller.getState().phase).toBe("denied");
    expect(phases()).not.toContain("listening");
    expect(inserted).toEqual([]);
  });

  it("handles request-then-denied", async () => {
    const adapter = new FakeAdapter();
    adapter.permission = "prompt";
    adapter.requested = "denied";
    const { controller } = setup(adapter);
    await controller.press();
    expect(adapter.requestCalls).toBe(1);
    expect(adapter.startCalls).toBe(0);
    expect(controller.getState().phase).toBe("denied");
  });

  it("starts when the platform only prompts on start", async () => {
    const adapter = new FakeAdapter();
    adapter.permission = "prompt";
    adapter.requested = "prompt";
    const { controller } = setup(adapter);
    await controller.press();
    expect(adapter.startCalls).toBe(1);
    expect(controller.getState().phase).toBe("listening");
  });

  it("stays offline without touching the microphone", async () => {
    const adapter = new FakeAdapter();
    const { controller, inserted, phases } = setup(adapter, () => false);
    await controller.press();
    expect(adapter.checkCalls).toBe(0);
    expect(adapter.startCalls).toBe(0);
    expect(controller.getState().phase).toBe("offline");
    expect(phases()).toEqual(["offline"]);
    expect(inserted).toEqual([]);
    await controller.release(); // no-op
  });

  it("reports unavailable adapters honestly", async () => {
    const adapter = new FakeAdapter();
    adapter.available = false;
    adapter.reason = "No speech plugin.";
    const { controller } = setup(adapter);
    await controller.press();
    expect(controller.getState().phase).toBe("unavailable");
    expect(controller.getState().error).toBe("No speech plugin.");
    expect(adapter.checkCalls).toBe(0);
  });

  it("cancel discards the take without inserting", async () => {
    const { adapter, controller, inserted } = setup();
    await controller.press();
    adapter.sessions[0]?.partial("throw this away");
    await controller.cancel();
    expect(adapter.sessions[0]?.cancelCalls).toBe(1);
    expect(inserted).toEqual([]);
    expect(controller.getState().phase).toBe("idle");
    expect(controller.getState().transcript).toBe("");
  });

  it("cancel while start is in flight cancels the created session", async () => {
    const adapter = new FakeAdapter();
    let openGate: () => void = () => {};
    adapter.startGate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const { controller } = setup(adapter);
    const pressing = controller.press();
    await Promise.resolve();
    await controller.cancel();
    openGate();
    await pressing;
    expect(adapter.sessions[0]?.cancelCalls).toBe(1);
  });

  it("maps a not-allowed start failure to the denied phase", async () => {
    const adapter = new FakeAdapter();
    const denied = new Error("Microphone access was denied.");
    denied.name = "NotAllowedError";
    adapter.startError = denied;
    const { controller } = setup(adapter);
    await controller.press();
    expect(controller.getState().phase).toBe("denied");
    expect(controller.getState().permission).toBe("denied");
  });

  it("maps a network failure to an error state", async () => {
    const { adapter, controller } = setup();
    await controller.press();
    adapter.sessions[0]?.fail("network", "Speech recognition needs a connection.");
    expect(controller.getState().phase).toBe("error");
    expect(controller.getState().error).toContain("connection");
  });

  it("notifies subscribers with the current state immediately", () => {
    const { controller } = setup();
    const seen: DictationPhase[] = [];
    const unsubscribe = controller.subscribe((state) => seen.push(state.phase));
    expect(seen).toEqual(["idle"]);
    unsubscribe();
  });
});

describe("insertTranscript", () => {
  it("appends at the end with a separating space", () => {
    expect(insertTranscript({ value: "say" }, "hello")).toEqual({
      value: "say hello",
      cursor: 9,
    });
  });

  it("does not add a double space", () => {
    expect(insertTranscript({ value: "say " }, "hello")).toEqual({
      value: "say hello",
      cursor: 9,
    });
  });

  it("inserts at the caret in the middle", () => {
    expect(
      insertTranscript({ value: "ab", selectionStart: 1, selectionEnd: 1 }, "X"),
    ).toEqual({ value: "a X b", cursor: 3 });
  });

  it("replaces the selection", () => {
    expect(
      insertTranscript(
        { value: "hello there", selectionStart: 0, selectionEnd: 5 },
        "goodbye",
      ),
    ).toEqual({ value: "goodbye there", cursor: 7 });
  });

  it("keeps empty fields and empty transcripts untouched", () => {
    expect(insertTranscript({ value: "" }, "hi")).toEqual({ value: "hi", cursor: 2 });
    expect(insertTranscript({ value: "keep" }, "   ")).toEqual({
      value: "keep",
      cursor: 4,
    });
  });

  it("normalises CRLF and keeps multiline transcripts", () => {
    const result = insertTranscript({ value: "" }, "one\r\ntwo");
    expect(result.value).toBe("one\ntwo");
    expect(result.cursor).toBe(7);
  });
});
