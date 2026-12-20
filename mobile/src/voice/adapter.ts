/**
 * Injectable speech-recognition adapter for dictation.
 *
 * The shell can supply the native Capacitor speech plugin, a browser Web
 * Speech implementation, or nothing at all. A missing implementation is
 * reported honestly as unavailable; the composer still accepts keyboard
 * dictation, which needs no permission and no code.
 *
 * No native plugin is imported at module load. The default loader attempts a
 * dynamic import and falls back when the package is not installed.
 */

import {
  removePluginListener,
  type PluginListenerHandleLike,
} from "../native/plugin-handle";

export type SpeechPermissionState = "granted" | "denied" | "prompt" | "unavailable";

export interface SpeechPermissionStatus {
  state: SpeechPermissionState;
  detail?: string;
}

export type SpeechMode = "on-device" | "cloud" | "unknown";

export type SpeechErrorCode =
  | "not-allowed"
  | "no-speech"
  | "network"
  | "aborted"
  | "unavailable"
  | "busy"
  | "unknown";

export interface SpeechError {
  code: SpeechErrorCode;
  message: string;
}

export interface SpeechResult {
  transcript: string;
  isFinal: boolean;
  confidence?: number;
}

export interface SpeechSessionHandlers {
  onResult(result: SpeechResult): void;
  onError(error: SpeechError): void;
  onEnd(): void;
}

export interface SpeechStartOptions {
  language?: string;
  /** Prefer on-device recognition when the platform supports it. */
  onDevice?: boolean;
}

/**
 * One active recognition take. `stop()` resolves once the take is fully
 * stopped and every final result has been delivered; `cancel()` discards the
 * take without delivering results.
 */
export interface SpeechSession {
  readonly mode: SpeechMode;
  stop(): Promise<void>;
  cancel(): Promise<void>;
}

export interface SpeechAdapter {
  readonly kind: "native" | "web" | "unavailable";
  readonly available: boolean;
  readonly reason?: string;
  checkPermission(): Promise<SpeechPermissionStatus>;
  requestPermission(): Promise<SpeechPermissionStatus>;
  start(
    handlers: SpeechSessionHandlers,
    options?: SpeechStartOptions,
  ): Promise<SpeechSession>;
}

export class SpeechUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpeechUnavailableError";
  }
}

export function normalizeSpeechPermission(
  value: string | undefined,
): SpeechPermissionState {
  switch ((value ?? "").toLowerCase()) {
    case "granted":
      return "granted";
    case "denied":
    case "restricted":
      return "denied";
    case "prompt":
    case "prompt-with-rationale":
    case "ask":
      return "prompt";
    default:
      return "unavailable";
  }
}

/** Honest adapter for shells without a speech implementation. */
export function createUnavailableSpeechAdapter(
  reason = "Speech recognition is not available in this build. Use the keyboard microphone.",
): SpeechAdapter {
  return {
    kind: "unavailable",
    available: false,
    reason,
    async checkPermission() {
      return { state: "unavailable", detail: reason };
    },
    async requestPermission() {
      return { state: "unavailable", detail: reason };
    },
    async start() {
      throw new SpeechUnavailableError(reason);
    },
  };
}

// ---------------------------------------------------------------------------
// Native plugin adapter
// ---------------------------------------------------------------------------

export interface CapacitorSpeechPluginLike {
  available(): Promise<{ available?: boolean }>;
  checkPermissions(): Promise<{ speechRecognition?: string }>;
  requestPermissions(): Promise<{ speechRecognition?: string }>;
  start(options: {
    language?: string;
    maxResults?: number;
    partialResults?: boolean;
    popup?: boolean;
  }): Promise<{ matches?: string[] } | void>;
  stop(): Promise<void>;
  addListener(
    eventName: "partialResults",
    listener: (data: { partialResults?: string; matches?: string[] }) => void,
  ): PluginListenerHandleLike;
  addListener(
    eventName: "listeningState",
    listener: (data: { status?: string }) => void,
  ): PluginListenerHandleLike;
}

async function pluginPermission(
  plugin: CapacitorSpeechPluginLike,
  request: boolean,
): Promise<SpeechPermissionStatus> {
  try {
    const availability = await plugin.available();
    if (availability?.available === false) {
      return { state: "unavailable", detail: "Speech recognition is not available on this device." };
    }
  } catch {
    /* availability is advisory; continue with the permission check */
  }
  const status = request
    ? await plugin.requestPermissions()
    : await plugin.checkPermissions();
  return { state: normalizeSpeechPermission(status?.speechRecognition) };
}

/** Adapter over the Capacitor speech-recognition plugin shape (MIT). */
export function createCapacitorSpeechAdapter(
  plugin: CapacitorSpeechPluginLike,
): SpeechAdapter {
  return {
    kind: "native",
    available: true,
    checkPermission: () => pluginPermission(plugin, false),
    requestPermission: () => pluginPermission(plugin, true),
    async start(handlers, options = {}) {
      let settled = false;
      let cancelled = false;
      let lastTranscript = "";
      const handles: PluginListenerHandleLike[] = [];

      const cleanup = () => {
        for (const handle of handles) removePluginListener(handle);
        handles.length = 0;
      };
      const finish = (result?: SpeechResult, error?: SpeechError) => {
        if (settled) return;
        settled = true;
        if (result) handlers.onResult(result);
        if (error) handlers.onError(error);
        handlers.onEnd();
        cleanup();
      };

      handles.push(
        plugin.addListener("partialResults", (data) => {
          if (settled || cancelled) return;
          const transcript = data.partialResults ?? data.matches?.[0] ?? "";
          if (!transcript) return;
          lastTranscript = transcript;
          handlers.onResult({ transcript, isFinal: false });
        }),
      );
      handles.push(
        plugin.addListener("listeningState", (data) => {
          if (settled || cancelled) return;
          if (data.status === "stopped") {
            finish(
              lastTranscript
                ? { transcript: lastTranscript, isFinal: true }
                : undefined,
            );
          }
        }),
      );

      try {
        const started = await plugin.start({
          language: options.language,
          maxResults: 1,
          partialResults: true,
          popup: false,
        });
        if (cancelled || settled) {
          // A take cancelled while start was in flight must not deliver.
        } else if (started && Array.isArray(started.matches) && started.matches.length > 0) {
          lastTranscript = started.matches[0];
          finish({ transcript: lastTranscript, isFinal: true });
        }
      } catch (error) {
        finish(undefined, {
          code: "unknown",
          message: error instanceof Error ? error.message : "Speech recognition failed.",
        });
      }

      return {
        mode: options.onDevice ? "on-device" : "unknown",
        async stop() {
          try {
            await plugin.stop();
          } finally {
            finish(
              lastTranscript
                ? { transcript: lastTranscript, isFinal: true }
                : undefined,
            );
          }
        },
        async cancel() {
          cancelled = true;
          try {
            await plugin.stop();
          } finally {
            if (!settled) {
              settled = true;
              cleanup();
            }
          }
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Web Speech adapter
// ---------------------------------------------------------------------------

export interface WebSpeechAlternativeLike {
  transcript: string;
  confidence?: number;
}

export interface WebSpeechResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: WebSpeechAlternativeLike;
}

export interface WebSpeechResultListLike {
  readonly length: number;
  [index: number]: WebSpeechResultLike;
}

export interface WebSpeechResultEventLike {
  resultIndex: number;
  results: WebSpeechResultListLike;
}

export interface WebSpeechErrorEventLike {
  error: string;
  message?: string;
}

export interface WebSpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: WebSpeechResultEventLike) => void) | null;
  onerror: ((event: WebSpeechErrorEventLike) => void) | null;
  onend: (() => void) | null;
}

export interface WebSpeechAdapterOptions {
  /** `null` forces the unavailable path; omitted reads the browser globals. */
  recognitionFactory?: (() => WebSpeechRecognitionLike | null) | null;
}

function defaultRecognitionFactory(): WebSpeechRecognitionLike | null {
  if (typeof globalThis === "undefined") return null;
  const scope = globalThis as unknown as {
    SpeechRecognition?: new () => WebSpeechRecognitionLike;
    webkitSpeechRecognition?: new () => WebSpeechRecognitionLike;
  };
  const Constructor = scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
  return Constructor ? new Constructor() : null;
}

function mapWebSpeechError(event: WebSpeechErrorEventLike): SpeechError {
  switch (event.error) {
    case "not-allowed":
    case "service-not-allowed":
      return { code: "not-allowed", message: "Microphone access was denied." };
    case "no-speech":
      return { code: "no-speech", message: "No speech was heard." };
    case "network":
      return { code: "network", message: "Speech recognition needs a connection." };
    case "aborted":
      return { code: "aborted", message: "Dictation was cancelled." };
    case "audio-capture":
      return { code: "unavailable", message: "No microphone was found." };
    default:
      return {
        code: "unknown",
        message: event.message || "Speech recognition failed.",
      };
  }
}

/**
 * Web Speech adapter. Best-effort only: the API is unreliable in embedded
 * WebViews (notably iOS), so callers must keep keyboard dictation available.
 */
export function createWebSpeechAdapter(
  options: WebSpeechAdapterOptions = {},
): SpeechAdapter {
  const factory =
    options.recognitionFactory === undefined
      ? defaultRecognitionFactory
      : options.recognitionFactory;

  let support: boolean | null = null;
  const isSupported = (): boolean => {
    if (support === null) {
      support = Boolean(factory && factory() !== null);
    }
    return support;
  };
  let denied = false;

  return {
    kind: "web",
    get available() {
      return isSupported();
    },
    get reason() {
      return isSupported() ? undefined : "This browser has no speech recognition.";
    },
    async checkPermission() {
      if (!isSupported()) {
        return { state: "unavailable", detail: "This browser has no speech recognition." };
      }
      if (denied) return { state: "denied", detail: "Microphone access was denied." };
      return {
        state: "prompt",
        detail: "The browser asks for microphone access when dictation starts.",
      };
    },
    async requestPermission() {
      // Web Speech has no permission-request call; the prompt happens on start.
      if (!isSupported()) {
        return { state: "unavailable", detail: "This browser has no speech recognition." };
      }
      if (denied) return { state: "denied", detail: "Microphone access was denied." };
      return {
        state: "prompt",
        detail: "Starting dictation triggers the browser microphone prompt.",
      };
    },
    async start(handlers, startOptions = {}) {
      const recognition = factory?.() ?? null;
      if (!recognition) {
        throw new SpeechUnavailableError("This browser has no speech recognition.");
      }
      recognition.lang = startOptions.language ?? "";
      recognition.continuous = false;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;

      let settled = false;
      let cancelled = false;
      let resolveClosed: () => void = () => {};
      const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      const finish = (result?: SpeechResult, error?: SpeechError) => {
        if (settled) return;
        settled = true;
        if (result) handlers.onResult(result);
        if (error) handlers.onError(error);
        handlers.onEnd();
        resolveClosed();
      };

      recognition.onresult = (event) => {
        if (settled || cancelled) return;
        let interim = "";
        let final = "";
        for (let index = event.resultIndex; index < event.results.length; index += 1) {
          const result = event.results[index];
          const transcript = result?.[0]?.transcript ?? "";
          if (result?.isFinal) final += transcript;
          else interim += transcript;
        }
        if (interim) handlers.onResult({ transcript: interim, isFinal: false });
        if (final) finish({ transcript: final, isFinal: true });
      };
      recognition.onerror = (event) => {
        if (settled || cancelled) return;
        if (event.error === "not-allowed" || event.error === "service-not-allowed") {
          denied = true;
        }
        if (event.error === "aborted") {
          settled = true;
          handlers.onEnd();
          resolveClosed();
          return;
        }
        finish(undefined, mapWebSpeechError(event));
      };
      recognition.onend = () => {
        if (!settled && !cancelled) {
          settled = true;
          handlers.onEnd();
        }
        resolveClosed();
      };

      try {
        recognition.start();
      } catch (error) {
        settled = true;
        throw error instanceof Error ? error : new Error("Speech recognition could not start.");
      }

      return {
        mode: "unknown",
        async stop() {
          if (settled || cancelled) return;
          try {
            recognition.stop();
          } catch {
            resolveClosed();
          }
          await closed;
        },
        async cancel() {
          cancelled = true;
          try {
            recognition.abort();
          } catch {
            /* abort is best effort */
          }
          resolveClosed();
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Auto selection
// ---------------------------------------------------------------------------

export interface AutoSpeechAdapterOptions {
  /** Injected native plugin loader; defaults to a dynamic import. */
  loadNative?: () => Promise<CapacitorSpeechPluginLike | null>;
  /** Injected Web Speech factory; defaults to the browser globals. */
  createWeb?: (() => WebSpeechRecognitionLike | null) | null;
}

async function loadCapacitorSpeechPlugin(): Promise<CapacitorSpeechPluginLike | null> {
  try {
    const specifier = "@capacitor-community/speech-recognition";
    const module = (await import(/* @vite-ignore */ specifier)) as {
      SpeechRecognition?: CapacitorSpeechPluginLike;
    };
    return module?.SpeechRecognition ?? null;
  } catch {
    return null;
  }
}

/**
 * Picks the best available adapter: native plugin, then Web Speech, then an
 * honest unavailable adapter. Never throws for a missing plugin.
 */
export async function createAutoSpeechAdapter(
  options: AutoSpeechAdapterOptions = {},
): Promise<SpeechAdapter> {
  const loadNative = options.loadNative ?? loadCapacitorSpeechPlugin;
  try {
    const plugin = await loadNative();
    if (plugin) return createCapacitorSpeechAdapter(plugin);
  } catch {
    /* fall through to the web implementation */
  }
  const web = createWebSpeechAdapter({ recognitionFactory: options.createWeb });
  if (web.available) return web;
  return createUnavailableSpeechAdapter();
}
