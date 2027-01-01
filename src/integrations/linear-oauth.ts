/**
 * Linear OAuth 2.0 (actor=app) and application manifest helpers for the
 * Dirgha Linear Agent integration.
 *
 * Agent applications authorize with `actor=app` and the scopes `read`,
 * `write`, `app:assignable` and `app:mentionable`. An app-actor token can be
 * assigned to issues, mentioned in comments and used to create agent sessions
 * proactively.
 *
 * Endpoints and parameters:
 *   - Authorize: https://linear.app/oauth/authorize
 *       response_type=code, client_id, redirect_uri, scope (comma-separated),
 *       state, actor=app
 *   - Token: https://api.linear.app/oauth/token (POST,
 *       application/x-www-form-urlencoded)
 *       grant_type=authorization_code: code, client_id, client_secret,
 *         redirect_uri
 *       grant_type=refresh_token: refresh_token, client_id, client_secret
 *     Response: { access_token, token_type, expires_in, scope, refresh_token? }
 *
 * App manifest shape returned by `buildLinearAppManifest`:
 *   {
 *     "name": "...",
 *     "description": "...",
 *     "developer": "Dirgha",
 *     "scopes": ["read", "write", "app:assignable", "app:mentionable"],
 *     "redirectUris": ["http://127.0.0.1:8787/callback"],
 *     "actor": "app",
 *     "webhookUrl": "https://...",           // omitted unless provided
 *     "webhookEvents": ["AgentSessionEvent"] // agent-session events by default
 *   }
 * Linear application registration itself is an operator step in Linear; this
 * module only builds the manifest and the OAuth URLs/exchanges.
 *
 * Secrets and tokens never appear in error messages: `LinearOAuthError`
 * carries the HTTP status and the OAuth error code/description only.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const LINEAR_AUTHORIZE_ENDPOINT = 'https://linear.app/oauth/authorize';
export const LINEAR_TOKEN_ENDPOINT = 'https://api.linear.app/oauth/token';
export const LINEAR_OAUTH_DEFAULT_SCOPES = [
  'read',
  'write',
  'app:assignable',
  'app:mentionable',
] as const;
export const LINEAR_OAUTH_KNOWN_SCOPES = [
  'read',
  'write',
  'issues:create',
  'comments:create',
  'timeSchedule:write',
  'admin',
  'app:assignable',
  'app:mentionable',
] as const;
export const LINEAR_OAUTH_DEFAULT_DEVELOPER = 'Dirgha';
export const LINEAR_OAUTH_DEFAULT_MANIFEST_NAME = 'Dirgha Agent';
export const LINEAR_OAUTH_DEFAULT_WEBHOOK_EVENTS = ['AgentSessionEvent'] as const;

const KNOWN_SCOPES = new Set<string>(LINEAR_OAUTH_KNOWN_SCOPES);

export class LinearOAuthError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(message: string, code: string, status?: number) {
    super(message);
    this.name = 'LinearOAuthError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function requireTrimmedString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LinearOAuthError(`${field} must be a non-empty string.`, 'invalid_input');
  }
  return value.trim();
}

function requireRawString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new LinearOAuthError(`${field} must be a non-empty string.`, 'invalid_input');
  }
  return value;
}

function validateHttpUrl(value: unknown, field: string): string {
  const raw = requireTrimmedString(value, field);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new LinearOAuthError(`${field} must be an absolute URL.`, 'invalid_redirect_uri');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new LinearOAuthError(`${field} must use http or https.`, 'invalid_redirect_uri');
  }
  return raw;
}

export function normalizeLinearOAuthScopes(scopes?: readonly string[]): string[] {
  const list = scopes === undefined ? [...LINEAR_OAUTH_DEFAULT_SCOPES] : Array.from(scopes);
  if (list.length === 0) {
    throw new LinearOAuthError('At least one Linear OAuth scope is required.', 'invalid_scope');
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string') {
      throw new LinearOAuthError('Linear OAuth scopes must be strings.', 'invalid_scope');
    }
    const scope = entry.trim();
    if (scope.length === 0) {
      throw new LinearOAuthError('Linear OAuth scopes must not be empty.', 'invalid_scope');
    }
    if (!KNOWN_SCOPES.has(scope)) {
      throw new LinearOAuthError(`Unknown Linear OAuth scope: ${scope}`, 'invalid_scope');
    }
    if (!seen.has(scope)) {
      seen.add(scope);
      normalized.push(scope);
    }
  }
  return normalized;
}

export type LinearOAuthActor = 'app' | 'user';

export interface BuildLinearAuthorizeUrlInput {
  clientId: string;
  redirectUri: string;
  scopes?: readonly string[];
  state: string;
  actor?: LinearOAuthActor;
}

export function buildLinearAuthorizeUrl(input: BuildLinearAuthorizeUrlInput): string {
  const clientId = requireTrimmedString(input.clientId, 'clientId');
  const redirectUri = validateHttpUrl(input.redirectUri, 'redirectUri');
  const state = requireRawString(input.state, 'state');
  const scopes = normalizeLinearOAuthScopes(input.scopes);
  const actor = input.actor ?? 'app';
  if (actor !== 'app' && actor !== 'user') {
    throw new LinearOAuthError("actor must be 'app' or 'user'.", 'invalid_actor');
  }
  const url = new URL(LINEAR_AUTHORIZE_ENDPOINT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', scopes.join(','));
  url.searchParams.set('state', state);
  url.searchParams.set('actor', actor);
  return url.toString();
}

export function createLinearOAuthState(): string {
  return randomBytes(32).toString('base64url');
}

export function verifyLinearOAuthState(expected: string | undefined, actual: string | undefined): boolean {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  if (expected.length === 0 || actual.length === 0) return false;
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const actualDigest = createHash('sha256').update(actual, 'utf8').digest();
  return timingSafeEqual(expectedDigest, actualDigest);
}

export interface LinearOAuthToken {
  accessToken: string;
  tokenType: string;
  expiresIn?: number;
  scope: string;
  refreshToken?: string;
}

export interface LinearOAuthFetchOptions {
  endpoint?: string;
  fetch?: typeof fetch;
}

export interface ExchangeLinearCodeInput extends LinearOAuthFetchOptions {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface RefreshLinearTokenInput extends LinearOAuthFetchOptions {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
}

async function postLinearToken(
  params: Record<string, string>,
  options: LinearOAuthFetchOptions,
): Promise<LinearOAuthToken> {
  const endpoint = options.endpoint ?? LINEAR_TOKEN_ENDPOINT;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new LinearOAuthError(
      'No fetch implementation is available for the Linear OAuth token request.',
      'fetch_unavailable',
    );
  }
  const body = new URLSearchParams(params).toString();
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new LinearOAuthError(`Linear OAuth token request failed: ${detail}`, 'network_error');
  }
  const text = await response.text();
  let payload: Record<string, unknown> = {};
  let parsedOk = false;
  if (text.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
      parsedOk = true;
    } catch {
      parsedOk = false;
    }
  }
  if (!response.ok) {
    const oauthError = typeof payload.error === 'string' ? payload.error : '';
    const description = typeof payload.error_description === 'string' ? payload.error_description : '';
    const detail = [oauthError, description].filter((part) => part.length > 0).join(': ');
    throw new LinearOAuthError(
      `Linear OAuth token request failed with HTTP ${response.status}${detail ? ` (${detail})` : ''}`,
      oauthError || 'token_request_failed',
      response.status,
    );
  }
  if (text.trim().length > 0 && !parsedOk) {
    throw new LinearOAuthError(
      'Linear OAuth token response is not valid JSON.',
      'invalid_response',
      response.status,
    );
  }
  const accessToken = typeof payload.access_token === 'string' ? payload.access_token : '';
  if (accessToken.length === 0) {
    throw new LinearOAuthError(
      'Linear OAuth token response is missing access_token.',
      'missing_access_token',
      response.status,
    );
  }
  const tokenType =
    typeof payload.token_type === 'string' && payload.token_type.length > 0
      ? payload.token_type
      : 'Bearer';
  const expiresIn =
    typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in)
      ? payload.expires_in
      : undefined;
  let scope = '';
  if (typeof payload.scope === 'string') {
    scope = payload.scope;
  } else if (Array.isArray(payload.scope)) {
    scope = payload.scope.filter((entry): entry is string => typeof entry === 'string').join(' ');
  }
  const refreshToken =
    typeof payload.refresh_token === 'string' && payload.refresh_token.length > 0
      ? payload.refresh_token
      : undefined;
  return {
    accessToken,
    tokenType,
    ...(expiresIn !== undefined ? { expiresIn } : {}),
    scope,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
  };
}

export async function exchangeLinearCode(input: ExchangeLinearCodeInput): Promise<LinearOAuthToken> {
  const code = requireRawString(input.code, 'code');
  const clientId = requireTrimmedString(input.clientId, 'clientId');
  const clientSecret = requireRawString(input.clientSecret, 'clientSecret');
  const redirectUri = validateHttpUrl(input.redirectUri, 'redirectUri');
  return postLinearToken(
    {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    },
    input,
  );
}

export async function refreshLinearToken(input: RefreshLinearTokenInput): Promise<LinearOAuthToken> {
  const refreshToken = requireRawString(input.refreshToken, 'refreshToken');
  const clientId = requireTrimmedString(input.clientId, 'clientId');
  const clientSecret = requireRawString(input.clientSecret, 'clientSecret');
  return postLinearToken(
    {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    },
    input,
  );
}

export interface BuildLinearAppManifestInput {
  name: string;
  description?: string;
  developer?: string;
  redirectUris: readonly string[];
  scopes?: readonly string[];
  webhookUrl?: string;
  webhookEvents?: readonly string[];
}

export interface LinearAppManifest {
  name: string;
  description: string;
  developer: string;
  scopes: string[];
  redirectUris: string[];
  actor: LinearOAuthActor;
  webhookUrl?: string;
  webhookEvents: string[];
}

export function buildLinearAppManifest(input: BuildLinearAppManifestInput): LinearAppManifest {
  const name = requireTrimmedString(input.name, 'name');
  if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0) {
    throw new LinearOAuthError(
      'At least one redirect URI is required for the Linear app manifest.',
      'invalid_redirect_uri',
    );
  }
  const redirectUris = input.redirectUris.map((uri) => validateHttpUrl(uri, 'redirectUris'));
  const scopes = normalizeLinearOAuthScopes(input.scopes);
  const developer =
    typeof input.developer === 'string' && input.developer.trim().length > 0
      ? input.developer.trim()
      : LINEAR_OAUTH_DEFAULT_DEVELOPER;
  const description =
    typeof input.description === 'string' && input.description.trim().length > 0
      ? input.description.trim()
      : `${name} - Dirgha agent application for Linear.`;
  const webhookUrl =
    input.webhookUrl === undefined ? undefined : validateHttpUrl(input.webhookUrl, 'webhookUrl');
  const webhookEvents =
    input.webhookEvents && input.webhookEvents.length > 0
      ? Array.from(input.webhookEvents).map((event) => requireTrimmedString(event, 'webhookEvents'))
      : [...LINEAR_OAUTH_DEFAULT_WEBHOOK_EVENTS];
  return {
    name,
    description,
    developer,
    scopes,
    redirectUris,
    actor: 'app',
    ...(webhookUrl !== undefined ? { webhookUrl } : {}),
    webhookEvents,
  };
}
