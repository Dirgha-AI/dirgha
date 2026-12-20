/**
 * Transport and request-shape rules for the fake provider.
 *
 * These are the checks a production authorization server applies before it
 * trusts anything: the redirect URI is a registered loopback callback, the
 * response type is `code`, `openid` is in scope, the challenge is S256 and a
 * nonce is present. A request that fails them gets an error document and no
 * Location header — redirecting to an unvalidated URI is the open redirect the
 * registration exists to prevent.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

/** An S256 challenge is the base64url of a SHA-256 digest: 43 characters. */
export const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** RFC 7636 §4.1 unreserved set, 43..128 characters. */
export const CODE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

export function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

export function json(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

export function redirect(response: ServerResponse, location: string): void {
  response.writeHead(302, { location, "cache-control": "no-store" });
  response.end();
}

/**
 * The registered form is `http://127.0.0.1:<port>/callback`, chosen per
 * sign-in (RFC 8252 §7.3). Another host, another scheme, a path suffix, a
 * query, credentials or port 0 are all not a callback this client can own.
 */
export function isLoopbackRedirect(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:") return false;
  if (url.hostname !== "127.0.0.1") return false;
  if (url.username || url.password) return false;
  if (url.pathname !== "/callback") return false;
  if (url.search || url.hash) return false;
  const port = Number(url.port);
  if (!url.port || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return false;
  }
  return true;
}

/** `null` when the authorization request is acceptable, else why it is not. */
export function authorizeRefusal(
  params: URLSearchParams,
  clientId: string,
): string | null {
  if (!isLoopbackRedirect(params.get("redirect_uri") ?? "")) {
    return "redirect_uri is not a registered loopback callback";
  }
  const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
  if (
    params.get("response_type") !== "code" ||
    params.get("client_id") !== clientId ||
    !params.get("state") ||
    !params.get("nonce") ||
    !scopes.includes("openid") ||
    params.get("code_challenge_method") !== "S256" ||
    !S256_CHALLENGE.test(params.get("code_challenge") ?? "")
  ) {
    return "the authorization request is incomplete";
  }
  return null;
}
