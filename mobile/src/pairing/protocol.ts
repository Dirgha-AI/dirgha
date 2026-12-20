/**
 * Pairing link protocol shared by the QR display and the barcode scanner.
 *
 * Canonical payload:  dirgha://pair?code=<code>[&server=<origin>]
 * Web fallback:       https://<host>/pair#code=<code>[&server=<origin>]
 *
 * The code is the one-time credential, so it rides in the query/fragment of a
 * link the user scans; it is never written to a log by this module.
 */

export const PAIRING_SCHEME = "dirgha";
export const PAIRING_HOST = "pair";
export const MAX_PAIRING_LINK_LENGTH = 2048;

const CODE_PATTERN = /^pair_[A-Za-z0-9]+\.[A-Za-z0-9_-]{16,}$/;

export interface PairingLink {
  code: string;
  /** Control-plane origin the code must be redeemed against, when the QR named one. */
  server?: string;
}

export function isPairingCode(value: string): boolean {
  return CODE_PATTERN.test(value.trim());
}

/** Keep only a plain http(s) origin + path: no credentials, query or fragment. */
export function normalizeServer(raw: string): string {
  const url = new URL(raw.trim());
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Pairing server must be an http(s) URL");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Pairing server must be a plain origin");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function buildPairingDeepLink(input: { code: string; server?: string }): string {
  const code = input.code.trim();
  if (!isPairingCode(code)) throw new Error("Pairing code is not valid");
  const params = new URLSearchParams({ code });
  if (input.server) params.set("server", normalizeServer(input.server));
  return `${PAIRING_SCHEME}://${PAIRING_HOST}?${params.toString()}`;
}

export function parsePairingDeepLink(raw: string): PairingLink | null {
  const value = raw.trim();
  if (value.length === 0 || value.length > MAX_PAIRING_LINK_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  let params: URLSearchParams;
  if (url.protocol === `${PAIRING_SCHEME}:` && url.hostname === PAIRING_HOST) {
    params = url.searchParams;
  } else if ((url.protocol === "https:" || url.protocol === "http:") && /\/pair\/?$/.test(url.pathname)) {
    // Universal-link form: the fragment keeps the code out of server logs and
    // referrers, but accept a query string too for hand-built links.
    params = new URLSearchParams(url.hash.replace(/^#/, "") || url.searchParams.toString());
  } else {
    return null;
  }
  const code = (params.get("code") ?? "").trim();
  if (!isPairingCode(code)) return null;
  const serverRaw = params.get("server");
  if (!serverRaw) return { code };
  try {
    return { code, server: normalizeServer(serverRaw) };
  } catch {
    return null;
  }
}
