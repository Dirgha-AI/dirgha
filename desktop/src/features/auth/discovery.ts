/**
 * OpenID Connect discovery, validated rather than trusted.
 *
 * A discovery document is only useful if the `issuer` it names is the issuer
 * we configured: mixing up two providers' documents is the classic
 * authorization-server mix-up, so a mismatch is refused here instead of
 * surfacing later as a confusing token error.
 */

import { SsoError } from "./errors";
import type { HttpClient } from "./httpClient";
import { assertSecureEndpoint } from "./urls";

export interface SsoEndpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  endSessionEndpoint?: string;
  jwksUri?: string;
}

export interface DiscoveryInput {
  /** The issuer configured for this installation. */
  issuer: string;
  /** Overrides `<issuer>/.well-known/openid-configuration` when needed. */
  discoveryUrl?: string;
  timeoutMs?: number;
}

function requireString(
  document: Record<string, unknown>,
  key: string,
): string {
  const value = document[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new SsoError("malformed_response", `discovery has no ${key}`);
  }
  return value;
}

function optionalString(
  document: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = document[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Read the discovery document and prove it describes the configured issuer.
 * Endpoints are checked for TLS here, so callers can use the result directly.
 */
export async function discoverEndpoints(
  http: HttpClient,
  input: DiscoveryInput,
): Promise<SsoEndpoints> {
  const url = new URL(
    input.discoveryUrl ??
      `${input.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
  );
  assertSecureEndpoint(url.toString(), "discovery endpoint");

  const response = await http.send({
    url: url.toString(),
    headers: { accept: "application/json" },
    timeoutMs: input.timeoutMs,
  });
  if (!response.ok) {
    throw new SsoError(
      "malformed_response",
      `discovery returned HTTP ${response.status}`,
    );
  }

  let document: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(response.body);
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    document = parsed as Record<string, unknown>;
  } catch {
    throw new SsoError("malformed_response", "discovery is not JSON");
  }

  const issuer = requireString(document, "issuer");
  if (issuer.replace(/\/+$/, "") !== input.issuer.replace(/\/+$/, "")) {
    throw new SsoError("issuer_mismatch", "discovery describes another issuer");
  }

  const authorizationEndpoint = assertSecureEndpoint(
    requireString(document, "authorization_endpoint"),
    "authorization endpoint",
  ).toString();
  const tokenEndpoint = assertSecureEndpoint(
    requireString(document, "token_endpoint"),
    "token endpoint",
  ).toString();
  const endSession = optionalString(document, "end_session_endpoint");
  const jwks = optionalString(document, "jwks_uri");

  if (!jwks) {
    throw new SsoError("malformed_response", "discovery has no jwks_uri");
  }

  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    endSessionEndpoint: endSession
      ? assertSecureEndpoint(endSession, "end-session endpoint").toString()
      : undefined,
    jwksUri: assertSecureEndpoint(jwks, "JWKS endpoint").toString(),
  };
}
