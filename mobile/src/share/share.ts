/**
 * Share-out boundary.
 *
 * Validates one payload (text, URL and/or files, 20 MiB total) and hands it to
 * an injected adapter: the Web Share API in the PWA, the Capacitor Share
 * plugin in the native shell, or an honest unavailable adapter when neither
 * exists. No plugin is imported at module load.
 */

import {
  ATTACHMENT_MAX_BYTES,
  formatBytes,
  validateAttachment,
  type AttachmentFile,
  type AttachmentLimits,
} from "../files/attachment";

export const SHARE_MAX_TEXT_BYTES = 64 * 1024;
export const SHARE_MAX_URL_LENGTH = 2048;
export const SHARE_MAX_TITLE_LENGTH = 256;

export interface SharePayload {
  title?: string;
  text?: string;
  url?: string;
  files?: readonly AttachmentFile[];
}

export interface NormalizedSharePayload {
  title?: string;
  text?: string;
  url?: string;
  files: AttachmentFile[];
  totalBytes: number;
}

export type ShareValidationCode =
  | "empty"
  | "invalid-title"
  | "text-too-large"
  | "invalid-url"
  | "file-too-large"
  | "unsupported-file"
  | "invalid-file";

export type ShareValidation =
  | { ok: true; payload: NormalizedSharePayload }
  | { ok: false; code: ShareValidationCode; message: string };

function byteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text).length;
  if (typeof Buffer !== "undefined") return Buffer.byteLength(text, "utf8");
  return text.length;
}

function normalizeText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  return text.replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
}

/** Validates and normalises a share-out payload. */
export function validateSharePayload(
  payload: SharePayload,
  limits: AttachmentLimits = {},
): ShareValidation {
  const maxBytes = limits.maxBytes ?? ATTACHMENT_MAX_BYTES;
  const title = payload.title?.trim();
  if (title && title.length > SHARE_MAX_TITLE_LENGTH) {
    return {
      ok: false,
      code: "invalid-title",
      message: `The share title is longer than ${SHARE_MAX_TITLE_LENGTH} characters.`,
    };
  }

  const text = normalizeText(payload.text);
  if (text && byteLength(text) > SHARE_MAX_TEXT_BYTES) {
    return {
      ok: false,
      code: "text-too-large",
      message: `The shared text is larger than ${formatBytes(SHARE_MAX_TEXT_BYTES)}.`,
    };
  }

  let url: string | undefined;
  if (payload.url !== undefined) {
    const candidate = payload.url.trim();
    if (candidate.length > SHARE_MAX_URL_LENGTH) {
      return { ok: false, code: "invalid-url", message: "The shared URL is too long." };
    }
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return { ok: false, code: "invalid-url", message: "The shared URL is not valid." };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        code: "invalid-url",
        message: "Only http and https links can be shared.",
      };
    }
    url = candidate;
  }

  const files: AttachmentFile[] = [];
  let totalBytes = 0;
  for (const file of payload.files ?? []) {
    const validation = validateAttachment(file, { ...limits, maxBytes });
    if (!validation.ok) {
      const code =
        validation.code === "too-large"
          ? ("file-too-large" as const)
          : validation.code === "unsupported-type"
            ? ("unsupported-file" as const)
            : ("invalid-file" as const);
      return { ok: false, code, message: validation.message };
    }
    totalBytes += validation.file.size;
    files.push(validation.file);
  }
  if (totalBytes > maxBytes) {
    return {
      ok: false,
      code: "file-too-large",
      message: `The attachments total ${formatBytes(totalBytes)}; the limit is ${formatBytes(maxBytes)}.`,
    };
  }

  if (!text && !url && files.length === 0) {
    return { ok: false, code: "empty", message: "There is nothing to share." };
  }

  return {
    ok: true,
    payload: {
      title,
      text,
      url,
      files,
      totalBytes,
    },
  };
}

export type ShareOutcome = "shared" | "cancelled" | "unavailable";

export class ShareValidationError extends Error {
  readonly code: ShareValidationCode;

  constructor(validation: { code: ShareValidationCode; message: string }) {
    super(validation.message);
    this.name = "ShareValidationError";
    this.code = validation.code;
  }
}

export interface ShareAdapter {
  readonly available: boolean;
  /** Why sharing is unavailable, when `available` is false. */
  readonly reason?: string;
  canShare(payload: SharePayload): boolean;
  /**
   * Resolves `shared` when the platform accepted the payload, `cancelled`
   * when the user dismissed it, and `unavailable` when the platform cannot
   * share this payload. Invalid payloads throw {@link ShareValidationError}.
   */
  share(payload: SharePayload): Promise<ShareOutcome>;
}

export function createUnavailableShareAdapter(
  reason = "Sharing is not available in this build.",
): ShareAdapter {
  return {
    available: false,
    reason,
    canShare: () => false,
    async share() {
      return "unavailable";
    },
  };
}

// ---------------------------------------------------------------------------
// Web Share adapter
// ---------------------------------------------------------------------------

export interface NavigatorShareLike {
  share?: (data: {
    title?: string;
    text?: string;
    url?: string;
    files?: unknown[];
  }) => Promise<void>;
  canShare?: (data: { text?: string; url?: string; files?: unknown[] }) => boolean;
}

export interface WebShareAdapterOptions {
  navigator?: NavigatorShareLike | null;
  /** Converts an attachment to a web `File`; files cannot be shared without it. */
  toFile?: (file: AttachmentFile) => unknown | null;
}

function readNavigator(): NavigatorShareLike | null {
  if (typeof navigator === "undefined") return null;
  return navigator as unknown as NavigatorShareLike;
}

export function createWebShareAdapter(
  options: WebShareAdapterOptions = {},
): ShareAdapter {
  const nav = options.navigator === undefined ? readNavigator() : options.navigator;
  const canShareFunction = nav?.canShare;
  const shareFunction = nav?.share;

  const toWebData = (payload: SharePayload) => {
    const data: { title?: string; text?: string; url?: string; files?: unknown[] } = {};
    if (payload.title) data.title = payload.title;
    if (payload.text) data.text = payload.text;
    if (payload.url) data.url = payload.url;
    if (payload.files && payload.files.length > 0 && options.toFile) {
      const files = payload.files
        .map((file) => options.toFile?.(file) ?? null)
        .filter((file): file is NonNullable<typeof file> => file !== null);
      if (files.length > 0) data.files = files;
    }
    return data;
  };

  return {
    available: typeof shareFunction === "function",
    canShare(payload) {
      if (typeof shareFunction !== "function") return false;
      const requestedFiles = payload.files ?? [];
      if (requestedFiles.length > 0 && !options.toFile) return false;
      const data = toWebData(payload);
      const hasFiles = Boolean(data.files && data.files.length > 0);
      if (requestedFiles.length > 0 && (!data.files || data.files.length !== requestedFiles.length)) {
        return false;
      }
      if (hasFiles) {
        if (typeof canShareFunction !== "function") return false;
        return canShareFunction.call(nav, data);
      }
      if (typeof canShareFunction === "function") {
        return canShareFunction.call(nav, { text: data.text, url: data.url });
      }
      return true;
    },
    async share(payload) {
      const validation = validateSharePayload(payload);
      if (!validation.ok) throw new ShareValidationError(validation);
      if (typeof shareFunction !== "function" || !this.canShare(payload)) {
        return "unavailable";
      }
      try {
        await shareFunction.call(nav, toWebData(payload));
        return "shared";
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return "cancelled";
        throw error;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Capacitor Share adapter
// ---------------------------------------------------------------------------

export interface CapacitorSharePluginLike {
  share(options: {
    title?: string;
    text?: string;
    url?: string;
    dialogTitle?: string;
    files?: string[];
  }): Promise<{ activityType?: string }>;
}

function isCancellation(error: unknown): boolean {
  return error instanceof Error && /cancel|abort|dismiss/i.test(`${error.name} ${error.message}`);
}

/** Adapter over the Capacitor Share plugin shape (MIT). */
export function createCapacitorShareAdapter(
  plugin: CapacitorSharePluginLike,
): ShareAdapter {
  return {
    available: true,
    canShare(payload) {
      const validation = validateSharePayload(payload);
      if (!validation.ok) return false;
      return validation.payload.files.every((file) => Boolean(file.uri));
    },
    async share(payload) {
      const validation = validateSharePayload(payload);
      if (!validation.ok) throw new ShareValidationError(validation);
      const { title, text, url, files } = validation.payload;
      const uris = files.map((file) => file.uri).filter((uri): uri is string => Boolean(uri));
      if (uris.length !== files.length) {
        throw new Error("Every shared file needs a content URI.");
      }
      try {
        await plugin.share({
          title,
          text,
          url,
          dialogTitle: title,
          files: uris.length > 0 ? uris : undefined,
        });
        return "shared";
      } catch (error) {
        if (isCancellation(error)) return "cancelled";
        throw error;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Auto selection
// ---------------------------------------------------------------------------

export interface LoadShareAdapterOptions extends WebShareAdapterOptions {
  /** Injected native plugin loader; defaults to a dynamic import. */
  loadNative?: () => Promise<CapacitorSharePluginLike | null>;
}

async function loadCapacitorSharePlugin(): Promise<CapacitorSharePluginLike | null> {
  try {
    const specifier = "@capacitor/share";
    const module = (await import(/* @vite-ignore */ specifier)) as {
      Share?: CapacitorSharePluginLike;
    };
    return module?.Share ?? null;
  } catch {
    return null;
  }
}

/** Prefers the native plugin, then Web Share, then an honest unavailable adapter. */
export async function loadShareAdapter(
  options: LoadShareAdapterOptions = {},
): Promise<ShareAdapter> {
  const loadNative = options.loadNative ?? loadCapacitorSharePlugin;
  try {
    const plugin = await loadNative();
    if (plugin) return createCapacitorShareAdapter(plugin);
  } catch {
    /* fall through to Web Share */
  }
  const web = createWebShareAdapter(options);
  if (web.available) return web;
  return createUnavailableShareAdapter();
}
