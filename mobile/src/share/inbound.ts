/**
 * Inbound share boundary (Android share intent in the native shell).
 *
 * A small native plugin turns `ACTION_SEND` / `ACTION_VIEW` intents into a
 * plain {@link InboundIntent}. This module validates that intent before any of
 * it reaches the composer: URLs must be http(s), text is bounded and stripped
 * of control characters, files are capped at 20 MiB and restricted to the
 * accepted types, and file names are reduced to a basename.
 *
 * The source is injectable, so the flow is testable without a device.
 */

import {
  ATTACHMENT_MAX_BYTES,
  DEFAULT_ATTACHMENT_TYPES,
  formatBytes,
  sanitizeFileName,
  validateAttachment,
  type AttachmentFile,
} from "../files/attachment";
import {
  removePluginListener,
  type PluginListenerHandleLike,
} from "../native/plugin-handle";

export const INBOUND_MAX_TEXT_BYTES = 64 * 1024;

export interface InboundIntentFile {
  name?: string;
  type?: string;
  size?: number;
  uri?: string;
}

/** Plain projection of a native share intent. */
export interface InboundIntent {
  /** Stable id from the native side; used to dedupe pending + listener delivery. */
  id?: string;
  /** Android action, e.g. `android.intent.action.SEND`. */
  action?: string;
  /** Mime type from the intent, e.g. `text/plain` or `image/*`. */
  type?: string;
  text?: string;
  url?: string;
  file?: InboundIntentFile;
}

export type InboundShare =
  | { kind: "text"; text: string }
  | { kind: "url"; url: string }
  | { kind: "file"; file: AttachmentFile };

export type InboundRejectCode =
  | "empty"
  | "unsupported-action"
  | "invalid-url"
  | "text-too-large"
  | "too-large"
  | "unsupported-type"
  | "invalid-file"
  | "mime-mismatch"
  | "cancelled";

export type InboundResult =
  | { ok: true; share: InboundShare }
  | { ok: false; code: InboundRejectCode; message: string };

export interface InboundLimits {
  maxBytes?: number;
  allowedTypes?: readonly string[];
  maxTextBytes?: number;
}

const ALLOWED_ACTIONS = new Set(["SEND", "SEND_MULTIPLE", "VIEW", "PROCESS_TEXT"]);

function normalizeAction(action: string | undefined): string | null {
  if (!action) return null;
  const tail = action.split(".").pop() ?? action;
  return tail.trim().toUpperCase();
}

function byteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).length;
  if (typeof Buffer !== "undefined") return Buffer.byteLength(text, "utf8");
  return text.length;
}

/** Strips NUL and C0 controls (keeping tab and newline) and normalises CRLF. */
export function sanitizeSharedText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim();
}

function parseHttpUrl(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return candidate;
  } catch {
    return null;
  }
}

function looksLikeUrl(text: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(text) || /^www\./i.test(text);
}

function mimeMatches(intentType: string | undefined, fileType: string): boolean {
  const wanted = (intentType ?? "").split(";")[0].trim().toLowerCase();
  if (!wanted || wanted === "*/*") return true;
  const actual = fileType.split(";")[0].trim().toLowerCase();
  if (!actual) return false;
  if (wanted.endsWith("/*")) return actual.startsWith(wanted.slice(0, -1));
  return wanted === actual;
}

/**
 * Validates one inbound intent. Returns a share suitable for the composer or
 * a typed rejection; never returns a partially validated payload.
 */
export function parseInboundIntent(
  intent: InboundIntent,
  limits: InboundLimits = {},
): InboundResult {
  if (!intent) {
    return { ok: false, code: "empty", message: "The shared intent was empty." };
  }
  const action = normalizeAction(intent.action);
  if (action && !ALLOWED_ACTIONS.has(action)) {
    return {
      ok: false,
      code: "unsupported-action",
      message: `The ${action} action is not supported for sharing.`,
    };
  }

  const maxBytes = limits.maxBytes ?? ATTACHMENT_MAX_BYTES;
  const allowedTypes = limits.allowedTypes ?? DEFAULT_ATTACHMENT_TYPES;
  const maxTextBytes = limits.maxTextBytes ?? INBOUND_MAX_TEXT_BYTES;

  // Files win when present: an intent that carries a stream is a file share.
  if (intent.file) {
    const raw = intent.file;
    const name = sanitizeFileName(raw.name) || "shared-file";
    const type = (raw.type ?? intent.type ?? "").split(";")[0].trim().toLowerCase();
    if (!mimeMatches(intent.type, type)) {
      return {
        ok: false,
        code: "mime-mismatch",
        message: "The shared file does not match the intent type.",
      };
    }
    const file: AttachmentFile = {
      name,
      type,
      size: typeof raw.size === "number" ? raw.size : Number.NaN,
      uri: raw.uri,
    };
    if (!Number.isFinite(file.size) || file.size <= 0) {
      return {
        ok: false,
        code: "invalid-file",
        message: "The shared file has no readable size.",
      };
    }
    if (file.size > maxBytes) {
      return {
        ok: false,
        code: "too-large",
        message: `The shared file is ${formatBytes(file.size)}; the limit is ${formatBytes(maxBytes)}.`,
      };
    }
    const validation = validateAttachment(file, { maxBytes, allowedTypes });
    if (!validation.ok) {
      return {
        ok: false,
        code: validation.code === "too-large" ? "too-large" : "unsupported-type",
        message: validation.message,
      };
    }
    return { ok: true, share: { kind: "file", file: validation.file } };
  }

  if (intent.url !== undefined) {
    const url = parseHttpUrl(intent.url.trim());
    if (!url) {
      return {
        ok: false,
        code: "invalid-url",
        message: "Only http and https links can be shared.",
      };
    }
    return { ok: true, share: { kind: "url", url } };
  }

  const text = sanitizeSharedText(intent.text ?? "");
  if (!text) {
    return { ok: false, code: "empty", message: "The shared intent had no content." };
  }
  if (byteLength(text) > maxTextBytes) {
    return {
      ok: false,
      code: "text-too-large",
      message: `The shared text is larger than ${formatBytes(maxTextBytes)}.`,
    };
  }
  // A single URL-looking token is validated as a URL, never inserted blindly.
  if (!/\s/.test(text) && looksLikeUrl(text)) {
    const url = parseHttpUrl(text);
    if (!url) {
      return {
        ok: false,
        code: "invalid-url",
        message: "Only http and https links can be shared.",
      };
    }
    return { ok: true, share: { kind: "url", url } };
  }
  return { ok: true, share: { kind: "text", text } };
}

// ---------------------------------------------------------------------------
// Intent source boundary
// ---------------------------------------------------------------------------

export interface ShareIntentSource {
  getPendingIntent(): Promise<InboundIntent | null>;
  clearPendingIntent?(): Promise<void>;
  addListener?(
    listener: (intent: InboundIntent) => void,
  ): PluginListenerHandleLike;
}

export interface InboundShareControllerOptions {
  source: ShareIntentSource;
  onShare(share: InboundShare): void | Promise<void>;
  onReject?(rejection: {
    code: InboundRejectCode;
    message: string;
    intent: InboundIntent;
  }): void;
  limits?: InboundLimits;
}

export interface InboundShareController {
  /** Subscribes, then drains one pending intent. Idempotent while running. */
  start(): Promise<void>;
  /** Removes the listener; pending draining stops before the next handoff. */
  stop(): void;
  /** Validates and forwards one intent. Intents are handled in order. */
  handle(intent: InboundIntent): Promise<InboundResult>;
  isRunning(): boolean;
}

const SEEN_ID_LIMIT = 32;

/**
 * Serialises inbound intents, validates each one, and hands only accepted
 * shares to `onShare`. Intent ids are deduped because the pending intent and
 * the listener can deliver the same share twice.
 */
export function createInboundShareController(
  options: InboundShareControllerOptions,
): InboundShareController {
  const { source } = options;
  let running = false;
  let stopped = false;
  let handle: PluginListenerHandleLike = null;
  let chain: Promise<unknown> = Promise.resolve();
  const seen = new Map<string, InboundResult>();

  const process = async (intent: InboundIntent): Promise<InboundResult> => {
    if (intent.id && seen.has(intent.id)) {
      return seen.get(intent.id) as InboundResult;
    }
    const result = parseInboundIntent(intent, options.limits);
    if (intent.id) {
      seen.set(intent.id, result);
      if (seen.size > SEEN_ID_LIMIT) {
        const oldest = seen.keys().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
    }
    if (result.ok) {
      if (!stopped) await options.onShare(result.share);
    } else {
      if (!stopped) {
        options.onReject?.({
          code: result.code,
          message: result.message,
          intent,
        });
      }
    }
    return result;
  };

  const enqueue = (intent: InboundIntent): Promise<InboundResult> => {
    const next = chain.then(() => process(intent));
    chain = next.catch(() => undefined);
    return next;
  };

  return {
    isRunning: () => running,
    async start() {
      if (running) return;
      running = true;
      stopped = false;
      if (source.addListener) {
        handle = source.addListener((intent) => {
          void enqueue(intent);
        });
      }
      let pending: InboundIntent | null = null;
      try {
        pending = await source.getPendingIntent();
      } catch {
        pending = null;
      }
      if (pending) {
        try {
          await enqueue(pending);
        } finally {
          try {
            await source.clearPendingIntent?.();
          } catch {
            /* clearing is best effort; the native side may retry */
          }
        }
      }
    },
    stop() {
      running = false;
      stopped = true;
      removePluginListener(handle);
      handle = null;
    },
    handle: enqueue,
  };
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

export interface ShareIntentPluginLike {
  getPendingShare(): Promise<InboundIntent | null>;
  clearPendingShare?(): Promise<void>;
  addListener(
    eventName: "shareReceived",
    listener: (intent: InboundIntent) => void,
  ): PluginListenerHandleLike;
}

/** Plugin-shaped source; the shell supplies the custom Android intent plugin. */
export function createPluginShareIntentSource(
  plugin: ShareIntentPluginLike,
): ShareIntentSource {
  return {
    getPendingIntent: () => plugin.getPendingShare(),
    clearPendingIntent: plugin.clearPendingShare
      ? () => plugin.clearPendingShare?.() ?? Promise.resolve()
      : undefined,
    addListener: (listener) => plugin.addListener("shareReceived", listener),
  };
}

export interface ManualShareIntentSource extends ShareIntentSource {
  /** Queues an intent as if it had arrived while the app was closed. */
  enqueue(intent: InboundIntent): void;
  /** Delivers an intent to the active listener, as a live intent would. */
  emit(intent: InboundIntent): void;
  pendingCount(): number;
}

/** Deterministic source for tests and the local dev harness. */
export function createManualShareIntentSource(
  initial: InboundIntent[] = [],
): ManualShareIntentSource {
  const pending = [...initial];
  const listeners = new Set<(intent: InboundIntent) => void>();
  let handle: PluginListenerHandleLike = null;
  return {
    async getPendingIntent() {
      return pending.shift() ?? null;
    },
    async clearPendingIntent() {
      pending.length = 0;
    },
    addListener(listener) {
      listeners.add(listener);
      const listenerHandle = {
        remove: () => {
          listeners.delete(listener);
          if (handle === listenerHandle) handle = null;
        },
      };
      handle = listenerHandle;
      return listenerHandle;
    },
    enqueue(intent) {
      pending.push(intent);
    },
    emit(intent) {
      for (const listener of [...listeners]) listener(intent);
    },
    pendingCount: () => pending.length,
  };
}
