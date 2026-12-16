import { describe, expect, it } from "vitest";

import {
  VoiceSessionController,
  type AudioChunk,
  type ProviderEventHandler,
  type ProviderVoiceEvent,
  type VoiceProvider,
  type VoiceSessionEvent,
  type VoiceSessionState,
} from "../realtime.js";
import {
  LOCAL_FALLBACK_ASSISTANT_TEXT,
  LOCAL_FALLBACK_FINAL_TEXT,
  LOCAL_FALLBACK_PARTIAL_TEXT,
  LOCAL_FALLBACK_PROVIDER_ID,
  LocalFallbackProvider,
} from "../localFallback.js";

/** Advance the microtask queue: the fallback emits one event per tick. */
async function tick(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeChunk(chunkId: string): AudioChunk {
  return { chunkId, data: new Uint8Array([1, 2, 3, 4]) };
}

function collect(controller: VoiceSessionController): {
  events: VoiceSessionEvent[];
  states: VoiceSessionState[];
} {
  const events: VoiceSessionEvent[] = [];
  const states: VoiceSessionState[] = [];
  controller.onEvent((event) => {
    events.push(event);
    if (event.type === "state_changed") states.push(event.to);
  });
  return { events, states };
}

/** Step the fallback synchronously until the controller reaches `target`. */
function stepUntil(
  provider: LocalFallbackProvider,
  controller: VoiceSessionController,
  target: VoiceSessionState,
): void {
  for (let i = 0; i < 10 && controller.state !== target; i++) {
    if (!provider.step()) return;
  }
}

/** Controllable stub provider for ordering / barge-in edge cases. */
class StubProvider implements VoiceProvider {
  readonly id = "stub-provider";
  readonly simulated = false;
  readonly handlers = new Set<ProviderEventHandler>();
  readonly sent: AudioChunk[] = [];
  failConnect = false;
  connectCount = 0;
  closeCount = 0;
  interruptCount = 0;

  async connect(): Promise<void> {
    this.connectCount += 1;
    if (this.failConnect) throw new Error("stub connect failure");
  }

  async sendAudio(chunk: AudioChunk): Promise<void> {
    this.sent.push(chunk);
  }

  receiveEvent(handler: ProviderEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  async interrupt(): Promise<void> {
    this.interruptCount += 1;
  }

  async close(): Promise<void> {
    this.closeCount += 1;
  }

  emit(event: ProviderVoiceEvent): void {
    for (const handler of [...this.handlers]) handler(event);
  }
}

function stubEvent(
  seq: number,
  spec: Omit<ProviderVoiceEvent, "providerId" | "simulated" | "seq">,
): ProviderVoiceEvent {
  return { providerId: "stub-provider", simulated: false, seq, ...spec } as ProviderVoiceEvent;
}

describe("VoiceSessionController (spike: no provider, no latency claim)", () => {
  it("walks idle → connecting → listening → thinking → speaking → listening", async () => {
    const provider = new LocalFallbackProvider();
    const controller = new VoiceSessionController({
      provider,
      sleep: () => Promise.resolve(),
    });
    const { events, states } = collect(controller);
    expect(controller.state).toBe("idle");

    await controller.start();
    expect(controller.state).toBe("listening");

    await controller.sendAudio(makeChunk("c1"));
    await tick();
    expect(controller.state).toBe("listening");
    expect(states).toEqual([
      "connecting",
      "listening",
      "thinking",
      "speaking",
      "listening",
    ]);
    expect(events.some((e) => e.type === "final_transcript")).toBe(true);
    expect(events.some((e) => e.type === "assistant_delta")).toBe(true);
    await controller.close();
    expect(controller.state).toBe("closed");
  });

  it("drops duplicate events and stale partials without reordering", async () => {
    const provider = new StubProvider();
    const controller = new VoiceSessionController({ provider });
    const { events } = collect(controller);
    await controller.start();

    provider.emit(stubEvent(1, { type: "user_speech_started", utteranceId: "u1" }));
    provider.emit(stubEvent(2, { type: "partial_transcript", utteranceId: "u1", text: "hello wor" }));
    // Duplicate seq: dropped even though the text differs.
    provider.emit(stubEvent(2, { type: "partial_transcript", utteranceId: "u1", text: "hello worl" }));
    // Stale partial arriving out of order: dropped.
    provider.emit(stubEvent(3, { type: "partial_transcript", utteranceId: "u1", text: "hello world" }));
    provider.emit(stubEvent(5, { type: "partial_transcript", utteranceId: "u1", text: "hello" }));
    provider.emit(stubEvent(4, { type: "final_transcript", utteranceId: "u1", text: "hello world" }));
    // Duplicate final: dropped (different seq, same utterance).
    provider.emit(stubEvent(6, { type: "final_transcript", utteranceId: "u1", text: "hello world" }));
    // Partial after final: dropped.

    const partials = events.filter((e) => e.type === "partial_transcript");
    const finals = events.filter((e) => e.type === "final_transcript");
    expect(partials.map((e) => (e as { text: string }).text)).toEqual([
      "hello wor",
      "hello world",
      "hello",
    ]);
    expect(finals).toHaveLength(1);
    expect(controller.state).toBe("thinking");
    await controller.close();
  });

  it("interrupts the assistant turn when barge-in happens during speaking", async () => {
    const provider = new LocalFallbackProvider();
    const controller = new VoiceSessionController({
      provider,
      sleep: () => Promise.resolve(),
    });
    const { events } = collect(controller);
    await controller.start();
    await controller.sendAudio(makeChunk("c1"));
    stepUntil(provider, controller, "speaking");
    expect(controller.state).toBe("speaking");

    await controller.interrupt();
    expect(provider.interruptCount).toBe(1);
    expect(controller.state).toBe("listening");
    expect(events.some((e) => e.type === "interrupted")).toBe(true);

    const deltasAtInterrupt = events.filter((e) => e.type === "assistant_delta").length;
    await tick(30);
    // The interrupted turn's queued events were cancelled, not delivered late.
    expect(events.filter((e) => e.type === "assistant_delta")).toHaveLength(
      deltasAtInterrupt,
    );
    await controller.close();
  });

  it("cancels an interrupted turn on user speech (barge-in) and drops its late events", async () => {
    const provider = new StubProvider();
    const controller = new VoiceSessionController({ provider });
    const { events } = collect(controller);
    await controller.start();
    provider.emit(stubEvent(1, { type: "user_speech_started", utteranceId: "u1" }));
    provider.emit(stubEvent(2, { type: "final_transcript", utteranceId: "u1", text: "hi" }));
    provider.emit(stubEvent(3, { type: "assistant_thinking", turnId: "turn-1" }));
    provider.emit(stubEvent(4, { type: "assistant_delta", turnId: "turn-1", text: "ans" }));
    expect(controller.state).toBe("speaking");

    provider.emit(stubEvent(5, { type: "user_speech_started", utteranceId: "u2" }));
    expect(provider.interruptCount).toBe(1);
    expect(controller.state).toBe("listening");
    const interrupted = events.find((e) => e.type === "interrupted");
    expect(interrupted).toMatchObject({ type: "interrupted", turnId: "turn-1" });

    // Late event for the interrupted turn must not resurrect speaking.
    provider.emit(stubEvent(6, { type: "assistant_delta", turnId: "turn-1", text: "late" }));
    expect(controller.state).toBe("listening");
    expect(
      events.filter(
        (e) => e.type === "assistant_delta" && (e as { text: string }).text === "late",
      ),
    ).toHaveLength(0);

    // A new turn still works.
    provider.emit(stubEvent(7, { type: "assistant_thinking", turnId: "turn-2" }));
    provider.emit(stubEvent(8, { type: "assistant_delta", turnId: "turn-2", text: "next" }));
    expect(controller.state).toBe("speaking");
    await controller.close();
  });

  it("reconnects without re-sending audio delivered before the disconnect", async () => {
    const provider = new LocalFallbackProvider();
    const controller = new VoiceSessionController({
      provider,
      sleep: () => Promise.resolve(),
    });
    const { events } = collect(controller);
    await controller.start();
    await controller.sendAudio(makeChunk("c1"));
    await tick();
    expect(provider.sentChunkIds).toEqual(["c1"]);

    provider.simulateDisconnect();
    // While reconnecting, audio is buffered rather than sent.
    await controller.sendAudio(makeChunk("c2"));
    await tick();
    expect(controller.state).toBe("listening");
    expect(events.some((e) => e.type === "disconnected")).toBe(true);
    expect(events.some((e) => e.type === "reconnected")).toBe(true);
    // c1 was delivered once before the drop; c2 flushes exactly once.
    expect(provider.sentChunkIds).toEqual(["c1", "c2"]);
    await controller.close();
  });

  it("labels every fallback event as simulated local output", async () => {
    const provider = new LocalFallbackProvider();
    const controller = new VoiceSessionController({
      provider,
      sleep: () => Promise.resolve(),
    });
    const { events } = collect(controller);
    await controller.start();
    await controller.sendAudio(makeChunk("c1"));
    await tick();
    expect(provider.id).toBe(LOCAL_FALLBACK_PROVIDER_ID);
    expect(provider.simulated).toBe(true);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.providerId).toBe(LOCAL_FALLBACK_PROVIDER_ID);
      expect(event.simulated).toBe(true);
    }
    const partial = events.find((e) => e.type === "partial_transcript");
    const final = events.find((e) => e.type === "final_transcript");
    const delta = events.find((e) => e.type === "assistant_delta");
    const audio = events.find((e) => e.type === "assistant_audio");
    expect(partial).toMatchObject({ type: "partial_transcript", text: LOCAL_FALLBACK_PARTIAL_TEXT });
    expect(final).toMatchObject({ type: "final_transcript", text: LOCAL_FALLBACK_FINAL_TEXT });
    expect(delta).toMatchObject({ type: "assistant_delta", text: LOCAL_FALLBACK_ASSISTANT_TEXT });
    // No real audio: simulated speech reports zero bytes.
    expect(audio).toMatchObject({ type: "assistant_audio", bytes: 0 });
    await controller.close();
  });

  it("cleans up on provider error and rejects further use until close", async () => {
    const provider = new LocalFallbackProvider();
    const controller = new VoiceSessionController({
      provider,
      sleep: () => Promise.resolve(),
    });
    const { events } = collect(controller);
    await controller.start();
    provider.simulateError("boom", "simulated failure");
    await tick();
    expect(controller.state).toBe("error");
    expect(events.some((e) => e.type === "error")).toBe(true);
    expect(provider.closeCount).toBeGreaterThanOrEqual(1);
    expect(provider.isClosed).toBe(true);

    await expect(controller.sendAudio(makeChunk("c1"))).rejects.toThrow();
    // Late provider chatter no longer reaches the session.
    provider.simulateDisconnect();
    expect(controller.state).toBe("error");

    await controller.close();
    expect(controller.state).toBe("closed");
  });

  it("expires the session past the maximum duration", async () => {
    const provider = new LocalFallbackProvider();
    let now = 1000;
    const controller = new VoiceSessionController({
      provider,
      now: () => now,
      maxSessionDurationMs: 1000,
      sleep: () => Promise.resolve(),
    });
    const { events } = collect(controller);
    await controller.start();
    expect(controller.elapsedMs()).toBe(0);
    expect(controller.checkDuration(2000)).toBe(false);
    expect(controller.state).toBe("listening");

    now = 2001;
    expect(controller.checkDuration()).toBe(true);
    await tick();
    expect(controller.state).toBe("closed");
    expect(events.some((e) => e.type === "session_expired")).toBe(true);
    expect(provider.isClosed).toBe(true);
    await expect(controller.sendAudio(makeChunk("c1"))).rejects.toThrow(/closed/);
  });

  it("closes idempotently and rejects start/send afterwards", async () => {
    const provider = new LocalFallbackProvider();
    const controller = new VoiceSessionController({ provider });
    await controller.start();
    await controller.close();
    await controller.close();
    expect(controller.state).toBe("closed");
    expect(provider.closeCount).toBeGreaterThanOrEqual(1);
    await expect(controller.sendAudio(makeChunk("c1"))).rejects.toThrow(/closed/);
    await expect(controller.start()).rejects.toThrow(/closed/);
  });

  it("moves to error (without leaking the subscription) when connect fails", async () => {
    const provider = new StubProvider();
    provider.failConnect = true;
    const controller = new VoiceSessionController({ provider });
    const { events } = collect(controller);
    await expect(controller.start()).rejects.toThrow("stub connect failure");
    expect(controller.state).toBe("error");
    expect(provider.closeCount).toBe(1);
    expect(provider.handlers.size).toBe(0);
    expect(events.some((e) => e.type === "state_changed")).toBe(true);
    // Emits after cleanup are ignored.
    provider.emit(stubEvent(1, { type: "user_speech_started", utteranceId: "u1" }));
    expect(controller.state).toBe("error");
    await controller.close();
    expect(controller.state).toBe("closed");
  });

  it("carries the provider identity and simulated flag on every event", async () => {
    const provider = new StubProvider();
    const controller = new VoiceSessionController({ provider });
    const { events } = collect(controller);
    await controller.start();
    provider.emit(stubEvent(1, { type: "user_speech_started", utteranceId: "u1" }));
    provider.emit(stubEvent(2, { type: "partial_transcript", utteranceId: "u1", text: "hi" }));
    for (const event of events) {
      expect(event.providerId).toBe("stub-provider");
      expect(event.simulated).toBe(false);
      expect(event.sessionId).toBe(controller.sessionId);
    }
    await controller.close();
  });
});
