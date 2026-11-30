/**
 * Where the desktop keeps its control-plane connection.
 *
 * This is the app's own config: one entry in the webview's local storage, the
 * same place appearance preferences live. It is not a repository file and it
 * is never printed — the token is masked before it reaches a label, and the
 * only thing that leaves this module unmasked is the Authorization header the
 * client builds. Session mode stores no secret at all: it rides the console's
 * own HttpOnly cookie when the app is served from the control plane origin.
 */

export type ControlPlaneAuthMode = "token" | "session";

export interface ControlPlaneConnection {
  /** `""` means same-origin, which is the only way cookie sessions can work. */
  baseUrl: string;
  authMode: ControlPlaneAuthMode;
  token: string;
  /** Chosen workspace; null means "the first one the account can see". */
  workspaceId: string | null;
}

export const CONTROL_PLANE_DEFAULT_URL = "http://127.0.0.1:4100";

const STORAGE_KEY = "dirgha.desktop.controlplane.v1";

export const EMPTY_CONNECTION: ControlPlaneConnection = {
  baseUrl: CONTROL_PLANE_DEFAULT_URL,
  authMode: "token",
  token: "",
  workspaceId: null,
};

/**
 * Accept what people paste. `127.0.0.1:4100`, `http://localhost:4100/` and
 * `https://console.example.com` all become a base with no trailing slash;
 * an empty value stays empty because that is the same-origin session case,
 * not a typo to correct.
 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return withScheme.replace(/\/+$/, "");
}

/** Enough of a token to recognise it, never enough to use it. */
export function maskToken(token: string): string {
  const value = token.trim();
  if (!value) return "";
  if (value.length <= 12) return "•".repeat(value.length);
  return `${value.slice(0, 9)}…${value.slice(-4)}`;
}

function sanitize(raw: unknown): ControlPlaneConnection {
  if (typeof raw !== "object" || raw === null) return { ...EMPTY_CONNECTION };
  const record = raw as Record<string, unknown>;
  const authMode: ControlPlaneAuthMode =
    record.authMode === "session" ? "session" : "token";
  return {
    baseUrl:
      typeof record.baseUrl === "string"
        ? normalizeBaseUrl(record.baseUrl)
        : CONTROL_PLANE_DEFAULT_URL,
    authMode,
    token: authMode === "token" && typeof record.token === "string" ? record.token.trim() : "",
    workspaceId: typeof record.workspaceId === "string" ? record.workspaceId : null,
  };
}

export function loadConnection(): ControlPlaneConnection {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return { ...EMPTY_CONNECTION };
    return sanitize(JSON.parse(stored) as unknown);
  } catch {
    // Unreadable or unavailable storage is "not configured yet", not an error
    // the whole page should fail on.
    return { ...EMPTY_CONNECTION };
  }
}

export function saveConnection(connection: ControlPlaneConnection): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        baseUrl: normalizeBaseUrl(connection.baseUrl),
        authMode: connection.authMode,
        token: connection.authMode === "token" ? connection.token.trim() : "",
        workspaceId: connection.workspaceId,
      }),
    );
  } catch {
    // A webview with storage disabled still works for this session.
  }
}

export function forgetConnection(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to forget.
  }
}

/** A connection worth probing: a base URL and, in token mode, a token. */
export function connectionUsable(connection: ControlPlaneConnection): boolean {
  if (connection.authMode === "token") {
    return normalizeBaseUrl(connection.baseUrl).length > 0 && connection.token.trim().length > 0;
  }
  return true;
}

/**
 * The double-submit CSRF value for session mode. Bearer callers are exempt
 * (no ambient credential), which is why token mode never reads this.
 */
export function sessionCsrfToken(): string | null {
  if (typeof document === "undefined") return null;
  const match = /(?:^|;\s*)dirgha_csrf=([^;]+)/.exec(document.cookie);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}
