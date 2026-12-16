/**
 * Deterministic local fallback provider (spike only).
 *
 * Emits a canned, fully labelled simulated turn — no microphone, no
 * speaker, no network — so state-machine behaviour can be exercised in
 * tests and demos without any real audio input or output. Every event has
 * `simulated: true` and texts carry an explicit `[simulated ...]` marker.
 * Simulated assistant audio reports `bytes: 0`: there is no audio.
 *
 * Emission runs one event per microtask behind the `sendAudio` call that
 * started the utterance. Tests can advance deterministically with
 * `await Promise.resolve()` (see `src/voice/__tests__/realtime.test.ts`)
 * and interrupt mid-utterance before the queue drains.
 *
 * `simulateDisconnect` / `simulateError` exist for tests and demos only;
 * they exercise the controller's reconnect and cleanup paths without a
 * real transport failure.
 */

import type {
  AudioChunk,
  ProviderEventHandler,
  ProviderVoiceEvent,
  VoiceProvider,
} from "./realtime.js";

export const LOCAL_FALLBACK_PROVIDER_ID = "local-fallback";

export const LOCAL_FALLBACK_PARTIAL_TEXT =
  "[simulated partial — local fallback]";

export const LOCAL_FALLBACK_FINAL_TEXT =
  "[simulated user speech — local fallback, no microphone input captured]";

export const LOCAL_FALLBACK_ASSISTANT_TEXT =
  "[simulated assistant response — local fallback, no audio output]";

export interface LocalFallbackOptions {
  partialText?: string;
  finalText?: string;
  assistantText?: string;
}

type ScriptSpec =
  | { type: "user_speech_started"; utteranceId: string }
  | { type: "partial_transcript"; utteranceId: string; text: string }
  | { type: "final_transcript"; utteranceId: string; text: string }
  | { type: "assistant_thinking"; turnId: string }
  | { type: "assistant_delta"; turnId: string; text: string }
  | { type: "assistant_audio"; turnId: string; bytes: number }
  | { type: "assistant_complete"; turnId: string }
  | { type: "disconnected"; reason: string }
  | { type: "error"; code: string; message: string };

export class LocalFallbackProvider implements VoiceProvider {
  readonly id: string = LOCAL_FALLBACK_PROVIDER_ID;
  readonly simulated = true as const;

  private readonly mPartialText: string;
  private readonly mFinalText: string;
  private readonly mAssistantText: string;
  private readonly mHandlers = new Set<ProviderEventHandler>();
  private readonly mQueue: ScriptSpec[] = [];
  private readonly mSent: AudioChunk[] = [];
  private mSeq = 0;
  private mConnected = false;
  private mClosed = false;
  private mUtteranceCounter = 0;
  private mTurnCounter = 0;
  private mActiveUtteranceId: string | null = null;
  private mActiveTurnId: string | null = null;
  private mPumpScheduled = false;
  private mConnectCount = 0;
  private mCloseCount = 0;
  private mInterruptCount = 0;

  constructor(options: LocalFallbackOptions = {}) {
    this.mPartialText = options.partialText ?? LOCAL_FALLBACK_PARTIAL_TEXT;
    this.mFinalText = options.finalText ?? LOCAL_FALLBACK_FINAL_TEXT;
    this.mAssistantText =
      options.assistantText ?? LOCAL_FALLBACK_ASSISTANT_TEXT;
  }

  get connectCount(): number {
    return this.mConnectCount;
  }

  get closeCount(): number {
    return this.mCloseCount;
  }

  get interruptCount(): number {
    return this.mInterruptCount;
  }

  get isConnected(): boolean {
    return this.mConnected;
  }

  get isClosed(): boolean {
    return this.mClosed;
  }

  /** Events queued but not yet emitted (one microtask each). */
  get pendingCount(): number {
    return this.mQueue.length;
  }

  /** Copy of every chunk accepted by `sendAudio`, in order. */
  get sentChunks(): AudioChunk[] {
    return [...this.mSent];
  }

  get sentChunkIds(): string[] {
    return this.mSent.map((chunk) => chunk.chunkId);
  }

  async connect(): Promise<void> {
    if (this.mClosed) {
      throw new Error("LocalFallbackProvider is closed.");
    }
    this.mConnectCount += 1;
    this.mConnected = true;
  }

  async sendAudio(chunk: AudioChunk): Promise<void> {
    if (this.mClosed) {
      throw new Error("LocalFallbackProvider is closed.");
    }
    if (!this.mConnected) {
      throw new Error("LocalFallbackProvider is not connected.");
    }
    this.mSent.push(chunk);
    if (this.mActiveUtteranceId !== null) return;
    const utteranceId = `utt-${++this.mUtteranceCounter}`;
    const turnId = `turn-${++this.mTurnCounter}`;
    this.mActiveUtteranceId = utteranceId;
    this.mActiveTurnId = turnId;
    this.mQueue.push(
      { type: "user_speech_started", utteranceId },
      {
        type: "partial_transcript",
        utteranceId,
        text: this.mPartialText,
      },
      { type: "final_transcript", utteranceId, text: this.mFinalText },
      { type: "assistant_thinking", turnId },
      { type: "assistant_delta", turnId, text: this.mAssistantText },
      { type: "assistant_audio", turnId, bytes: 0 },
      { type: "assistant_complete", turnId },
    );
    this.schedulePump();
  }

  receiveEvent(handler: ProviderEventHandler): () => void {
    this.mHandlers.add(handler);
    return () => {
      this.mHandlers.delete(handler);
    };
  }

  async interrupt(): Promise<void> {
    this.mInterruptCount += 1;
    this.mQueue.length = 0;
    this.mActiveUtteranceId = null;
    this.mActiveTurnId = null;
  }

  async close(): Promise<void> {
    this.mCloseCount += 1;
    this.mConnected = false;
    this.mClosed = true;
    this.mQueue.length = 0;
    this.mActiveUtteranceId = null;
    this.mActiveTurnId = null;
  }

  /** Test/demo-only: drop the connection and emit `disconnected`. */
  simulateDisconnect(reason = "simulated disconnect"): void {
    if (this.mClosed) return;
    this.mConnected = false;
    this.mQueue.length = 0;
    this.mActiveUtteranceId = null;
    this.mActiveTurnId = null;
    this.emitSpec({ type: "disconnected", reason });
  }

  /** Test/demo-only: emit a provider `error` event. */
  simulateError(
    code = "simulated_error",
    message = "Simulated local fallback error.",
  ): void {
    if (this.mClosed) return;
    this.mConnected = false;
    this.mQueue.length = 0;
    this.mActiveUtteranceId = null;
    this.mActiveTurnId = null;
    this.emitSpec({ type: "error", code, message });
  }

  /**
   * Test/demo-only: emit the next queued event synchronously. Lets a test
   * pause mid-utterance (e.g. in `speaking`) without racing microtasks.
   * Returns false when there is nothing queued or the provider is down.
   */
  step(): boolean {
    if (!this.mConnected || this.mClosed) return false;
    const spec = this.mQueue.shift();
    if (!spec) return false;
    if (spec.type === "assistant_complete") {
      this.mActiveUtteranceId = null;
      this.mActiveTurnId = null;
    }
    this.emitSpec(spec);
    return true;
  }

  private schedulePump(): void {
    if (this.mPumpScheduled || this.mQueue.length === 0) return;
    this.mPumpScheduled = true;
    queueMicrotask(() => {
      this.mPumpScheduled = false;
      this.pumpOne();
    });
  }

  private pumpOne(): void {
    if (this.step()) this.schedulePump();
  }

  private emitSpec(spec: ScriptSpec): void {
    this.mSeq += 1;
    const event = {
      providerId: this.id,
      simulated: true,
      seq: this.mSeq,
      ...spec,
    } as ProviderVoiceEvent;
    for (const handler of [...this.mHandlers]) {
      handler(event);
    }
  }
}
