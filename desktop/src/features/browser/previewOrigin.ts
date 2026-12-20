/**
 * Which pages the embedded preview may load.
 *
 * Browser-use runs agent actions inside a real page, so the default is
 * deliberately narrow: loopback development servers only. Anything else must
 * be named in the caller's allowlist, and a refused URL is reported to the
 * user with the reason instead of failing silently.
 */

export type PreviewOriginBlockReason =
  | "empty"
  | "invalid-url"
  | "unsupported-scheme"
  | "origin-not-allowed";

export type PreviewOriginCheck =
  | { allowed: true; url: string; origin: string }
  | {
      allowed: false;
      reason: PreviewOriginBlockReason;
      url: string | null;
      origin: string | null;
      message: string;
    };

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** Accept what people paste: `localhost:3000` means `http://localhost:3000`. */
export function normalizePreviewUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const scheme = SCHEME.exec(trimmed);
  if (!scheme) return `http://${trimmed}`;
  // `localhost:3000` parses as a scheme; a port after the colon does not.
  const rest = trimmed.slice(scheme[0].length);
  if (/^\d+(\/|$)/.test(rest)) return `http://${trimmed}`;
  return trimmed;
}

/**
 * Loopback covers `localhost`, `*.localhost` (a dev server bound to a
 * subdomain) and the two literal addresses people paste, IPv4 and IPv6.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  );
}

function parseAllowlistEntry(entry: string): URL | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;
  try {
    return new URL(SCHEME.test(trimmed) ? trimmed : `http://${trimmed}`);
  } catch {
    return null;
  }
}

/**
 * An allowlist entry matches on its origin when it names a scheme, and on
 * the hostname either way: `https://staging.example.test` allows that exact
 * origin, while `staging.example.test` allows any port on the host.
 */
function allowlistMatches(url: URL, allowlist: readonly string[]): boolean {
  return allowlist.some((entry) => {
    const parsed = parseAllowlistEntry(entry);
    if (!parsed) return false;
    if (parsed.origin === url.origin || parsed.hostname === url.hostname) {
      return true;
    }
    return false;
  });
}

export function checkPreviewOrigin(
  rawUrl: string,
  allowlist: readonly string[] = [],
): PreviewOriginCheck {
  const normalized = normalizePreviewUrl(rawUrl);
  if (!normalized) {
    return {
      allowed: false,
      reason: "empty",
      url: null,
      origin: null,
      message: "Enter a URL to preview.",
    };
  }
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return {
      allowed: false,
      reason: "invalid-url",
      url: normalized,
      origin: null,
      message: `"${rawUrl.trim()}" is not a valid URL.`,
    };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      allowed: false,
      reason: "unsupported-scheme",
      url: normalized,
      origin: null,
      message: `Only http and https pages can be previewed; ${url.protocol} is not supported.`,
    };
  }
  if (isLoopbackHost(url.hostname) || allowlistMatches(url, allowlist)) {
    return { allowed: true, url: url.toString(), origin: url.origin };
  }
  return {
    allowed: false,
    reason: "origin-not-allowed",
    url: url.toString(),
    origin: url.origin,
    message: `Blocked ${url.origin}: only localhost pages and allowlisted origins can be previewed.`,
  };
}
