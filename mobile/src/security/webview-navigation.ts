/**
 * WebView navigation allowlist.
 *
 * Remote content is only allowed to navigate inside the WebView when it is
 * HTTPS, free of embedded credentials, and on an explicitly allowlisted
 * origin. Everything else (cleartext, `javascript:`, `data:`, `file:`,
 * lookalike hosts) is rejected so the native bridge is never exposed to an
 * untrusted origin.
 */

export interface NavigationPolicy {
  /** Origins such as `https://dirgha.ai` (scheme + host + optional port). */
  readonly allowedOrigins: readonly string[];
  /** When true, `app.dirgha.ai` is allowed by an `https://dirgha.ai` entry. */
  readonly allowSubdomains?: boolean;
}

export type NavigationFailureReason =
  | "invalid-url"
  | "scheme"
  | "cleartext"
  | "credentials"
  | "origin-not-allowlisted";

export type NavigationDecision =
  | { readonly allowed: true; readonly url: string; readonly origin: string }
  | {
      readonly allowed: false;
      readonly url: string;
      readonly reason: NavigationFailureReason;
      readonly detail: string;
    };

export interface NavigationPolicyValidation {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

const ALLOWED_SCHEMES = new Set(["https:"]);

function parseOrigin(origin: string): URL | null {
  try {
    const url = new URL(origin);
    if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export function validateNavigationPolicy(
  policy: NavigationPolicy,
): NavigationPolicyValidation {
  const errors: string[] = [];
  if (policy.allowedOrigins.length === 0) {
    errors.push("at least one allowed origin is required");
  }
  const seen = new Set<string>();
  for (const origin of policy.allowedOrigins) {
    if (origin.includes("*")) {
      errors.push(`wildcards are not allowed: ${origin}`);
      continue;
    }
    const parsed = parseOrigin(origin);
    if (parsed === null) {
      errors.push(`not a bare origin: ${origin}`);
      continue;
    }
    if (parsed.protocol !== "https:") {
      errors.push(`origin must use https: ${origin}`);
    }
    if (parsed.username !== "" || parsed.password !== "") {
      errors.push(`origin must not embed credentials: ${origin}`);
    }
    const normalized = parsed.origin;
    if (seen.has(normalized)) {
      errors.push(`duplicate origin: ${origin}`);
    }
    seen.add(normalized);
  }
  return { valid: errors.length === 0, errors };
}

function originAllowed(
  target: URL,
  policy: NavigationPolicy,
): boolean {
  return policy.allowedOrigins.some((candidate) => {
    const allowed = parseOrigin(candidate);
    if (allowed === null) {
      return false;
    }
    if (allowed.origin === target.origin) {
      return true;
    }
    if (policy.allowSubdomains !== true) {
      return false;
    }
    return (
      target.protocol === allowed.protocol &&
      target.port === allowed.port &&
      target.hostname.endsWith(`.${allowed.hostname}`)
    );
  });
}

export function evaluateNavigation(
  rawUrl: string,
  policy: NavigationPolicy,
): NavigationDecision {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return {
      allowed: false,
      url: rawUrl,
      reason: "invalid-url",
      detail: "URL could not be parsed",
    };
  }

  if (!ALLOWED_SCHEMES.has(url.protocol)) {
    return {
      allowed: false,
      url: rawUrl,
      reason: url.protocol === "http:" ? "cleartext" : "scheme",
      detail: `scheme ${url.protocol} is not allowed in the WebView`,
    };
  }

  if (url.username !== "" || url.password !== "") {
    return {
      allowed: false,
      url: rawUrl,
      reason: "credentials",
      detail: "URL embeds credentials",
    };
  }

  if (!originAllowed(url, policy)) {
    return {
      allowed: false,
      url: rawUrl,
      reason: "origin-not-allowlisted",
      detail: `origin ${url.origin} is not in the navigation allowlist`,
    };
  }

  return { allowed: true, url: rawUrl, origin: url.origin };
}
