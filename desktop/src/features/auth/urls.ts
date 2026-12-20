/**
 * Endpoint rules for the SSO flow. Everything here fails closed: a provider
 * document that names a plain-`http` endpoint (outside loopback) or embeds
 * credentials is refused before any request is made, so an attacker who can
 * answer the discovery request cannot downgrade the token exchange to
 * cleartext.
 */

import { SsoError } from "./errors";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost", "[::1]"]);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/**
 * Parse an OIDC endpoint and refuse anything but `https:`, or `http:` on a
 * loopback host (the local fake IdP and a developer IdP on the same machine).
 */
export function assertSecureEndpoint(raw: string, label = "endpoint"): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsoError("insecure_endpoint", `${label} is not a URL`);
  }
  if (url.username || url.password) {
    throw new SsoError("insecure_endpoint", `${label} embeds credentials`);
  }
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url;
  throw new SsoError("insecure_endpoint", `${label} is not HTTPS`);
}

/** The host to show in the UI — never the full URL, which carries state. */
export function endpointHost(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return "the identity provider";
  }
}
