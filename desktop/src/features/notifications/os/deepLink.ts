/**
 * Deep-link payloads carried by OS notifications.
 *
 * A notification's target is serialized into a versioned, self-contained
 * payload and a `dirgha://` URI so it survives the hop through the operating
 * system. Parsing validates the scheme, host, field types and field lengths;
 * anything else is rejected with a reason the click resolver can report
 * honestly instead of guessing at a destination.
 */

import type { NotificationTarget } from "../types";

export const DEEP_LINK_SCHEME = "dirgha";
export const DEEP_LINK_VERSION = 1 as const;
export const MAX_DEEP_LINK_FIELD = 512;
export const MAX_DEEP_LINK_URI = 2048;

export interface DeepLinkPayload {
  version: typeof DEEP_LINK_VERSION;
  threadId?: string;
  approvalId?: string;
  turnId?: string;
  itemId?: string;
  filePath?: string;
}

export type DeepLinkParseFailure =
  | "not-a-string"
  | "wrong-scheme"
  | "malformed"
  | "missing-destination"
  | "unsupported-version";

export type DeepLinkParseResult =
  | { ok: true; payload: DeepLinkPayload }
  | { ok: false; reason: DeepLinkParseFailure };

const FIELDS = ["threadId", "approvalId", "turnId", "itemId", "filePath"] as const;
type DeepLinkField = (typeof FIELDS)[number];

function cleanField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_DEEP_LINK_FIELD) return undefined;
  return trimmed;
}

/** Build the payload a notification carries; null when it has no destination. */
export function createDeepLinkPayload(
  target: NotificationTarget | null | undefined,
): DeepLinkPayload | null {
  if (!target) return null;
  const payload: DeepLinkPayload = { version: DEEP_LINK_VERSION };
  const threadId = cleanField(target.threadId);
  const approvalId = cleanField(target.approvalId);
  const turnId = cleanField(target.turnId);
  const itemId = cleanField(target.itemId);
  const filePath = cleanField(target.filePath);
  if (!threadId && !filePath) return null;
  if (threadId) payload.threadId = threadId;
  if (approvalId) payload.approvalId = approvalId;
  if (turnId) payload.turnId = turnId;
  if (itemId) payload.itemId = itemId;
  if (filePath) payload.filePath = filePath;
  return payload;
}

/** Encode a payload as a `dirgha://thread/<id>` or `dirgha://file/<path>` URI. */
export function encodeDeepLinkUri(payload: DeepLinkPayload): string {
  const host = payload.threadId ? "thread" : "file";
  const head = payload.threadId ?? payload.filePath ?? "";
  const query: string[] = [];
  const add = (key: string, value: string | undefined) => {
    if (value !== undefined) query.push(`${key}=${encodeURIComponent(value)}`);
  };
  if (host === "thread") {
    add("file", payload.filePath);
  } else {
    add("thread", payload.threadId);
  }
  add("approval", payload.approvalId);
  add("turn", payload.turnId);
  add("item", payload.itemId);
  const suffix = query.length > 0 ? `?${query.join("&")}` : "";
  return `${DEEP_LINK_SCHEME}://${host}/${encodeURIComponent(head)}${suffix}`;
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** Parse a `dirgha://` URI back into a validated payload. */
export function parseDeepLinkUri(raw: unknown): DeepLinkParseResult {
  if (typeof raw !== "string") return { ok: false, reason: "not-a-string" };
  const uri = raw.trim();
  if (!uri || uri.length > MAX_DEEP_LINK_URI) return { ok: false, reason: "malformed" };
  if (!/^dirgha:/i.test(uri)) return { ok: false, reason: "wrong-scheme" };
  const match = /^dirgha:\/\/(thread|file)\/([^?#]*)(?:\?([^#]*))?$/i.exec(uri);
  if (!match) return { ok: false, reason: "malformed" };
  const host = (match[1] ?? "").toLowerCase();
  const head = decodeSegment(match[2] ?? "");
  if (head === null) return { ok: false, reason: "malformed" };
  if (head.trim() === "") return { ok: false, reason: "missing-destination" };

  const values: Record<string, string> = {};
  const query = match[3] ?? "";
  if (query) {
    for (const pair of query.split("&")) {
      if (!pair) continue;
      const separator = pair.indexOf("=");
      const rawKey = separator === -1 ? pair : pair.slice(0, separator);
      const rawValue = separator === -1 ? "" : pair.slice(separator + 1);
      const key = decodeSegment(rawKey);
      const value = decodeSegment(rawValue.replace(/\+/g, "%20"));
      if (key === null || value === null) return { ok: false, reason: "malformed" };
      values[key] = value;
    }
  }

  const candidates: Record<DeepLinkField, string | undefined> = {
    threadId: host === "thread" ? head : (values.thread ?? values.threadId),
    filePath: host === "file" ? head : (values.file ?? values.filePath),
    approvalId: values.approval ?? values.approvalId,
    turnId: values.turn ?? values.turnId,
    itemId: values.item ?? values.itemId,
  };

  const payload: DeepLinkPayload = { version: DEEP_LINK_VERSION };
  for (const name of FIELDS) {
    const candidate = candidates[name];
    if (candidate === undefined) continue;
    const clean = cleanField(candidate);
    if (clean === undefined) return { ok: false, reason: "malformed" };
    payload[name] = clean;
  }
  if (!payload.threadId && !payload.filePath) {
    return { ok: false, reason: "missing-destination" };
  }
  return { ok: true, payload };
}

/** Validate a payload object a host may hand back on click. */
export function decodeDeepLinkPayload(raw: unknown): DeepLinkParseResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "malformed" };
  }
  const record = raw as Record<string, unknown>;
  const version = record.version === undefined ? DEEP_LINK_VERSION : record.version;
  if (version !== DEEP_LINK_VERSION) return { ok: false, reason: "unsupported-version" };

  const payload: DeepLinkPayload = { version: DEEP_LINK_VERSION };
  for (const name of FIELDS) {
    const value = record[name];
    if (value === undefined || value === null) continue;
    const clean = cleanField(value);
    if (clean === undefined) return { ok: false, reason: "malformed" };
    payload[name] = clean;
  }
  if (!payload.threadId && !payload.filePath) {
    return { ok: false, reason: "missing-destination" };
  }
  return { ok: true, payload };
}

/** Convert a payload back to the notification target vocabulary. */
export function toNotificationTarget(payload: DeepLinkPayload): NotificationTarget {
  const target: NotificationTarget = {};
  if (payload.threadId) target.threadId = payload.threadId;
  if (payload.approvalId) target.approvalId = payload.approvalId;
  if (payload.turnId) target.turnId = payload.turnId;
  if (payload.itemId) target.itemId = payload.itemId;
  if (payload.filePath) target.filePath = payload.filePath;
  return target;
}
