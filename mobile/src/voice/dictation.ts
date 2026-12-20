/**
 * Hold-to-talk dictation controller and composer insertion.
 *
 * The controller owns the take lifecycle: press starts a take (after the
 * permission and connectivity gates), partial results stream into the state,
 * release stops the take and inserts the final transcript once, and cancel
 * discards it. Adapters are injected; this module never touches a native API.
 */

import type {
  SpeechAdapter,
  SpeechError,
  SpeechPermissionState,
  SpeechResult,
  SpeechSession,
} from "./adapter";

export type DictationPhase =
  | "idle"
  | "requesting-permission"
  | "listening"
  | "denied"
  | "offline"
  | "unavailable"
  | "error";

export interface DictationState {
  phase: DictationPhase;
  permission: SpeechPermissionState;
  /** Partial or final transcript of the current (or last) take. */
  transcript: string;
  error?: string;
  /** True while a press is active, including the permission prompt. */
  holding: boolean;
}

export interface DictationControllerOptions {
  adapter: SpeechAdapter;
  /** Connectivity gate; defaults to navigator.onLine (online when unknown). */
  isOnline?: () => boolean;
  language?: string;
  /** Called once per take with the final transcript. */
  onTranscript?: (transcript: string) => void;
  onStateChange?: (state: DictationState) => void;
}

export interface DictationController {
  getState(): DictationState;
  subscribe(listener: (state: DictationState) => void): () => void;
  /** Hold-to-talk press. Idempotent while a take is active. */
  press(): Promise<void>;
  /** Release: stop, then insert the transcript. */
  release(): Promise<void>;
  /** Discard the take without inserting anything. */
  cancel(): Promise<void>;
}

function defaultIsOnline(): boolean {
  if (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean") {
    return navigator.onLine;
  }
  return true;
}

function errorOf(error: unknown): SpeechError {
  if (error instanceof Error) {
    if (error.name === "NotAllowedError") {
      return { code: "not-allowed", message: "Microphone access was denied." };
    }
    if (error.name === "SpeechUnavailableError") {
      return { code: "unavailable", message: error.message };
    }
    return { code: "unknown", message: error.message || "Speech recognition failed." };
  }
  return { code: "unknown", message: "Speech recognition failed." };
}

export function createDictationController(
  options: DictationControllerOptions,
): DictationController {
  const { adapter } = options;
  const isOnline = options.isOnline ?? defaultIsOnline;
  const listeners = new Set<(state: DictationState) => void>();

  let state: DictationState = {
    phase: "idle",
    permission: "prompt",
    transcript: "",
    holding: false,
  };
  let session: SpeechSession | null = null;
  let take = 0;
  let settled = true;
  let holding = false;
  let finalTranscript = "";
  let partialTranscript = "";

  const transcript = () => finalTranscript || partialTranscript;

  const emit = () => {
    const snapshot: DictationState = { ...state };
    for (const listener of listeners) listener(snapshot);
    options.onStateChange?.(snapshot);
  };
  const patch = (next: Partial<DictationState>) => {
    state = { ...state, ...next };
    emit();
  };

  const resetTake = () => {
    finalTranscript = "";
    partialTranscript = "";
  };

  const complete = () => {
    if (settled) return;
    settled = true;
    holding = false;
    session = null;
    const text = transcript().trim();
    resetTake();
    patch({ phase: "idle", holding: false, transcript: text, error: undefined });
    if (text) options.onTranscript?.(text);
  };

  const fail = (error: SpeechError) => {
    if (settled) return;
    settled = true;
    holding = false;
    session = null;
    resetTake();
    const phase: DictationPhase =
      error.code === "not-allowed"
        ? "denied"
        : error.code === "unavailable"
          ? "unavailable"
          : "error";
    patch({
      phase,
      holding: false,
      transcript: "",
      error: error.message,
      permission: error.code === "not-allowed" ? "denied" : state.permission,
    });
  };

  const onResult = (id: number, result: SpeechResult) => {
    if (id !== take || settled) return;
    if (result.isFinal) finalTranscript = result.transcript;
    else if (!finalTranscript) partialTranscript = result.transcript;
    patch({ transcript: transcript() });
    if (result.isFinal) complete();
  };

  const onError = (id: number, error: SpeechError) => {
    if (id !== take || settled) return;
    fail(error);
  };

  const onEnd = (id: number) => {
    if (id !== take || settled) return;
    complete();
  };

  const press = async (): Promise<void> => {
    if (holding) return;
    if (!isOnline()) {
      patch({ phase: "offline", holding: false, transcript: "", error: undefined });
      return;
    }
    if (!adapter.available) {
      patch({
        phase: "unavailable",
        holding: false,
        transcript: "",
        error: adapter.reason,
      });
      return;
    }

    const id = ++take;
    settled = false;
    holding = true;
    resetTake();
    patch({ phase: "requesting-permission", holding: true, transcript: "", error: undefined });

    let permission;
    try {
      permission = await adapter.checkPermission();
    } catch {
      permission = { state: "unavailable" as SpeechPermissionState };
    }
    if (id !== take || !holding) return;
    patch({ permission: permission.state });
    if (permission.state === "denied") {
      settled = true;
      holding = false;
      patch({ phase: "denied", holding: false });
      return;
    }
    if (permission.state === "unavailable") {
      settled = true;
      holding = false;
      patch({ phase: "unavailable", holding: false, error: adapter.reason });
      return;
    }
    if (permission.state === "prompt") {
      let requested;
      try {
        requested = await adapter.requestPermission();
      } catch {
        requested = { state: "unavailable" as SpeechPermissionState };
      }
      if (id !== take || !holding) return;
      patch({ permission: requested.state });
      if (requested.state === "denied") {
        settled = true;
        holding = false;
        patch({ phase: "denied", holding: false });
        return;
      }
      if (requested.state === "unavailable") {
        settled = true;
        holding = false;
        patch({ phase: "unavailable", holding: false, error: adapter.reason });
        return;
      }
      // `prompt` here means the platform prompts on start (Web Speech).
    }

    try {
      const created = await adapter.start(
        {
          onResult: (result) => onResult(id, result),
          onError: (error) => onError(id, error),
          onEnd: () => onEnd(id),
        },
        { language: options.language },
      );
      if (id !== take || !holding) {
        await created.cancel();
        return;
      }
      session = created;
      patch({ phase: "listening", holding: true });
    } catch (error) {
      if (id !== take) return;
      fail(errorOf(error));
    }
  };

  const release = async (): Promise<void> => {
    if (!holding) return;
    holding = false;
    patch({ holding: false });
    if (settled) return;
    const active = session;
    if (!active) {
      // Released during the permission prompt: the pending press bails out.
      settled = true;
      patch({ phase: "idle", holding: false, transcript: transcript() });
      return;
    }
    try {
      await active.stop();
    } catch (error) {
      if (!settled) fail(errorOf(error));
    }
    if (!settled) complete();
  };

  const cancel = async (): Promise<void> => {
    holding = false;
    settled = true;
    take += 1;
    const active = session;
    session = null;
    resetTake();
    patch({ phase: "idle", holding: false, transcript: "", error: undefined });
    if (active) {
      try {
        await active.cancel();
      } catch {
        /* cancellation is best effort */
      }
    }
  };

  return {
    getState: () => ({ ...state }),
    subscribe(listener) {
      listeners.add(listener);
      listener({ ...state });
      return () => {
        listeners.delete(listener);
      };
    },
    press,
    release,
    cancel,
  };
}

// ---------------------------------------------------------------------------
// Composer insertion
// ---------------------------------------------------------------------------

export interface ComposerField {
  value: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
}

export interface ComposerInsertion {
  value: string;
  cursor: number;
}

/**
 * Inserts a transcript at the selection (or appends at the end), adds a single
 * separating space only where words would otherwise run together, and
 * normalises CRLF. An empty transcript leaves the field untouched.
 */
export function insertTranscript(
  field: ComposerField,
  transcript: string,
): ComposerInsertion {
  const text = transcript.replace(/\r\n?/g, "\n").trim();
  const value = field.value ?? "";
  if (!text) {
    const cursor = field.selectionEnd ?? field.selectionStart ?? value.length;
    return { value, cursor };
  }
  const start = Math.max(
    0,
    Math.min(value.length, field.selectionStart ?? value.length),
  );
  const end = Math.max(
    start,
    Math.min(value.length, field.selectionEnd ?? start),
  );
  const before = value.slice(0, start);
  const after = value.slice(end);
  const prefix = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const suffix =
    after.length > 0 && !/^\s/.test(after) && !/[\s\n]$/.test(text) ? " " : "";
  const inserted = prefix + text + suffix;
  return {
    value: before + inserted + after,
    cursor: before.length + prefix.length + text.length,
  };
}
