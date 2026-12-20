/**
 * Approval deep links: parse, validate, route.
 *
 * Push and notification actions only ever open the authenticated approval
 * sheet. A link therefore carries an approval id and, at most, a hint about
 * which action was tapped; it never carries a token, code or session. Links
 * with credential-shaped query parameters are rejected outright so a
 * notification payload cannot smuggle a secret into the app.
 *
 * Accepted shapes:
 *   dirgha://approvals/<id>?action=approve
 *   dirgha://app/approvals/<id>
 *   https://dirgha.ai/app/approvals/<id>?source=push
 */

import type { ApprovalDecision } from "./types.ts";

export type DeepLinkFailure =
  | "invalid_url"
  | "unsupported_scheme"
  | "untrusted_host"
  | "unsupported_path"
  | "invalid_approval_id"
  | "invalid_action"
  | "credential_in_link";

export type ApprovalLinkSource = "push" | "inbox" | "link";

export type ApprovalLinkResult =
  | {
      ok: true;
      approvalId: string;
      action?: ApprovalDecision;
      source: ApprovalLinkSource;
      url: string;
    }
  | { ok: false; reason: DeepLinkFailure; detail?: string };

const APPROVAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const UNIVERSAL_LINK_HOSTS = new Set(["dirgha.ai", "app.dirgha.ai"]);
const CREDENTIAL_PARAMS = new Set([
  "token",
  "access_token",
  "id_token",
  "code",
  "session",
  "secret",
  "key",
  "password",
  "signature",
]);

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function parseAction(raw: string | null): ApprovalDecision | "invalid" | undefined {
  if (raw === null || raw === "") return undefined;
  const value = raw.toLowerCase();
  if (value === "approve" || value === "deny") return value;
  if (value === "refuse") return "deny";
  return "invalid";
}

function parseSource(raw: string | null): ApprovalLinkSource {
  if (raw === "push" || raw === "inbox") return raw;
  return "link";
}

export function parseApprovalDeepLink(raw: string): ApprovalLinkResult {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { ok: false, reason: "invalid_url" };
  }

  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, reason: "credential_in_link" };
  }
  for (const key of url.searchParams.keys()) {
    if (CREDENTIAL_PARAMS.has(key.toLowerCase())) {
      return { ok: false, reason: "credential_in_link", detail: key };
    }
  }

  const segments: string[] = [];
  if (url.protocol === "dirgha:") {
    const host = url.hostname.toLowerCase();
    if (host === "approvals") {
      segments.push("approvals");
    } else if (host === "app" || host === "") {
      // dirgha://app/approvals/<id>
    } else {
      return { ok: false, reason: "untrusted_host", detail: host };
    }
    segments.push(...url.pathname.split("/").filter((part) => part.length > 0));
  } else if (url.protocol === "https:") {
    const host = url.hostname.toLowerCase();
    if (!UNIVERSAL_LINK_HOSTS.has(host)) {
      return { ok: false, reason: "untrusted_host", detail: host };
    }
    segments.push(...url.pathname.split("/").filter((part) => part.length > 0));
    // Universal links carry the web route prefix (/app/approvals/<id>).
    if (segments[0] === "app") segments.shift();
  } else {
    return { ok: false, reason: "unsupported_scheme", detail: url.protocol };
  }

  if (segments.length !== 2 || segments[0] !== "approvals") {
    return { ok: false, reason: "unsupported_path" };
  }

  const approvalId = decodeSegment(segments[1] as string);
  if (approvalId === undefined || !APPROVAL_ID_PATTERN.test(approvalId)) {
    return { ok: false, reason: "invalid_approval_id" };
  }

  const action = parseAction(url.searchParams.get("action"));
  if (action === "invalid") {
    return { ok: false, reason: "invalid_action" };
  }

  const result: ApprovalLinkResult = {
    ok: true,
    approvalId,
    source: parseSource(url.searchParams.get("source")),
    url: url.toString(),
  };
  if (action !== undefined) result.action = action;
  return result;
}

export interface ApprovalRoute {
  approvalId: string;
  action?: ApprovalDecision;
  source: ApprovalLinkSource;
}

export type ApprovalRouteHandler = (route: ApprovalRoute) => void;

/**
 * Routes a link to the approval sheet. Invalid links never reach the handler,
 * so an unknown scheme or host cannot navigate the WebView anywhere.
 */
export class ApprovalDeepLinkRouter {
  private handler: ApprovalRouteHandler | undefined;

  constructor(handler?: ApprovalRouteHandler) {
    this.handler = handler;
  }

  register(handler: ApprovalRouteHandler): () => void {
    this.handler = handler;
    return () => {
      if (this.handler === handler) this.handler = undefined;
    };
  }

  handle(raw: string): ApprovalLinkResult {
    const parsed = parseApprovalDeepLink(raw);
    if (!parsed.ok) return parsed;
    const route: ApprovalRoute = { approvalId: parsed.approvalId, source: parsed.source };
    if (parsed.action !== undefined) route.action = parsed.action;
    this.handler?.(route);
    return parsed;
  }
}
