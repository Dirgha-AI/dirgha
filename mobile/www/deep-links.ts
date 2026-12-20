/**
 * Notification deep links for the minimal Capacitor web shell.
 *
 * Parses and validates `dirgha://session/<id>` and
 * `dirgha://file/<path>?workspace=<id>` without touching the network, routes
 * cold-start links once the shell is ready and warm links immediately, and
 * remembers recent targets so a link delivered twice (launch URL + resume
 * event) only navigates once. Anything unrecognised fails closed and has an
 * honest accessible view; the raw link is never echoed into the DOM.
 */

export const DEEP_LINK_SCHEME = "dirgha:";
export const MAX_DEEP_LINK_LENGTH = 2048;
export const MAX_LINK_PATH_LENGTH = 512;
export const DEFAULT_DEDUPE_WINDOW_MS = 60_000;
export const DEFAULT_MAX_REMEMBERED_LINKS = 64;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const SENSITIVE_QUERY_KEYS = new Set(["workspace"]);

export type DeepLink =
  | { kind: "session"; sessionId: string }
  | { kind: "file"; path: string; workspaceId: string };

export type DeepLinkErrorCode =
  | "empty"
  | "too-long"
  | "malformed"
  | "unknown-scheme"
  | "unsupported-host"
  | "invalid-session-id"
  | "invalid-path"
  | "traversal"
  | "missing-workspace"
  | "invalid-workspace"
  | "unknown-param";

export type DeepLinkParseResult =
  | { ok: true; link: DeepLink }
  | { ok: false; code: DeepLinkErrorCode; message: string };

function fail(code: DeepLinkErrorCode, message: string): DeepLinkParseResult {
  return { ok: false, code, message };
}

function isValidId(value: string): boolean {
  return ID_PATTERN.test(value);
}

/**
 * Decodes a path segment repeatedly (capped) so double-encoded traversal is
 * still seen as traversal. Returns null for malformed percent escapes.
 */
function decodeSegment(segment: string): string | null {
  let value = segment;
  for (let round = 0; round < 4; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(value);
    } catch {
      return null;
    }
    if (next === value) return value;
    value = next;
  }
  return value;
}

function parseFileSegments(
  rawSegments: readonly string[],
): { ok: true; segments: string[] } | { ok: false; result: DeepLinkParseResult } {
  if (rawSegments.length === 0) {
    return { ok: false, result: fail("invalid-path", "The link has no file path.") };
  }
  const segments: string[] = [];
  for (const raw of rawSegments) {
    if (raw === "") {
      return { ok: false, result: fail("invalid-path", "The link file path is malformed.") };
    }
    if (raw.includes("\\")) {
      return { ok: false, result: fail("traversal", "The link path is not allowed.") };
    }
    const decoded = decodeSegment(raw);
    if (decoded === null) {
      return { ok: false, result: fail("invalid-path", "The link file path is malformed.") };
    }
    if (decoded === "" || CONTROL_PATTERN.test(decoded)) {
      return { ok: false, result: fail("invalid-path", "The link file path is malformed.") };
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return { ok: false, result: fail("traversal", "The link path is not allowed.") };
    }
    segments.push(decoded);
  }
  const path = segments.join("/");
  if (path.length > MAX_LINK_PATH_LENGTH) {
    return { ok: false, result: fail("too-long", "The link file path is too long.") };
  }
  return { ok: true, segments };
}

/** Validates and normalises one incoming deep link. Never throws. */
export function parseDeepLink(raw: unknown): DeepLinkParseResult {
  if (typeof raw !== "string") {
    return fail("malformed", "The link is not text.");
  }
  if (raw === "") {
    return fail("empty", "The link is empty.");
  }
  if (raw.length > MAX_DEEP_LINK_LENGTH) {
    return fail("too-long", "The link is too long.");
  }
  if (raw !== raw.trim() || CONTROL_PATTERN.test(raw)) {
    return fail("malformed", "The link is malformed.");
  }

  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(raw);
  if (!schemeMatch) {
    return fail("malformed", "The link is not a valid URL.");
  }
  if (`${schemeMatch[1].toLowerCase()}:` !== DEEP_LINK_SCHEME) {
    return fail("unknown-scheme", "Only Dirgha links can be opened.");
  }
  if (!raw.slice(schemeMatch[0].length).startsWith("//")) {
    return fail("malformed", "The link is not a valid Dirgha link.");
  }

  // Check the raw path before `new URL()` can collapse dot segments; the URL
  // parser normalises `..` and encoded dots, which would hide traversal.
  const afterScheme = raw.slice(schemeMatch[0].length + 2);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawPathAndQuery = authorityEnd === -1 ? "" : afterScheme.slice(authorityEnd);
  const rawPath = rawPathAndQuery.split(/[?#]/, 1)[0] ?? "";
  for (const rawSegment of rawPath.split("/").slice(1)) {
    if (rawSegment === "") continue;
    if (rawSegment.includes("\\")) {
      return fail("traversal", "The link path is not allowed.");
    }
    const decoded = decodeSegment(rawSegment);
    if (decoded === null) continue; // malformed percent escapes fail below
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return fail("traversal", "The link path is not allowed.");
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return fail("malformed", "The link is not a valid Dirgha link.");
  }
  if (parsed.protocol !== DEEP_LINK_SCHEME) {
    return fail("unknown-scheme", "Only Dirgha links can be opened.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return fail("malformed", "The link must not contain credentials.");
  }
  if (parsed.port !== "") {
    return fail("malformed", "The link must not contain a port.");
  }
  if (parsed.hash !== "") {
    return fail("malformed", "The link must not contain a fragment.");
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== "session" && host !== "file") {
    return fail("unsupported-host", "That kind of Dirgha link is not supported.");
  }

  const pathname = parsed.pathname;
  if (!pathname.startsWith("/")) {
    return fail("malformed", "The link is not a valid Dirgha link.");
  }
  const rawSegments = pathname.slice(1).split("/");
  const params = new URLSearchParams(parsed.search);

  if (host === "session") {
    if (params.size > 0 || [...params.keys()].length > 0) {
      return fail("unknown-param", "Session links do not accept query parameters.");
    }
    if (rawSegments.length !== 1 || rawSegments[0] === "") {
      return fail("invalid-session-id", "The link does not name one session.");
    }
    const rawSegment = rawSegments[0];
    if (rawSegment.includes("\\")) {
      return fail("traversal", "The link path is not allowed.");
    }
    const decoded = decodeSegment(rawSegment);
    if (decoded === null) {
      return fail("malformed", "The link session id is malformed.");
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return fail("traversal", "The link path is not allowed.");
    }
    if (!isValidId(decoded)) {
      return fail("invalid-session-id", "The link session id is not valid.");
    }
    return { ok: true, link: { kind: "session", sessionId: decoded } };
  }

  // File links only accept one `workspace` parameter.
  const keys = [...params.keys()];
  if (keys.some((key) => !SENSITIVE_QUERY_KEYS.has(key))) {
    return fail("unknown-param", "File links only accept a workspace parameter.");
  }
  const workspaces = params.getAll("workspace");
  if (workspaces.length === 0) {
    return fail("missing-workspace", "The file link is missing its workspace.");
  }
  if (workspaces.length > 1) {
    return fail("invalid-workspace", "The file link has more than one workspace.");
  }
  const workspaceId = workspaces[0];
  if (workspaceId === "") {
    return fail("missing-workspace", "The file link is missing its workspace.");
  }
  if (!isValidId(workspaceId)) {
    return fail("invalid-workspace", "The link workspace id is not valid.");
  }

  const pathResult = parseFileSegments(rawSegments);
  if (!pathResult.ok) return pathResult.result;

  return {
    ok: true,
    link: {
      kind: "file",
      path: pathResult.segments.join("/"),
      workspaceId,
    },
  };
}

/** Canonical dedupe key for a valid link. */
export function deepLinkKey(link: DeepLink): string {
  return link.kind === "session"
    ? `session:${link.sessionId}`
    : `file:${link.workspaceId}:${link.path}`;
}

export type HandleLinkResult =
  | { status: "navigated"; link: DeepLink }
  | { status: "deferred"; link: DeepLink }
  | { status: "duplicate"; link: DeepLink }
  | { status: "unrecognized"; code: DeepLinkErrorCode; message: string };

export interface DeepLinkRouterOptions {
  navigate: (link: DeepLink) => void;
  now?: () => number;
  dedupeWindowMs?: number;
  maxRemembered?: number;
}

export interface DeepLinkRouter {
  readonly ready: boolean;
  /** Handles a launch/resume link; defers valid links until `markReady()`. */
  handleLink(raw: unknown): HandleLinkResult;
  /** Marks the shell ready and flushes a pending cold-start link once. */
  markReady(): HandleLinkResult | null;
  /** Forgets the dedupe memory (for tests or an explicit reset action). */
  resetDedupe(): void;
}

function pruneRecent(
  recent: Map<string, number>,
  now: number,
  windowMs: number,
  maxRemembered: number,
): void {
  for (const [key, at] of recent) {
    if (now - at > windowMs) recent.delete(key);
  }
  while (recent.size > maxRemembered) {
    const oldest = recent.keys().next().value;
    if (oldest === undefined) break;
    recent.delete(oldest);
  }
}

export function createDeepLinkRouter(options: DeepLinkRouterOptions): DeepLinkRouter {
  const navigate = options.navigate;
  const now = options.now ?? (() => Date.now());
  const windowMs = Math.max(0, options.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS);
  const maxRemembered = Math.max(1, options.maxRemembered ?? DEFAULT_MAX_REMEMBERED_LINKS);

  const recent = new Map<string, number>();
  let pending: DeepLink | null = null;
  let pendingKey: string | null = null;
  let isReady = false;

  const remember = (link: DeepLink): void => {
    const at = now();
    pruneRecent(recent, at, windowMs, maxRemembered);
    recent.delete(deepLinkKey(link));
    recent.set(deepLinkKey(link), at);
    while (recent.size > maxRemembered) {
      const oldest = recent.keys().next().value;
      if (oldest === undefined) break;
      recent.delete(oldest);
    }
  };

  const isDuplicate = (link: DeepLink): boolean => {
    const key = deepLinkKey(link);
    if (pendingKey === key) return true;
    const at = now();
    pruneRecent(recent, at, windowMs, maxRemembered);
    const seenAt = recent.get(key);
    if (seenAt === undefined) return false;
    return at - seenAt <= windowMs;
  };

  return {
    get ready() {
      return isReady;
    },

    handleLink(raw: unknown): HandleLinkResult {
      const parsed = parseDeepLink(raw);
      if (!parsed.ok) {
        return { status: "unrecognized", code: parsed.code, message: parsed.message };
      }
      const link = parsed.link;
      if (isDuplicate(link)) {
        return { status: "duplicate", link };
      }
      if (!isReady) {
        pending = link;
        pendingKey = deepLinkKey(link);
        return { status: "deferred", link };
      }
      remember(link);
      navigate(link);
      return { status: "navigated", link };
    },

    markReady(): HandleLinkResult | null {
      isReady = true;
      const link = pending;
      pending = null;
      pendingKey = null;
      if (!link) return null;
      remember(link);
      navigate(link);
      return { status: "navigated", link };
    },

    resetDedupe(): void {
      recent.clear();
    },
  };
}

export interface UnrecognizedLinkHandlers {
  onDismiss?: () => void;
}

/**
 * Honest accessible "link not recognized" view. Builds DOM nodes with
 * textContent only and never renders the untrusted raw link.
 */
export function renderUnrecognizedLink(
  container: HTMLElement,
  result: { code: DeepLinkErrorCode; message: string },
  handlers: UnrecognizedLinkHandlers = {},
): void {
  const doc = container.ownerDocument;
  container.replaceChildren();

  const section = doc.createElement("section");
  section.className = "m4-link-unrecognized";
  section.setAttribute("role", "alert");
  section.setAttribute("aria-live", "assertive");
  section.setAttribute("aria-label", "Link not recognized");

  const heading = doc.createElement("h2");
  heading.textContent = "Link not recognized";
  section.appendChild(heading);

  const lead = doc.createElement("p");
  lead.textContent = "This link could not be opened.";
  section.appendChild(lead);

  const detail = doc.createElement("p");
  detail.className = "m4-link-unrecognized-detail";
  detail.textContent = result.message;
  section.appendChild(detail);

  if (handlers.onDismiss) {
    const dismiss = doc.createElement("button");
    dismiss.type = "button";
    dismiss.className = "m4-link-unrecognized-dismiss";
    dismiss.textContent = "Dismiss";
    dismiss.setAttribute("aria-label", "Dismiss unrecognized link message");
    dismiss.addEventListener("click", () => handlers.onDismiss?.());
    section.appendChild(dismiss);
  }

  container.appendChild(section);
}
