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
 * The manifest helpers emit Linear's published OAuth app manifest schema:
 * `schemaVersion`, `developer`, `oauth` and an optional `webhook` block.
 * Scopes and `actor=app` belong to the authorization request, not the app
 * manifest. `buildLinearAppManifestUrl` wraps the JSON in Linear's pre-filled
 * application-creation URL; registration remains an explicit operator step.
 *
 * Authorization codes and configured OAuth secrets are redacted from bounded
 * token-request error details. `LinearOAuthError` carries the HTTP status and
 * the OAuth error code/description; raw token responses are never included.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const LINEAR_AUTHORIZE_ENDPOINT = 'https://linear.app/oauth/authorize';
export const LINEAR_TOKEN_ENDPOINT = 'https://api.linear.app/oauth/token';
export const LINEAR_APP_CREATE_ENDPOINT = 'https://linear.app/settings/api/applications/new';
export const LINEAR_APP_MANIFEST_SCHEMA_URL =
  'https://linear.app/.well-known/oauth-app-manifest.schema.json';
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
  'oauth:create',
  'customer:read',
  'customer:write',
  'initiative:read',
  'initiative:write',
  'customView:read',
  'app:assignable',
  'app:mentionable',
] as const;
export const LINEAR_OAUTH_DEFAULT_DEVELOPER = 'Dirgha';
export const LINEAR_OAUTH_DEFAULT_MANIFEST_NAME = 'Dirgha Agent';
export const LINEAR_OAUTH_DEFAULT_CLIENT_URI = 'https://github.com/Dirgha-AI/dirgha';
export const LINEAR_OAUTH_DEFAULT_WEBHOOK_EVENTS = ['AgentSessionEvent'] as const;
export const LINEAR_WEBHOOK_RESOURCE_TYPES = [
  'AgentSessionEvent',
  'Comment',
  'CustomerNeed',
  'Customer',
  'Cycle',
  'Document',
  'Reaction',
  'FeatureFlagChangeRequest',
  'AppUserNotification',
  'InitiativeUpdate',
  'Initiative',
  'IssueLabel',
  'IssueSLA',
  'Attachment',
  'Issue',
  'OAuthAuthorization',
  'PermissionChange',
  'ProjectLabel',
  'ProjectUpdate',
  'Project',
  'ReleaseNote',
  'Release',
  'User',
] as const;

const KNOWN_SCOPES = new Set<string>(LINEAR_OAUTH_KNOWN_SCOPES);
const APP_ONLY_SCOPES = new Set<string>([
  'customer:read',
  'customer:write',
  'initiative:read',
  'initiative:write',
  'customView:read',
  'app:assignable',
  'app:mentionable',
]);
const WEBHOOK_RESOURCE_TYPES = new Set<string>(LINEAR_WEBHOOK_RESOURCE_TYPES);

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
  if (actor === 'app' && scopes.includes('admin')) {
    throw new LinearOAuthError('The admin scope cannot be requested with actor=app.', 'invalid_scope');
  }
  if (actor === 'user' && scopes.some((scope) => APP_ONLY_SCOPES.has(scope))) {
    throw new LinearOAuthError('App-only scopes cannot be requested with actor=user.', 'invalid_scope');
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

function redactLinearOAuthSecrets(message: string, params: Record<string, string>): string {
  let redacted = message;
  for (const key of ['client_secret', 'code', 'refresh_token']) {
    const secret = params[key];
    if (!secret) continue;
    const representations = new Set([
      secret,
      encodeURIComponent(secret),
      new URLSearchParams({ secret }).toString().slice('secret='.length),
    ]);
    for (const representation of [...representations].sort((a, b) => b.length - a.length)) {
      redacted = redacted.split(representation).join('<redacted>');
    }
  }
  return redacted.slice(0, 256);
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
    throw new LinearOAuthError(
      `Linear OAuth token request failed: ${redactLinearOAuthSecrets(detail, params)}`,
      'network_error',
    );
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new LinearOAuthError(
      'Linear OAuth token response could not be read.',
      'network_error',
      response.status,
    );
  }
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
    const oauthError =
      typeof payload.error === 'string' ? redactLinearOAuthSecrets(payload.error, params) : '';
    const description =
      typeof payload.error_description === 'string'
        ? redactLinearOAuthSecrets(payload.error_description, params)
        : '';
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

export type LinearAppDistribution = 'private' | 'public';
export type LinearWebhookResourceType = (typeof LINEAR_WEBHOOK_RESOURCE_TYPES)[number];

export interface BuildLinearAppManifestInput {
  name: string;
  description?: string;
  developer?: string;
  clientUri?: string;
  redirectUris: readonly string[];
  distribution?: LinearAppDistribution;
  iconUrl?: string;
  webhookUrl?: string;
  webhookEnabled?: boolean;
  webhookEvents?: readonly string[];
}

export interface LinearAppManifest {
  $schema: typeof LINEAR_APP_MANIFEST_SCHEMA_URL;
  schemaVersion: '1.0.0';
  distribution: LinearAppDistribution;
  display: { description: string; iconUrl?: string };
  developer: { name: string };
  oauth: {
    client_name: string;
    client_uri: string;
    redirect_uris: string[];
    grant_types: ['authorization_code'];
  };
  webhook?: {
    enabled: boolean;
    url: string;
    resourceTypes: LinearWebhookResourceType[];
  };
}

function requireManifestName(value: unknown, field: string): string {
  const name = requireTrimmedString(value, field);
  if (name.length < 2 || name.length > 80) {
    throw new LinearOAuthError(`${field} must be between 2 and 80 characters.`, 'invalid_manifest');
  }
  return name;
}

function validateUniqueValues(values: readonly string[], field: string): void {
  if (new Set(values).size !== values.length) {
    throw new LinearOAuthError(`${field} must contain unique values.`, 'invalid_manifest');
  }
}

export function buildLinearAppManifest(input: BuildLinearAppManifestInput): LinearAppManifest {
  const name = requireManifestName(input.name, 'name');
  if (/linear/i.test(name) || /https?:\/\//i.test(name)) {
    throw new LinearOAuthError(
      'The Linear OAuth client name must not contain "Linear" or a URL.',
      'invalid_manifest',
    );
  }
  if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0) {
    throw new LinearOAuthError(
      'At least one redirect URI is required for the Linear app manifest.',
      'invalid_redirect_uri',
    );
  }
  if (input.redirectUris.length > 32) {
    throw new LinearOAuthError('A Linear app manifest accepts at most 32 redirect URIs.', 'invalid_manifest');
  }
  const redirectUris = input.redirectUris.map((uri) => validateHttpUrl(uri, 'redirectUris'));
  validateUniqueValues(redirectUris, 'redirectUris');

  const developer = requireManifestName(input.developer ?? LINEAR_OAUTH_DEFAULT_DEVELOPER, 'developer');
  const description =
    typeof input.description === 'string' && input.description.trim().length > 0
      ? input.description.trim()
      : `${name} - Dirgha agent application for Linear.`;
  if (description.length > 1000) {
    throw new LinearOAuthError('description must be at most 1000 characters.', 'invalid_manifest');
  }
  const distribution = input.distribution ?? 'private';
  if (distribution !== 'private' && distribution !== 'public') {
    throw new LinearOAuthError("distribution must be 'private' or 'public'.", 'invalid_manifest');
  }
  const clientUri = validateHttpUrl(
    input.clientUri ?? LINEAR_OAUTH_DEFAULT_CLIENT_URI,
    'clientUri',
  );
  const iconUrl = input.iconUrl === undefined ? undefined : validateHttpUrl(input.iconUrl, 'iconUrl');

  if (
    input.webhookUrl === undefined &&
    (input.webhookEvents !== undefined || input.webhookEnabled !== undefined)
  ) {
    throw new LinearOAuthError(
      'webhookEvents and webhookEnabled require webhookUrl.',
      'invalid_webhook_url',
    );
  }
  let webhook: LinearAppManifest['webhook'];
  if (input.webhookUrl !== undefined) {
    const webhookUrl = validateHttpUrl(input.webhookUrl, 'webhookUrl');
    if (new URL(webhookUrl).protocol !== 'https:') {
      throw new LinearOAuthError('webhookUrl must use https.', 'invalid_webhook_url');
    }
    const events = input.webhookEvents ?? LINEAR_OAUTH_DEFAULT_WEBHOOK_EVENTS;
    if (events.length === 0 || events.length > LINEAR_WEBHOOK_RESOURCE_TYPES.length) {
      throw new LinearOAuthError('webhookEvents must contain between 1 and 23 events.', 'invalid_manifest');
    }
    const resourceTypes = events.map((event) => {
      const resource = requireTrimmedString(event, 'webhookEvents');
      if (!WEBHOOK_RESOURCE_TYPES.has(resource)) {
        throw new LinearOAuthError(`Unknown Linear webhook resource type: ${resource}`, 'invalid_manifest');
      }
      return resource as LinearWebhookResourceType;
    });
    validateUniqueValues(resourceTypes, 'webhookEvents');
    webhook = {
      enabled: input.webhookEnabled ?? true,
      url: webhookUrl,
      resourceTypes,
    };
  }

  return {
    $schema: LINEAR_APP_MANIFEST_SCHEMA_URL,
    schemaVersion: '1.0.0',
    distribution,
    display: { description, ...(iconUrl !== undefined ? { iconUrl } : {}) },
    developer: { name: developer },
    oauth: {
      client_name: name,
      client_uri: clientUri,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code'],
    },
    ...(webhook !== undefined ? { webhook } : {}),
  };
}

export function buildLinearAppManifestUrl(manifest: LinearAppManifest): string {
  const url = new URL(
    `https://linear.app/settings/api/applications/${manifest.distribution}/new`,
  );
  url.searchParams.set('manifest', JSON.stringify(manifest));
  return url.toString();
}
