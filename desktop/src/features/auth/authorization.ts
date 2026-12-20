/**
 * The authorization request and the redirect that answers it.
 *
 * `createAuthorizationRequest` mints the state, nonce and PKCE verifier in one
 * place and builds the URL; `parseAuthorizationCallback` and
 * `correlateCallback` are the only code that reads the redirect. Protocol
 * parameters are never overridable by the caller, and the state is checked
 * before the error or code is looked at — a redirect that does not carry our
 * state is treated as unbound, not as a provider error we can trust.
 */

import { SsoError, safeLabel } from "./errors";
import {
  type CryptoAdapter,
  createPkcePair,
  createWebCryptoAdapter,
  randomToken,
  secureEqual,
} from "./pkce";
import { endpointHost } from "./urls";

export const DEFAULT_SSO_SCOPES = ["openid", "profile", "email"] as const;

const RESERVED_PARAMS = new Set([
  "response_type",
  "client_id",
  "redirect_uri",
  "scope",
  "state",
  "nonce",
  "code_challenge",
  "code_challenge_method",
]);

export interface AuthorizationInput {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes?: readonly string[];
  /** e.g. `prompt: "select_account"`. Reserved protocol params are ignored. */
  extraParams?: Record<string, string>;
}

export interface AuthorizationRequest {
  url: string;
  state: string;
  nonce: string;
  redirectUri: string;
  verifier: string;
  authorizationHost: string;
}

export async function createAuthorizationRequest(
  input: AuthorizationInput,
  crypto: CryptoAdapter = createWebCryptoAdapter(),
): Promise<AuthorizationRequest> {
  if (!input.clientId.trim()) {
    throw new SsoError("unsupported", "no client id configured");
  }
  const pkce = await createPkcePair(crypto);
  const state = randomToken(crypto);
  const nonce = randomToken(crypto);

  const url = new URL(input.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set(
    "scope",
    (input.scopes && input.scopes.length > 0
      ? input.scopes
      : DEFAULT_SSO_SCOPES
    ).join(" "),
  );
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", pkce.challenge);
  url.searchParams.set("code_challenge_method", pkce.method);
  for (const [key, value] of Object.entries(input.extraParams ?? {})) {
    if (RESERVED_PARAMS.has(key)) continue;
    url.searchParams.set(key, value);
  }

  return {
    url: url.toString(),
    state,
    nonce,
    redirectUri: input.redirectUri,
    verifier: pkce.verifier,
    authorizationHost: endpointHost(input.authorizationEndpoint),
  };
}

export interface AuthorizationCallback {
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}

export function parseAuthorizationCallback(raw: string): AuthorizationCallback {
  let url: URL;
  try {
    url = new URL(raw, "http://127.0.0.1/");
  } catch {
    throw new SsoError("malformed_response", "callback is not a URL");
  }
  const params = url.searchParams;
  return {
    code: params.get("code") ?? undefined,
    state: params.get("state") ?? undefined,
    error: params.get("error") ?? undefined,
    errorDescription: params.get("error_description") ?? undefined,
  };
}

/** Throw one of the state/error/code failures, or return the code to redeem. */
export function correlateCallback(
  callback: AuthorizationCallback,
  expectedState: string,
): { code: string; state: string } {
  if (!callback.state) {
    throw new SsoError("invalid_state", "callback carried no state");
  }
  if (!secureEqual(callback.state, expectedState)) {
    throw new SsoError("state_mismatch", "callback state did not match");
  }
  if (callback.error) {
    if (callback.error === "access_denied") {
      throw new SsoError(
        "access_denied",
        safeLabel(callback.errorDescription) ?? "the provider declined",
      );
    }
    throw new SsoError(
      "idp_error",
      safeLabel(callback.error) ?? "provider returned an error",
    );
  }
  if (!callback.code) {
    throw new SsoError("malformed_response", "callback carried no code");
  }
  return { code: callback.code, state: callback.state };
}
