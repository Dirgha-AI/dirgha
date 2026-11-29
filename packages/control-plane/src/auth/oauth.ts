/**
 * OAuth 2.0 provider plumbing: authorisation URLs, PKCE, code exchange and
 * profile fetch for GitHub and Google.
 *
 * Nothing here decides about accounts or sessions — that is `oauth-routes.ts`.
 * Provider endpoint URLs come from configuration so the whole flow can run
 * against a local stand-in in tests without changing a line of this file.
 */

import { createHash, randomBytes } from "node:crypto";
import type { AppConfig, OAuthProviderConfig, OAuthProviderId } from "../config.ts";
import { oauthEnabled, oauthProvider } from "../config.ts";
import { ApiError } from "../http/errors.ts";

export const OAUTH_PROVIDERS: readonly OAuthProviderId[] = ["github", "google"] as const;
export const OAUTH_STATE_COOKIE = "dirgha_oauth";
export const OAUTH_STATE_BYTES = 32;
export const OAUTH_VERIFIER_BYTES = 32;
const PROVIDER_TIMEOUT_MS = 10_000;
const NAME_MAX_LENGTH = 120;

export const OAUTH_SCOPES: Record<OAuthProviderId, string> = {
  github: "read:user user:email repo",
  google: "openid email profile",
};

export function isProviderId(value: unknown): value is OAuthProviderId {
  return value === "github" || value === "google";
}

export function providerEnabled(config: AppConfig, id: OAuthProviderId): boolean {
  return oauthEnabled(config, id);
}

export function callbackPath(id: OAuthProviderId): string {
  return `/api/auth/callback/${id}`;
}

/** Opaque single-use state; only its SHA-256 is stored. */
export function mintState(): string {
  return randomBytes(OAUTH_STATE_BYTES).toString("base64url");
}

/** PKCE verifier plus its S256 challenge (RFC 7636 §4.2). */
export function mintPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(OAUTH_VERIFIER_BYTES).toString("base64url");
  return { verifier, challenge: codeChallenge(verifier) };
}

export function codeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

/**
 * Public origin for the callback URL: the configured base, or the origin the
 * request actually arrived on when the deployment does not pin one.
 */
export function redirectBase(config: AppConfig, req: { headers: Record<string, string | string[] | undefined> }): string {
  if (config.oauth.redirectBase) return config.oauth.redirectBase;
  const forwarded = req.headers["x-forwarded-proto"];
  const proto = typeof forwarded === "string" && forwarded.split(",")[0]?.trim() === "https" ? "https" : "http";
  const host = typeof req.headers.host === "string" ? req.headers.host : `${config.host}:${config.port}`;
  return `${proto}://${host}`;
}

export function redirectUriFor(
  config: AppConfig,
  id: OAuthProviderId,
  req: { headers: Record<string, string | string[] | undefined> },
): string {
  return `${redirectBase(config, req)}${callbackPath(id)}`;
}

/** The provider's consent URL. Authorisation-code flow only, never implicit. */
export function buildAuthorizeUrl(input: {
  provider: OAuthProviderConfig;
  providerId: OAuthProviderId;
  state: string;
  challenge: string;
  redirectUri: string;
}): string {
  const url = new URL(input.provider.authorizeUrl);
  url.searchParams.set("client_id", input.provider.clientId as string);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", OAUTH_SCOPES[input.providerId]);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (input.providerId === "google") {
    url.searchParams.set("access_type", "online");
    url.searchParams.set("prompt", "select_account");
  }
  return url.toString();
}

export interface OAuthProfile {
  providerUserId: string;
  /** Always a provider-verified address; an unverified one never reaches here. */
  email: string;
  displayName: string;
  avatarUrl: string | null;
}

function sanitizeProviderCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,48}$/.test(value) ? value : undefined;
}

async function providerFetch(url: string, init: RequestInit, label: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network_error";
    throw new ApiError(502, "oauth_provider_unavailable", `${label} is unreachable (${reason})`);
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    throw new ApiError(502, "oauth_provider_unavailable", `${label} returned a non-JSON response`, {
      status: response.status,
    });
  }
  if (!response.ok) {
    throw new ApiError(502, "oauth_provider_unavailable", `${label} rejected the request`, {
      status: response.status,
    });
  }
  return body;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Exchange an authorisation code for an access token, with the PKCE verifier. */
export async function exchangeCode(input: {
  config: AppConfig;
  providerId: OAuthProviderId;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<string> {
  const provider = oauthProvider(input.config, input.providerId);
  const form = new URLSearchParams({
    client_id: provider.clientId as string,
    client_secret: provider.clientSecret as string,
    code: input.code,
    code_verifier: input.codeVerifier,
    redirect_uri: input.redirectUri,
    grant_type: "authorization_code",
  });
  const body = record(
    await providerFetch(
      provider.tokenUrl,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: form.toString(),
      },
      "The token endpoint",
    ),
  );
  const accessToken = text(body.access_token);
  if (!accessToken) {
    const code = sanitizeProviderCode(body.error);
    throw new ApiError(
      400,
      "oauth_exchange_failed",
      "The provider rejected the authorisation code",
      code ? { providerError: code } : undefined,
    );
  }
  return accessToken;
}

function profileName(candidates: Array<string | undefined>, email: string): string {
  for (const candidate of candidates) {
    if (candidate) return candidate.slice(0, NAME_MAX_LENGTH);
  }
  return email.slice(0, email.indexOf("@"));
}

async function githubProfile(provider: OAuthProviderConfig, accessToken: string): Promise<OAuthProfile> {
  const headers = {
    authorization: `Bearer ${accessToken}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "dirgha-control-plane",
  };
  const user = record(await providerFetch(`${provider.apiBase}/user`, { headers }, "The GitHub profile API"));
  const id = typeof user.id === "number" ? String(user.id) : text(user.id);
  if (!id) {
    throw new ApiError(502, "oauth_profile_failed", "GitHub returned no account id");
  }

  // `/user` carries no verification flag, so only `/user/emails` can prove it.
  const emails = await providerFetch(`${provider.apiBase}/user/emails`, { headers }, "The GitHub email API");
  const verified = (Array.isArray(emails) ? emails.map(record) : [])
    .filter((entry) => entry.verified === true)
    .map((entry) => ({ email: text(entry.email), primary: entry.primary === true }))
    .filter((entry): entry is { email: string; primary: boolean } => entry.email !== undefined);
  const chosen = verified.find((entry) => entry.primary) ?? verified[0];
  if (!chosen) {
    throw new ApiError(
      403,
      "oauth_email_unverified",
      "GitHub did not report a verified email address for this account",
    );
  }
  const email = chosen.email.toLowerCase();
  return {
    providerUserId: id,
    email,
    displayName: profileName([text(user.name), text(user.login)], email),
    avatarUrl: text(user.avatar_url) ?? null,
  };
}

async function googleProfile(provider: OAuthProviderConfig, accessToken: string): Promise<OAuthProfile> {
  const info = record(
    await providerFetch(
      `${provider.apiBase}/v1/userinfo`,
      { headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } },
      "The Google userinfo API",
    ),
  );
  const id = text(info.sub);
  if (!id) throw new ApiError(502, "oauth_profile_failed", "Google returned no subject identifier");
  const email = text(info.email);
  if (!email || info.email_verified !== true) {
    throw new ApiError(403, "oauth_email_unverified", "Google did not report a verified email address");
  }
  const normalised = email.toLowerCase();
  return {
    providerUserId: id,
    email: normalised,
    displayName: profileName([text(info.name), text(info.given_name)], normalised),
    avatarUrl: text(info.picture) ?? null,
  };
}

/** Fetch a verified profile. Anything unverified is refused, never downgraded. */
export async function fetchProfile(input: {
  config: AppConfig;
  providerId: OAuthProviderId;
  accessToken: string;
}): Promise<OAuthProfile> {
  const provider = oauthProvider(input.config, input.providerId);
  return input.providerId === "github"
    ? githubProfile(provider, input.accessToken)
    : googleProfile(provider, input.accessToken);
}

/**
 * A post-login path we are willing to redirect to: same-origin absolute path
 * only, so a supplied `redirect` cannot become an open redirect.
 */
export function safeRedirectPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (raw.length > 512 || !raw.startsWith("/") || raw.startsWith("//")) return null;
  if (raw.includes("\\") || /[\u0000-\u001f]/.test(raw)) return null;
  return raw;
}
