/**
 * Share sheet for the current session or an artifact.
 *
 * Builds a small, redacted payload (no tokens, no credentials in links, and
 * no file contents unless the user explicitly chose to include them), shares
 * it through the Web Share API when available, and falls back to the
 * clipboard only when Web Share is unavailable. A dismissed sheet is a no-op:
 * nothing is copied and no error is logged. This module never reads storage
 * and never logs payloads.
 */

export const SHARE_MAX_TITLE_LENGTH = 200;
export const SHARE_MAX_TEXT_BYTES = 64 * 1024;
export const SHARE_MAX_URL_LENGTH = 2048;
export const REDACTED = "[redacted]";

export interface SessionShareSource {
  kind: "session";
  id: string;
  title?: string;
  summary?: string;
  url?: string;
}

export interface ArtifactShareSource {
  kind: "artifact";
  name: string;
  workspaceId?: string;
  path?: string;
  summary?: string;
  url?: string;
  /** Only included when `includeContent: true` is passed explicitly. */
  content?: string;
}

export type ShareSource = SessionShareSource | ArtifactShareSource;

export interface ShareOptions {
  /** Must be explicitly true to include artifact content. Defaults to false. */
  includeContent?: boolean;
  /** Exact known secret values to scrub in addition to pattern matching. */
  extraSecrets?: readonly string[];
}

export interface PreparedSharePayload {
  title: string;
  text: string;
  url?: string;
}

export type PrepareShareResult =
  | { ok: true; payload: PreparedSharePayload }
  | { ok: false; code: "invalid-source" | "invalid-url" | "text-too-large"; message: string };

function byteLength(text: string): number {
  const encoder = (globalThis as { TextEncoder?: new () => { encode(value: string): Uint8Array } })
    .TextEncoder;
  if (typeof encoder === "function") return new encoder().encode(text).length;
  const buffer = (globalThis as { Buffer?: { byteLength(value: string): number } }).Buffer;
  if (buffer && typeof buffer.byteLength === "function") return buffer.byteLength(text);
  return text.length;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const SECRET_KEY_NAMES =
  "api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|passcode|authorization|cookie|session[_-]?id|private[_-]?key|credentials?";

/** Redacts known credential shapes and explicit secret values from text. */
export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let text = input
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "");

  // Whole private-key blocks first, so no line of them survives.
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    REDACTED,
  );

  for (const secret of extraSecrets) {
    if (typeof secret !== "string" || secret.length < 4) continue;
    text = text.replace(new RegExp(escapeRegExp(secret), "g"), REDACTED);
  }

  // Authorization / bearer credentials.
  text = text.replace(
    /\b(?:Authorization\s*:\s*)?(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi,
    REDACTED,
  );

  // key=value / key: "value" assignments.
  text = text.replace(
    new RegExp(
      `(\\b(?:${SECRET_KEY_NAMES})\\b["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s&,;"']+)`,
      "gi",
    ),
    (_match, prefix: string) => `${prefix}${REDACTED}`,
  );

  // Known token prefixes and JWTs.
  text = text.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, REDACTED);
  text = text.replace(/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g, REDACTED);
  text = text.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, REDACTED);
  text = text.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED);
  text = text.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED);
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, REDACTED);
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g,
    REDACTED,
  );

  // Credentials embedded in a URL. Scheme and userinfo are length-bounded so
  // a long token of letters cannot trigger catastrophic backtracking.
  text = text.replace(
    /([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)[^/\s:@]{1,128}:[^/\s@]{1,128}@/g,
    `$1${REDACTED}@`,
  );
  text = text.replace(
    /([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)[^/\s@]{1,128}@/g,
    `$1${REDACTED}@`,
  );

  return text;
}

const SENSITIVE_QUERY_NAME =
  /(token|secret|pass(?:word|code)?|api[-_]?key|apikey|^key$|auth|credential|sig(?:nature)?|^code$|^session$)/i;

/**
 * Returns an http(s) URL with credentials, sensitive query parameters and the
 * fragment removed, or undefined when the URL is unsafe/malformed.
 */
export function sanitizeShareUrl(
  raw: string | undefined,
  extraSecrets: readonly string[] = [],
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const candidate = raw.trim();
  if (candidate === "" || candidate.length > SHARE_MAX_URL_LENGTH) return undefined;
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.length >= 4 && candidate.includes(secret)) {
      return undefined;
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  parsed.username = "";
  parsed.password = "";
  parsed.hash = "";
  for (const key of [...parsed.searchParams.keys()]) {
    if (SENSITIVE_QUERY_NAME.test(key)) parsed.searchParams.delete(key);
  }
  return parsed.toString();
}

function normalizeText(value: string): string {
  return value.replace(/\r\n?/g, "\n").replace(/\u0000/g, "").trim();
}

function truncateTitle(value: string): string {
  if (value.length <= SHARE_MAX_TITLE_LENGTH) return value;
  return `${value.slice(0, SHARE_MAX_TITLE_LENGTH - 1)}…`;
}

/** Builds the redacted payload that will be shared; never touches storage. */
export function prepareSharePayload(
  source: ShareSource,
  options: ShareOptions = {},
): PrepareShareResult {
  if (!source || (source.kind !== "session" && source.kind !== "artifact")) {
    return { ok: false, code: "invalid-source", message: "There is nothing to share." };
  }
  const extraSecrets = options.extraSecrets ?? [];
  const includeContent = options.includeContent === true;

  let rawTitle: string;
  let rawText: string;
  let url: string | undefined;

  if (source.kind === "session") {
    const id = typeof source.id === "string" ? source.id.trim() : "";
    if (id === "") {
      return { ok: false, code: "invalid-source", message: "The session has no id to share." };
    }
    rawTitle = source.title?.trim() || `Dirgha session ${id}`;
    rawText = source.summary?.trim() || `Dirgha session ${id}`;
    if (source.url !== undefined) {
      url = sanitizeShareUrl(source.url, extraSecrets);
      if (url === undefined) {
        return { ok: false, code: "invalid-url", message: "The session link cannot be shared." };
      }
    }
  } else {
    const name = typeof source.name === "string" ? source.name.trim() : "";
    if (name === "") {
      return { ok: false, code: "invalid-source", message: "The artifact has no name to share." };
    }
    rawTitle = `Dirgha artifact: ${name}`;
    const parts: string[] = [];
    if (source.summary?.trim()) parts.push(source.summary.trim());
    else parts.push(`Artifact: ${name}`);
    // File contents only travel when the user explicitly chose to include them.
    if (includeContent && typeof source.content === "string") {
      parts.push("", source.content);
    }
    rawText = parts.join("\n");
    if (source.url !== undefined) {
      url = sanitizeShareUrl(source.url, extraSecrets);
      if (url === undefined) {
        return { ok: false, code: "invalid-url", message: "The artifact link cannot be shared." };
      }
    }
  }

  const normalizedText = normalizeText(rawText);
  if (byteLength(normalizedText) > SHARE_MAX_TEXT_BYTES) {
    return {
      ok: false,
      code: "text-too-large",
      message: "The shared text is larger than the limit.",
    };
  }
  const title = truncateTitle(redactSecrets(rawTitle, extraSecrets));
  const text = redactSecrets(normalizedText, extraSecrets);
  if (byteLength(text) > SHARE_MAX_TEXT_BYTES) {
    return {
      ok: false,
      code: "text-too-large",
      message: "The shared text is larger than the limit.",
    };
  }
  if (text === "") {
    return { ok: false, code: "invalid-source", message: "There is nothing to share." };
  }

  const payload: PreparedSharePayload = { title, text };
  if (url !== undefined) payload.url = url;
  return { ok: true, payload };
}

/** Plain-text form used for the clipboard fallback. */
export function formatShareText(payload: PreparedSharePayload): string {
  const parts = [payload.title, payload.text];
  if (payload.url) parts.push(payload.url);
  return parts.filter((part) => part !== "").join("\n");
}

export interface ShareNavigatorLike {
  share?: (data: { title?: string; text?: string; url?: string }) => Promise<void>;
  canShare?: (data: { title?: string; text?: string; url?: string }) => boolean;
  clipboard?: { writeText(text: string): Promise<void> };
}

export interface ClipboardLike {
  writeText(text: string): Promise<void>;
}

export interface ShareSheetOptions {
  navigator?: ShareNavigatorLike | null;
  clipboard?: ClipboardLike | null;
}

export type ShareOutcome =
  | { status: "shared"; method: "web-share"; payload: PreparedSharePayload }
  | { status: "copied"; method: "clipboard"; payload: PreparedSharePayload }
  | { status: "cancelled"; method: "web-share" | "clipboard" }
  | { status: "unavailable"; message: string }
  | {
      status: "failed";
      code: "invalid-source" | "invalid-url" | "text-too-large" | "share-failed" | "clipboard-failed";
      message: string;
    };

function isCancellation(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === "AbortError") return true;
    return /cancel|abort|dismiss/i.test(`${error.name} ${error.message}`);
  }
  return false;
}

function readNavigator(
  injected: ShareNavigatorLike | null | undefined,
): ShareNavigatorLike | null {
  if (injected !== undefined) return injected;
  if (typeof navigator === "undefined") return null;
  return navigator as unknown as ShareNavigatorLike;
}

export interface ShareSheet {
  share(source: ShareSource, options?: ShareOptions): Promise<ShareOutcome>;
}

/** Shares with Web Share when available; otherwise copies to the clipboard. */
export function createShareSheet(options: ShareSheetOptions = {}): ShareSheet {
  return {
    async share(source: ShareSource, shareOptions: ShareOptions = {}): Promise<ShareOutcome> {
      const prepared = prepareSharePayload(source, shareOptions);
      if (!prepared.ok) {
        return {
          status: "failed",
          code: prepared.code,
          message: prepared.message,
        };
      }
      const payload = prepared.payload;
      const nav = readNavigator(options.navigator);
      const data: { title?: string; text?: string; url?: string } = {
        title: payload.title,
        text: payload.text,
      };
      if (payload.url) data.url = payload.url;

      const shareFn = nav?.share;
      if (typeof shareFn === "function") {
        let usable = true;
        if (typeof nav?.canShare === "function") {
          try {
            usable = nav.canShare(data);
          } catch {
            usable = false;
          }
        }
        if (usable) {
          try {
            await shareFn.call(nav, data);
            return { status: "shared", method: "web-share", payload };
          } catch (error) {
            if (isCancellation(error)) return { status: "cancelled", method: "web-share" };
            return {
              status: "failed",
              code: "share-failed",
              message: "The share sheet could not complete.",
            };
          }
        }
      }

      const clipboard = options.clipboard ?? nav?.clipboard ?? null;
      if (!clipboard || typeof clipboard.writeText !== "function") {
        return {
          status: "unavailable",
          message: "Sharing and copying are not available on this device.",
        };
      }
      try {
        await clipboard.writeText(formatShareText(payload));
        return { status: "copied", method: "clipboard", payload };
      } catch (error) {
        if (isCancellation(error)) return { status: "cancelled", method: "clipboard" };
        return {
          status: "failed",
          code: "clipboard-failed",
          message: "The message could not be copied to the clipboard.",
        };
      }
    },
  };
}
