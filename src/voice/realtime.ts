/**
 * Provider-agnostic realtime voice session state machine (spike).
 *
 * This is a spike, not a shipped integration. It defines the seam a real
 * provider could be plugged into later: a narrow {@link VoiceProvider}
 * interface plus a session controller that owns state, event ordering,
 * barge-in, reconnect buffering, and cleanup. It contains no provider SDK,
 * no network call, no audio-device access, and no latency claim.
 *
 * Two existing voice paths are unrelated and stay untouched:
 * `desktop/src/features/execution/useDictation.ts` (push-to-talk file
 * upload) and `src/cli/slash/voice.ts` (record, transcribe and submit).
 * This module does not replace either; it is the state machine only.
 *
 * Every session event carries the provider identity it came from
 * (`providerId`) and whether that provider is simulated (`simulated`). A
 * controller-generated transition (for example `state_changed`) is stamped
 * with the attached provider's identity. Fallback output is therefore
 * always labelled and can never be silently mistaken for a real provider.
 */

export const VOICE_SESSION_STATES = [
  "idle",
  "connecting",
  "listening",
  "thinking",
  "speaking",
  "error",
  "closed",
] as const;

export type VoiceSessionState = (typeof VOICE_SESSION_STATES)[number];

export function isVoiceSessionState(
  value: unknown,
): value is VoiceSessionState {
  return (
    typeof value === "string" &&
    (VOICE_SESSION_STATES as readonly string[]).includes(value)
  );
}

export const DEFAULT_MAX_SESSION_DURATION_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 3;
export const DEFAULT_RECONNECT_DELAYS_MS: readonly number[] = [
  250, 500, 1000,
];

/**
 * One unit of audio handed to a provider. `chunkId` is caller-assigned and
 * must be unique for the session; the controller uses it to guarantee
 * at-most-once delivery across a disconnect/reconnect cycle.
 */
export interface AudioChunk {
  chunkId: string;
  data: Uint8Array;
  sampleRateHz?: number;
}

interface ProviderVoiceEventBase {
  /** Provider instance identity, e.g. `"local-fallback"`. */
  providerId: string;
  /** True only for simulated providers. Real providers must set false. */
  simulated: boolean;
  /**
   * Monotonic sequence within one provider connection, starting at 1.
   * The controller dedupes on `${epoch}:${seq}` where `epoch` bumps on
   * every successful (re)connect, so a provider restarting its sequence
   * after a reconnect is still safe.
   */
  seq: number;
}

export type ProviderVoiceEvent =
  | (ProviderVoiceEventBase & {
      type: "user_speech_started";
      utteranceId: string;
    })
  | (ProviderVoiceEventBase & {
      type: "partial_transcript";
      utteranceId: string;
      text: string;
    })
  | (ProviderVoiceEventBase & {
      type: "final_transcript";
      utteranceId: string;
      text: string;
    })
  | (ProviderVoiceEventBase & { type: "assistant_thinking"; turnId: string })
  | (ProviderVoiceEventBase & {
      type: "assistant_delta";
      turnId: string;
      text: string;
    })
  | (ProviderVoiceEventBase & {
      type: "assistant_audio";
      turnId: string;
      /** Length of the audio payload. Simulated providers send 0. */
      bytes: number;
    })
  | (ProviderVoiceEventBase & { type: "assistant_complete"; turnId: string })
  | (ProviderVoiceEventBase & { type: "disconnected"; reason: string })
  | (ProviderVoiceEventBase & {
      type: "error";
      code: string;
      message: string;
    });

export type ProviderEventHandler = (event: ProviderVoiceEvent) => void;

/**
 * The provider seam. A real implementation must:
 *
 * - keep `receiveEvent` handlers registered across `connect()` and
 *   disconnect/reconnect cycles (the controller subscribes once);
 * - emit monotonic `seq` per connection (see {@link ProviderVoiceEventBase});
 * - stamp every event with its own `providerId` and honest `simulated`;
 * - cancel pending assistant output on `interrupt()` and `close()`.
 */
export interface VoiceProvider {
  readonly id: string;
  readonly simulated: boolean;
  connect(): Promise<void>;
  sendAudio(chunk: AudioChunk): Promise<void> | void;
  receiveEvent(handler: ProviderEventHandler): () => void;
  interrupt(): Promise<void> | void;
  close(): Promise<void> | void;
}

export type VoiceSessionEventType =
  | "state_changed"
  | "user_speech_started"
  | "partial_transcript"
  | "final_transcript"
  | "assistant_thinking"
  | "assistant_delta"
  | "assistant_audio"
  | "assistant_complete"
  | "interrupted"
  | "disconnected"
  | "reconnected"
  | "error"
  | "session_expired"
  | "closed";

export type InterruptedReason = "barge_in" | "explicit";

interface VoiceSessionEventBase {
  providerId: string;
  simulated: boolean;
  sessionId: string;
}

export type VoiceSessionEvent =
  | (VoiceSessionEventBase & {
      type: "state_changed";
      from: VoiceSessionState;
      to: VoiceSessionState;
    })
  | (VoiceSessionEventBase & {
      type: "user_speech_started";
      utteranceId: string;
    })
  | (VoiceSessionEventBase & {
      type: "partial_transcript";
      utteranceId: string;
      text: string;
    })
  | (VoiceSessionEventBase & {
      type: "final_transcript";
      utteranceId: string;
      text: string;
    })
  | (VoiceSessionEventBase & { type: "assistant_thinking"; turnId: string })
  | (VoiceSessionEventBase & {
      type: "assistant_delta";
      turnId: string;
      text: string;
    })
  | (VoiceSessionEventBase & {
      type: "assistant_audio";
      turnId: string;
      bytes: number;
    })
  | (VoiceSessionEventBase & { type: "assistant_complete"; turnId: string })
  | (VoiceSessionEventBase & {
      type: "interrupted";
      turnId: string | null;
      reason: InterruptedReason;
    })
  | (VoiceSessionEventBase & { type: "disconnected"; reason: string })
  | (VoiceSessionEventBase & { type: "reconnected" })
  | (VoiceSessionEventBase & {
      type: "error";
      code: string;
      message: string;
    })
  | (VoiceSessionEventBase & {
      type: "session_expired";
      reason: "max_duration";
    })
  | (VoiceSessionEventBase & { type: "closed"; reason: string });

export type VoiceSessionEventHandler = (event: VoiceSessionEvent) => void;

export interface VoiceSessionOptions {
  provider: VoiceProvider;
  sessionId?: string;
  maxSessionDurationMs?: number;
  maxReconnectAttempts?: number;
  reconnectDelaysMs?: readonly number[];
  /** Injectable clock for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
  /** Injectable sleep for reconnect backoff. Defaults to `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
}

const ALLOWED_TRANSITIONS: Record<
  VoiceSessionState,
  ReadonlySet<VoiceSessionState>
> = {
  idle: new Set(["connecting", "error", "closed"]),
  connecting: new Set(["listening", "error", "closed"]),
  listening: new Set(["thinking", "speaking", "connecting", "error", "closed"]),
  thinking: new Set(["listening", "speaking", "connecting", "error", "closed"]),
  speaking: new Set(["listening", "connecting", "error", "closed"]),
  error: new Set(["connecting", "closed"]),
  closed: new Set(),
};

export function isValidTransition(
  from: VoiceSessionState,
  to: VoiceSessionState,
): boolean {
  if (from === to) return true;
  // Error and close are always reachable: cleanup must never be blocked
  // by the happy-path machine.
  if (to === "error" || to === "closed") return true;
  return ALLOWED_TRANSITIONS[from].has(to);
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

let sessionCounter = 0;

export class VoiceSessionController {
  private readonly mProvider: VoiceProvider;
  private readonly mSessionId: string;
  private readonly mMaxSessionDurationMs: number;
  private readonly mMaxReconnectAttempts: number;
  private readonly mReconnectDelaysMs: readonly number[];
  private readonly mNow: () => number;
  private readonly mSleep: (ms: number) => Promise<void>;

  private mState: VoiceSessionState = "idle";
  private readonly mListeners = new Set<VoiceSessionEventHandler>();
  private mUnsubscribe: (() => void) | null = null;
  private mStartPromise: Promise<void> | null = null;
  private mStartedAtMs: number | null = null;
  private mEpoch = 0;
  private readonly mSeenSeq = new Set<string>();
  private readonly mLatestPartialSeq = new Map<string, number>();
  private readonly mFinalized = new Set<string>();
  private mCurrentTurnId: string | null = null;
  private readonly mInterruptedTurnIds = new Set<string>();
  private readonly mBuffered: AudioChunk[] = [];
  private readonly mBufferedIds = new Set<string>();
  private readonly mDeliveredChunkIds = new Set<string>();
  private mReconnectPromise: Promise<void> | null = null;
  private mConnected = false;
  private mClosed = false;

  constructor(options: VoiceSessionOptions) {
    if (!options || !options.provider) {
      throw new Error("VoiceSessionOptions.provider is required.");
    }
    this.mProvider = options.provider;
    this.mSessionId = options.sessionId ?? `voice-session-${++sessionCounter}`;
    this.mMaxSessionDurationMs =
      options.maxSessionDurationMs ?? DEFAULT_MAX_SESSION_DURATION_MS;
    this.mMaxReconnectAttempts =
      options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
    this.mReconnectDelaysMs =
      options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    this.mNow = options.now ?? Date.now;
    this.mSleep =
      options.sleep ??
      ((ms: number) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, ms);
        }));
  }

  get state(): VoiceSessionState {
    return this.mState;
  }

  get sessionId(): string {
    return this.mSessionId;
  }

  get provider(): VoiceProvider {
    return this.mProvider;
  }

  get providerId(): string {
    return this.mProvider.id;
  }

  onEvent(handler: VoiceSessionEventHandler): () => void {
    this.mListeners.add(handler);
    return () => {
      this.mListeners.delete(handler);
    };
  }

  /** Milliseconds since the session entered `listening`. */
  elapsedMs(atMs?: number): number {
    if (this.mStartedAtMs === null) return 0;
    return (atMs ?? this.mNow()) - this.mStartedAtMs;
  }

  /**
   * Enforce the maximum session duration. Returns true when the session
   * expired (it is closed, with `session_expired` plus a `closed`
   * emission of reason `max_duration`). The host should call this on a
   * tick; it is also checked on every `sendAudio` and provider event, so
   * a busy session cannot outlive its budget. A quiet session must tick.
   */
  checkDuration(atMs?: number): boolean {
    if (this.mStartedAtMs === null) return false;
    if (this.mState === "idle" || this.mState === "error") return false;
    if (this.mState === "closed") return false;
    const nowMs = atMs ?? this.mNow();
    if (nowMs - this.mStartedAtMs <= this.mMaxSessionDurationMs) return false;
    this.emit({
      providerId: this.mProvider.id,
      simulated: this.mProvider.simulated,
      sessionId: this.mSessionId,
      type: "session_expired",
      reason: "max_duration",
    });
    void this.close("max_duration");
    return true;
  }

  async start(): Promise<void> {
    if (this.mClosed || this.mState === "closed") {
      throw new Error("Voice session is closed.");
    }
    if (this.mStartPromise) return this.mStartPromise;
    if (this.mState !== "idle" && this.mState !== "error") {
      throw new Error(`Cannot start voice session from state ${this.mState}.`);
    }
    this.mStartPromise = this.doStart();
    try {
      await this.mStartPromise;
    } catch (cause) {
      // Allow an explicit retry from `error`.
      this.mStartPromise = null;
      throw cause;
    }
  }

  private async doStart(): Promise<void> {
    this.setState("connecting");
    try {
      this.mUnsubscribe = this.mProvider.receiveEvent((event) =>
        this.handleProviderEvent(event),
      );
      await this.mProvider.connect();
    } catch (cause) {
      await this.enterError("connect_failed", messageOf(cause));
      throw cause;
    }
    if (this.mClosed || this.mState === "closed") return;
    this.mConnected = true;
    this.mEpoch += 1;
    if (this.mStartedAtMs === null) this.mStartedAtMs = this.mNow();
    this.setState("listening");
    await this.flushBuffered();
  }

  async sendAudio(chunk: AudioChunk): Promise<void> {
    if (!chunk || typeof chunk.chunkId !== "string" || !chunk.chunkId) {
      throw new Error("AudioChunk.chunkId is required.");
    }
    if (!(chunk.data instanceof Uint8Array)) {
      throw new Error("AudioChunk.data must be a Uint8Array.");
    }
    if (this.mClosed || this.mState === "closed") {
      throw new Error("Voice session is closed.");
    }
    if (this.mState === "error") {
      throw new Error("Voice session is in error state.");
    }
    if (this.mState === "idle") {
      throw new Error("Voice session has not started; call start() first.");
    }
    if (this.checkDuration()) {
      throw new Error("Voice session expired: max duration exceeded.");
    }
    if (this.mDeliveredChunkIds.has(chunk.chunkId)) return;
    if (this.mBufferedIds.has(chunk.chunkId)) return;
    if (this.mState === "speaking" || this.mState === "thinking") {
      this.handleBargeIn("barge_in");
    }
    if (!this.mConnected) {
      this.mBuffered.push(chunk);
      this.mBufferedIds.add(chunk.chunkId);
      return;
    }
    try {
      await this.mProvider.sendAudio(chunk);
    } catch (cause) {
      await this.enterError("send_failed", messageOf(cause));
      throw cause;
    }
    this.mDeliveredChunkIds.add(chunk.chunkId);
  }

  /** Explicit barge-in: cancel the current assistant turn. */
  async interrupt(): Promise<void> {
    if (this.mClosed || this.mState === "closed" || this.mState === "error") {
      return;
    }
    if (this.mState !== "speaking" && this.mState !== "thinking") return;
    this.handleBargeIn("explicit");
  }

  /**
   * Close the session. Idempotent and safe from any state, including
   * `error`. Provider close is best-effort: a throwing provider cannot
   * block cleanup.
   */
  async close(reason = "explicit_close"): Promise<void> {
    if (this.mState === "closed") {
      this.mClosed = true;
      return;
    }
    this.mClosed = true;
    this.mConnected = false;
    if (this.mUnsubscribe) {
      const unsubscribe = this.mUnsubscribe;
      this.mUnsubscribe = null;
      try {
        unsubscribe();
      } catch {
        // Unsubscribe must not block close.
      }
    }
    this.mBuffered.length = 0;
    this.mBufferedIds.clear();
    this.mCurrentTurnId = null;
    this.setState("closed");
    try {
      await this.mProvider.close();
    } catch {
      // Best-effort cleanup; the session is already closed.
    }
    this.emit({
      providerId: this.mProvider.id,
      simulated: this.mProvider.simulated,
      sessionId: this.mSessionId,
      type: "closed",
      reason,
    });
    this.mListeners.clear();
  }

  private handleBargeIn(reason: InterruptedReason): void {
    const turnId = this.mCurrentTurnId;
    if (turnId) this.mInterruptedTurnIds.add(turnId);
    this.mCurrentTurnId = null;
    this.setState("listening");
    this.emit({
      providerId: this.mProvider.id,
      simulated: this.mProvider.simulated,
      sessionId: this.mSessionId,
      type: "interrupted",
      turnId,
      reason,
    });
    if (!this.mConnected) return;
    try {
      const result = this.mProvider.interrupt();
      if (result instanceof Promise) {
        void result.catch((cause) => {
          void this.enterError("interrupt_failed", messageOf(cause));
        });
      }
    } catch (cause) {
      void this.enterError("interrupt_failed", messageOf(cause));
    }
  }

  private async flushBuffered(): Promise<void> {
    while (
      this.mBuffered.length > 0 &&
      this.mConnected &&
      !this.mClosed &&
      this.mState !== "closed" &&
      this.mState !== "error"
    ) {
      const chunk = this.mBuffered[0];
      if (this.mDeliveredChunkIds.has(chunk.chunkId)) {
        this.mBuffered.shift();
        this.mBufferedIds.delete(chunk.chunkId);
        continue;
      }
      try {
        await this.mProvider.sendAudio(chunk);
      } catch (cause) {
        await this.enterError("send_failed", messageOf(cause));
        return;
      }
      this.mDeliveredChunkIds.add(chunk.chunkId);
      this.mBuffered.shift();
      this.mBufferedIds.delete(chunk.chunkId);
    }
  }

  private async enterError(code: string, message: string): Promise<void> {
    if (this.mClosed || this.mState === "closed" || this.mState === "error") {
      return;
    }
    this.mConnected = false;
    if (this.mUnsubscribe) {
      const unsubscribe = this.mUnsubscribe;
      this.mUnsubscribe = null;
      try {
        unsubscribe();
      } catch {
        // Unsubscribe must not block error cleanup.
      }
    }
    this.mBuffered.length = 0;
    this.mBufferedIds.clear();
    this.mCurrentTurnId = null;
    this.setState("error");
    this.emit({
      providerId: this.mProvider.id,
      simulated: this.mProvider.simulated,
      sessionId: this.mSessionId,
      type: "error",
      code,
      message,
    });
    try {
      await this.mProvider.close();
    } catch {
      // Best-effort cleanup.
    }
  }

  private isStopped(): boolean {
    return (
      this.mClosed ||
      (this.mState as VoiceSessionState) === "closed" ||
      (this.mState as VoiceSessionState) === "error"
    );
  }

  private async reconnect(): Promise<void> {
    if (this.mReconnectPromise) return this.mReconnectPromise;
    const run = (async () => {
      for (let attempt = 0; attempt < this.mMaxReconnectAttempts; attempt++) {
        if (this.isStopped()) {
          return;
        }
        if (attempt > 0) {
          const delays = this.mReconnectDelaysMs;
          const delay =
            delays.length > 0
              ? delays[Math.min(attempt - 1, delays.length - 1)]
              : 0;
          await this.mSleep(delay);
          if (this.isStopped()) {
            return;
          }
        }
        try {
          await this.mProvider.connect();
        } catch {
          continue;
        }
        if (this.isStopped()) {
          return;
        }
        this.mConnected = true;
        this.mEpoch += 1;
        this.emit({
          providerId: this.mProvider.id,
          simulated: this.mProvider.simulated,
          sessionId: this.mSessionId,
          type: "reconnected",
        });
        this.setState("listening");
        await this.flushBuffered();
        return;
      }
      await this.enterError(
        "reconnect_failed",
        "Provider did not reconnect within max attempts.",
      );
    })();
    this.mReconnectPromise = run;
    try {
      await run;
    } finally {
      if (this.mReconnectPromise === run) this.mReconnectPromise = null;
    }
  }

  private handleProviderEvent(event: ProviderVoiceEvent): void {
    if (this.mClosed || this.mState === "closed" || this.mState === "error") {
      return;
    }
    if (!event || typeof event.type !== "string") return;
    const dedupeKey = `${this.mEpoch}:${event.seq}`;
    if (this.mSeenSeq.has(dedupeKey)) return;
    this.mSeenSeq.add(dedupeKey);
    if (this.checkDuration()) return;
    const base = {
      providerId: event.providerId || this.mProvider.id,
      simulated: event.simulated,
      sessionId: this.mSessionId,
    };
    switch (event.type) {
      case "user_speech_started": {
        if (this.mState === "speaking" || this.mState === "thinking") {
          this.handleBargeIn("barge_in");
        }
        this.emit({ ...base, type: "user_speech_started", utteranceId: event.utteranceId });
        return;
      }
      case "partial_transcript": {
        if (this.mFinalized.has(event.utteranceId)) return;
        const latest = this.mLatestPartialSeq.get(event.utteranceId);
        if (latest !== undefined && event.seq < latest) return;
        this.mLatestPartialSeq.set(event.utteranceId, event.seq);
        if (this.mState === "speaking" || this.mState === "thinking") {
          this.handleBargeIn("barge_in");
        }
        this.emit({
          ...base,
          type: "partial_transcript",
          utteranceId: event.utteranceId,
          text: event.text,
        });
        return;
      }
      case "final_transcript": {
        if (this.mFinalized.has(event.utteranceId)) return;
        this.mFinalized.add(event.utteranceId);
        this.emit({
          ...base,
          type: "final_transcript",
          utteranceId: event.utteranceId,
          text: event.text,
        });
        if (this.mState === "listening") this.setState("thinking", {
          providerId: base.providerId,
          simulated: base.simulated,
        });
        return;
      }
      case "assistant_thinking": {
        if (this.mInterruptedTurnIds.has(event.turnId)) return;
        this.mCurrentTurnId = event.turnId;
        this.setState("thinking", {
          providerId: base.providerId,
          simulated: base.simulated,
        });
        this.emit({ ...base, type: "assistant_thinking", turnId: event.turnId });
        return;
      }
      case "assistant_delta": {
        if (this.mInterruptedTurnIds.has(event.turnId)) return;
        this.mCurrentTurnId = event.turnId;
        this.setState("speaking", {
          providerId: base.providerId,
          simulated: base.simulated,
        });
        this.emit({
          ...base,
          type: "assistant_delta",
          turnId: event.turnId,
          text: event.text,
        });
        return;
      }
      case "assistant_audio": {
        if (this.mInterruptedTurnIds.has(event.turnId)) return;
        this.mCurrentTurnId = event.turnId;
        this.setState("speaking", {
          providerId: base.providerId,
          simulated: base.simulated,
        });
        this.emit({
          ...base,
          type: "assistant_audio",
          turnId: event.turnId,
          bytes: event.bytes,
        });
        return;
      }
      case "assistant_complete": {
        if (this.mInterruptedTurnIds.has(event.turnId)) return;
        if (this.mCurrentTurnId === event.turnId) this.mCurrentTurnId = null;
        this.setState("listening", {
          providerId: base.providerId,
          simulated: base.simulated,
        });
        this.emit({ ...base, type: "assistant_complete", turnId: event.turnId });
        return;
      }
      case "disconnected": {
        this.mConnected = false;
        if (this.mCurrentTurnId) {
          this.mInterruptedTurnIds.add(this.mCurrentTurnId);
          this.mCurrentTurnId = null;
        }
        this.emit({ ...base, type: "disconnected", reason: event.reason });
        this.setState("connecting", {
          providerId: base.providerId,
          simulated: base.simulated,
        });
        void this.reconnect();
        return;
      }
      case "error": {
        void this.enterError(event.code, event.message);
        return;
      }
      default: {
        return;
      }
    }
  }

  private setState(
    to: VoiceSessionState,
    identity?: { providerId: string; simulated: boolean },
  ): void {
    const from = this.mState;
    if (from === to) return;
    if (!isValidTransition(from, to)) return;
    this.mState = to;
    this.emit({
      providerId: identity?.providerId ?? this.mProvider.id,
      simulated: identity?.simulated ?? this.mProvider.simulated,
      sessionId: this.mSessionId,
      type: "state_changed",
      from,
      to,
    });
  }

  private emit(event: VoiceSessionEvent): void {
    for (const handler of [...this.mListeners]) {
      try {
        handler(event);
      } catch {
        // A listener failure must not break the session machine.
      }
    }
  }
}
