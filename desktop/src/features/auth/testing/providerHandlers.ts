/**
 * The provider's protocol endpoints: authorize and token.
 *
 * Split from the server lifecycle in `fakeIdp.ts` so each file stays readable.
 * Every decision here is made from what the client actually sent — the
 * challenge recorded with the code, the verifier recomputed on redemption, the
 * key the ID token is signed with — so a passing test is evidence about the
 * wire rather than about a stub.
 */

import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type KeyRing, type SigningKey } from "./keyRing";
import {
  CODE_VERIFIER,
  authorizeRefusal,
  isLoopbackRedirect,
  json,
  readBody,
  redirect,
} from "./providerWire";

export type FakeIdpMode =
  | "ok"
  | "deny"
  | "tamper-state"
  | "bad-nonce"
  | "bad-issuer"
  | "bad-audience"
  | "expired-token"
  | "expire-code"
  | "refresh-fails"
  | "stale-signing-key"
  | "server-error";

export interface TokenRequestRecord {
  grantType: string;
  clientId?: string;
  redirectUri?: string;
  codeVerifier?: string;
  codeChallengeMethod?: string;
  refreshToken?: string;
  scope?: string;
}

export interface PendingCode {
  challenge: string;
  nonce: string;
  redirectUri: string;
  clientId: string;
  used: boolean;
}

export interface ProviderLog {
  authorizeRequests: URLSearchParams[];
  tokenRequests: TokenRequestRecord[];
  signedKeyIds: string[];
  rejectedRedirects: string[];
  accessTokens: string[];
  refreshTokens: string[];
}

export interface ProviderContext {
  readonly clientId: string;
  readonly ring: KeyRing;
  readonly codes: Map<string, PendingCode>;
  readonly validRefreshTokens: Set<string>;
  readonly log: ProviderLog;
  mode(): FakeIdpMode;
  issuer(): string;
}

/** A retired key may still sign, which is how a stale token looks. */
function signingKey(context: ProviderContext): SigningKey {
  if (context.mode() === "stale-signing-key") {
    const retired = context.ring.retired();
    if (retired.length > 0) return retired[0];
  }
  return context.ring.active();
}

function claimsFor(
  context: ProviderContext,
  nonce: string,
): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  const expired = context.mode() === "expired-token";
  return {
    iss:
      context.mode() === "bad-issuer"
        ? `${context.issuer()}/other`
        : context.issuer(),
    aud:
      context.mode() === "bad-audience"
        ? `${context.clientId}-other`
        : context.clientId,
    sub: "user-asha",
    exp: expired ? now - 900 : now + 300,
    iat: expired ? now - 1_800 : now,
    nonce: context.mode() === "bad-nonce" ? "not-the-nonce" : nonce,
    email: "asha@example.test",
    email_verified: true,
    name: "Asha Rao",
  };
}

function mintIdToken(context: ProviderContext, nonce: string): string {
  const key = signingKey(context);
  context.log.signedKeyIds.push(key.kid);
  return context.ring.sign(
    key,
    { alg: "RS256", typ: "JWT", kid: key.kid },
    claimsFor(context, nonce),
  );
}

function mintTokens(context: ProviderContext): Record<string, unknown> {
  const accessToken = randomBytes(24).toString("base64url");
  const refreshToken = randomBytes(24).toString("base64url");
  context.log.accessTokens.push(accessToken);
  context.log.refreshTokens.push(refreshToken);
  context.validRefreshTokens.add(refreshToken);
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: 300,
    refresh_token: refreshToken,
  };
}

export function handleAuthorize(
  context: ProviderContext,
  url: URL,
  response: ServerResponse,
): void {
  const params = url.searchParams;
  context.log.authorizeRequests.push(new URLSearchParams(params));
  const redirectUri = params.get("redirect_uri") ?? "";
  const refusal = authorizeRefusal(params, context.clientId);
  if (refusal) {
    if (!isLoopbackRedirect(redirectUri)) {
      context.log.rejectedRedirects.push(redirectUri);
    }
    json(response, 400, {
      error: "invalid_request",
      error_description: refusal,
    });
    return;
  }
  if (context.mode() === "server-error") {
    json(response, 500, { error: "server_error" });
    return;
  }
  const returnedState = params.get("state") ?? "";
  if (context.mode() === "deny") {
    redirect(
      response,
      `${redirectUri}?error=access_denied&error_description=user+declined&state=${encodeURIComponent(
        returnedState,
      )}`,
    );
    return;
  }

  const code = randomBytes(18).toString("base64url");
  context.codes.set(code, {
    challenge: params.get("code_challenge") ?? "",
    nonce: params.get("nonce") ?? "",
    redirectUri,
    clientId: params.get("client_id") ?? "",
    used: false,
  });
  const echo =
    context.mode() === "tamper-state" ? `${returnedState}-tampered` : returnedState;
  redirect(
    response,
    `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(echo)}`,
  );
}

export async function handleToken(
  context: ProviderContext,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const params = new URLSearchParams(await readBody(request));
  const record: TokenRequestRecord = {
    grantType: params.get("grant_type") ?? "",
    clientId: params.get("client_id") ?? undefined,
    redirectUri: params.get("redirect_uri") ?? undefined,
    codeVerifier: params.get("code_verifier") ?? undefined,
    codeChallengeMethod: params.get("code_challenge_method") ?? undefined,
    refreshToken: params.get("refresh_token") ?? undefined,
    scope: params.get("scope") ?? undefined,
  };
  context.log.tokenRequests.push(record);

  if (context.mode() === "server-error") {
    json(response, 500, { error: "server_error" });
    return;
  }

  if (record.grantType === "authorization_code") {
    if (context.mode() === "expire-code") {
      json(response, 400, {
        error: "invalid_grant",
        error_description: "authorization code has expired",
      });
      return;
    }
    const code = params.get("code") ?? "";
    const pending = context.codes.get(code);
    if (!pending || pending.used) {
      json(response, 400, {
        error: "invalid_grant",
        error_description: "the code is unknown, expired or already redeemed",
      });
      return;
    }
    if (
      record.clientId !== context.clientId ||
      params.get("redirect_uri") !== pending.redirectUri
    ) {
      json(response, 400, {
        error: "invalid_grant",
        error_description: "client or redirect_uri mismatch",
      });
      return;
    }
    const verifier = params.get("code_verifier") ?? "";
    const computed = createHash("sha256").update(verifier).digest("base64url");
    if (!CODE_VERIFIER.test(verifier) || computed !== pending.challenge) {
      json(response, 400, {
        error: "invalid_grant",
        error_description: "pkce verification failed",
      });
      return;
    }
    pending.used = true;
    json(response, 200, {
      ...mintTokens(context),
      id_token: mintIdToken(context, pending.nonce),
    });
    return;
  }

  if (record.grantType === "refresh_token") {
    const token = params.get("refresh_token") ?? "";
    if (
      context.mode() === "refresh-fails" ||
      !context.validRefreshTokens.has(token)
    ) {
      json(response, 400, {
        error: "invalid_grant",
        error_description: "the refresh token is not valid",
      });
      return;
    }
    // Rotation with reuse detection: the token just presented is retired, so a
    // replay of it fails even though the session itself is still live.
    context.validRefreshTokens.delete(token);
    json(response, 200, { ...mintTokens(context), scope: "openid profile email" });
    return;
  }

  json(response, 400, { error: "unsupported_grant_type" });
}
