/**
 * The token endpoint, for the code exchange and the refresh grant.
 *
 * A provider rejection and an unreachable provider are different answers:
 * `invalid_grant` on the code exchange means the code expired or was already
 * redeemed (`expired_code`), on a refresh it means the session is over
 * (`session_expired`), while a transport failure stays `network` so the caller
 * can keep a still-valid session. Response bodies are never echoed into an
 * error — they carry tokens.
 */

import { SsoError, safeLabel } from "./errors";
import { postForm, type HttpClient } from "./httpClient";

export interface TokenResponse {
  accessToken: string;
  tokenType: string;
  expiresInSeconds: number;
  refreshToken?: string;
  idToken?: string;
  scope?: string;
}

export interface CodeExchangeInput {
  tokenEndpoint: string;
  clientId: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  clientSecret?: string;
  timeoutMs?: number;
}

export interface RefreshInput {
  tokenEndpoint: string;
  clientId: string;
  refreshToken: string;
  scopes?: readonly string[];
  clientSecret?: string;
  timeoutMs?: number;
}

/** Providers may omit `expires_in`; five minutes is the RFC 6749 default. */
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 300;

async function requestTokens(
  http: HttpClient,
  tokenEndpoint: string,
  params: Record<string, string | undefined>,
  timeoutMs: number | undefined,
  failure: "code" | "refresh",
): Promise<TokenResponse> {
  const response = await postForm(http, tokenEndpoint, params, timeoutMs);

  if (!response.ok) {
    let providerError: string | undefined;
    let description: string | undefined;
    try {
      const parsed = JSON.parse(response.body) as {
        error?: unknown;
        error_description?: unknown;
      };
      providerError = safeLabel(parsed.error);
      description = safeLabel(parsed.error_description);
    } catch {
      // A non-JSON error body is still a rejection; map it below.
    }
    if (providerError === "invalid_grant") {
      throw new SsoError(
        failure === "code" ? "expired_code" : "session_expired",
        description ?? "the provider rejected the grant",
      );
    }
    throw new SsoError(
      "idp_error",
      providerError ?? `token endpoint returned HTTP ${response.status}`,
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(response.body);
    if (!parsed || typeof parsed !== "object") throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    throw new SsoError("malformed_response", "token response is not JSON");
  }

  const accessToken = body.access_token;
  const tokenType = body.token_type;
  if (typeof accessToken !== "string" || !accessToken) {
    throw new SsoError("malformed_response", "token response has no access token");
  }
  if (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer") {
    throw new SsoError("malformed_response", "unsupported token type");
  }
  const expiresIn =
    typeof body.expires_in === "number" &&
    Number.isFinite(body.expires_in) &&
    body.expires_in > 0
      ? body.expires_in
      : DEFAULT_ACCESS_TOKEN_TTL_SECONDS;

  return {
    accessToken,
    tokenType: "Bearer",
    expiresInSeconds: expiresIn,
    refreshToken:
      typeof body.refresh_token === "string" && body.refresh_token
        ? body.refresh_token
        : undefined,
    idToken:
      typeof body.id_token === "string" && body.id_token
        ? body.id_token
        : undefined,
    scope: typeof body.scope === "string" ? body.scope : undefined,
  };
}

export function exchangeAuthorizationCode(
  http: HttpClient,
  input: CodeExchangeInput,
): Promise<TokenResponse> {
  return requestTokens(
    http,
    input.tokenEndpoint,
    {
      grant_type: "authorization_code",
      client_id: input.clientId,
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
      client_secret: input.clientSecret,
    },
    input.timeoutMs,
    "code",
  );
}

export function refreshAccessToken(
  http: HttpClient,
  input: RefreshInput,
): Promise<TokenResponse> {
  return requestTokens(
    http,
    input.tokenEndpoint,
    {
      grant_type: "refresh_token",
      client_id: input.clientId,
      refresh_token: input.refreshToken,
      scope: input.scopes && input.scopes.length > 0 ? input.scopes.join(" ") : undefined,
      client_secret: input.clientSecret,
    },
    input.timeoutMs,
    "refresh",
  );
}
