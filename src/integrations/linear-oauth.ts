/**
 * Linear OAuth 2.0 application actors and application manifests.
 *
 * This module owns only the provider protocol. It does not register an app,
 * install an app, or report either as successful. `fetchImpl` is injectable:
 * all tests exercise the wire format without contacting Linear.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname } from 'node:path';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { writePrivateFile } from '../utils/fs.js';

export const LINEAR_OAUTH_AUTHORIZE_URL = 'https://linear.app/oauth/authorize';
export const LINEAR_OAUTH_TOKEN_URL = 'https://oauth.api.linear.app/oauth/token';
export const LINEAR_APP_CREATE_URL = 'https://linear.app/settings/api/applications/new';
export const LINEAR_APP_SCHEMA = 'https://linear.app/.well-known/oauth-app-manifest.schema.json';
export const LINEAR_APP_SCOPES = ['app:assignable', 'app:mentionable'] as const;

/** Current values accepted by Linear's published manifest schema. */
export const LINEAR_MANIFEST_SCOPES = new Set([
  'read', 'write', 'issues:create', 'comments:create', 'timeSchedule:write',
  'admin', 'project:Create', 'initiative:create', 'app:assignable',
  'app:mentionable', 'app:attachment', 'app:notification',
]);

export const LINEAR_APP_SCHEMA_VERSION = '1.0.0';

export interface LinearAppManifest {
  $schema: typeof LINEAR_APP_SCHEMA;
  schemaVersion: typeof LINEAR_APP_SCHEMA_VERSION;
  distribution: 'private' | 'public';
  display?: { iconUrl?: string };
  developer: { name: string };
  oauth: {
    client_name: string;
    client_uri?: string;
    redirect_uris: string[];
    grant_types: Array<'authorization_code' | 'client_credentials'>;
  };
  webhook?: { url: string; enabled?: boolean; resourceTypes: string[] };
}

export interface LinearAppOAuthTransaction {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  codeVerifier: string;
}

export interface LinearAppAuthorization extends LinearAppOAuthTransaction {
  authorizationUrl: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

export interface LinearAppToken {
  accessToken: string;
  tokenType: 'Bearer';
  scope: string;
  actor: 'app';
  obtainedAt: string;
  expiresAt?: string;
  refreshToken?: string;
}

export class LinearOAuthError extends Error {
  constructor(message: string, readonly status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LinearOAuthError';
  }
}

function text(value: unknown, field: string, min = 1, max = 4096): string {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max) {
    throw new LinearOAuthError(`${field} must be a string of ${min}–${max} characters.`);
  }
  return value;
}

function httpUrl(value: unknown, field: string): string {
  const raw = text(value, field);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new LinearOAuthError(`${field} must be an absolute HTTP(S) URL.`);
  }
  const loopback = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new LinearOAuthError(`${field} must use HTTPS (HTTP is allowed only on loopback).`);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new LinearOAuthError(`${field} must not contain credentials or a fragment.`);
  }
  return raw;
}

function strings(value: unknown, field: string, allowEmpty = false): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new LinearOAuthError(`${field} must be ${allowEmpty ? 'an' : 'a non-empty'} array.`);
  }
  const result = value.map((entry, index) => text(entry, `${field}[${index}]`));
  if (new Set(result).size !== result.length) {
    throw new LinearOAuthError(`${field} must not contain duplicates.`);
  }
  return result;
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LinearOAuthError(`${field} must be an object.`);
  }
  return value as Record<string, unknown>;
}

export const LINEAR_RESOURCE_TYPES = new Set([
  'Comment', 'CustomerNeed', 'Customer', 'Cycle', 'Document', 'Reaction',
  'FeatureFlagChangeRequest', 'AppUserNotification', 'InitiativeUpdate',
  'Initiative', 'IssueLabel', 'IssueSLA', 'Attachment', 'Issue',
  'OAuthAuthorization', 'PermissionChange', 'ProjectLabel', 'ProjectUpdate',
  'Project', 'ReleaseNote', 'Release', 'User',
]);

function webUrl(value: unknown, field: string): string {
  const url = httpUrl(value, field);
  if (!url.startsWith('https://')) {
    throw new LinearOAuthError(`${field} must use HTTPS; public app callbacks cannot use loopback HTTP.`);
  }
  return url;
}

function fields(input: Record<string, unknown>, allowed: readonly string[], field: string): void {
  const unknown = Object.keys(input).find((key) => !allowed.includes(key));
  if (unknown) throw new LinearOAuthError(`Unknown ${field}.${unknown} field.`);
}

/** Validate untrusted JSON against the fields of Linear's published schema. */
export function validateLinearAppManifest(value: unknown): LinearAppManifest {
  const input = record(value, 'manifest');
  fields(input, ['$schema', 'schemaVersion', 'distribution', 'display', 'developer', 'oauth', 'webhook'], 'manifest');
  if (input.$schema !== LINEAR_APP_SCHEMA || input.schemaVersion !== LINEAR_APP_SCHEMA_VERSION) {
    throw new LinearOAuthError(`manifest must use ${LINEAR_APP_SCHEMA} schemaVersion ${LINEAR_APP_SCHEMA_VERSION}.`);
  }
  const distribution = input.distribution ?? 'private';
  if (distribution !== 'private' && distribution !== 'public') {
    throw new LinearOAuthError('manifest.distribution must be private or public.');
  }
  const developer = record(input.developer, 'manifest.developer');
  fields(developer, ['name'], 'manifest.developer');
  const oauth = record(input.oauth, 'manifest.oauth');
  fields(oauth, ['client_name', 'client_uri', 'redirect_uris', 'grant_types'], 'manifest.oauth');
  const name = text(oauth.client_name, 'manifest.oauth.client_name', 2, 80);
  if (/linear|https?:/i.test(name)) {
    throw new LinearOAuthError('manifest.oauth.client_name must not contain Linear or URL text.');
  }
  const grants = oauth.grant_types ?? ['authorization_code'];
  if (!Array.isArray(grants) || grants.length === 0 ||
      grants.some((grant) => grant !== 'authorization_code' && grant !== 'client_credentials') ||
      !grants.includes('authorization_code') || new Set(grants).size !== grants.length) {
    throw new LinearOAuthError('manifest.oauth.grant_types must contain unique supported grants including authorization_code.');
  }
  const redirectUris = oauth.redirect_uris === undefined ? [] : strings(oauth.redirect_uris, 'manifest.oauth.redirect_uris');
  if (redirectUris.length > 32) throw new LinearOAuthError('manifest.oauth.redirect_uris is limited to 32 entries.');
  const manifest: LinearAppManifest = {
    $schema: LINEAR_APP_SCHEMA,
    schemaVersion: LINEAR_APP_SCHEMA_VERSION,
    distribution,
    developer: { name: text(developer.name, 'manifest.developer.name', 2, 80) },
    oauth: {
      client_name: name,
      ...(oauth.client_uri !== undefined ? { client_uri: webUrl(oauth.client_uri, 'manifest.oauth.client_uri') } : {}),
      redirect_uris: redirectUris.map((uri, index) =>
        distribution === 'public'
          ? webUrl(uri, `manifest.oauth.redirect_uris[${index}]`)
          : httpUrl(uri, `manifest.oauth.redirect_uris[${index}]`),
      ),
      grant_types: grants as Array<'authorization_code' | 'client_credentials'>,
    },
  };
  if (distribution === 'public' && !manifest.oauth.client_uri) {
    throw new LinearOAuthError('A public application requires manifest.oauth.client_uri.');
  }
  if (input.display !== undefined) {
    const display = record(input.display, 'manifest.display');
    fields(display, ['iconUrl'], 'manifest.display');
    manifest.display = {
      ...(display.iconUrl !== undefined ? { iconUrl: webUrl(display.iconUrl, 'manifest.display.iconUrl') } : {}),
    };
  }
  if (input.webhook !== undefined) {
    const webhook = record(input.webhook, 'manifest.webhook');
    fields(webhook, ['url', 'enabled', 'resourceTypes'], 'manifest.webhook');
    if (webhook.enabled !== undefined && typeof webhook.enabled !== 'boolean') {
      throw new LinearOAuthError('manifest.webhook.enabled must be a boolean.');
    }
    const resources = strings(webhook.resourceTypes, 'manifest.webhook.resourceTypes');
    if (resources.length > 23 || resources.some((resource) => resource !== 'AgentSessionEvent' && !LINEAR_RESOURCE_TYPES.has(resource))) {
      throw new LinearOAuthError('manifest.webhook.resourceTypes contains an unsupported event type.');
    }
    const url = httpUrl(webhook.url, 'manifest.webhook.url');
    if (!url.startsWith('https://') || url.length > 1000) {
      throw new LinearOAuthError('manifest.webhook.url must be an HTTPS URL of at most 1000 characters.');
    }
    manifest.webhook = { url, enabled: webhook.enabled ?? true, resourceTypes: resources };
  }
  return manifest;
}

export interface LinearAppManifestInput {
  name: string;
  developer: string;
  developerUrl: string;
  redirectUri: string;
  schemaVersion?: string;
  distribution?: 'private' | 'public';
  webhookUrl?: string;
}

export function createLinearAppManifest(input: LinearAppManifestInput): LinearAppManifest {
  return validateLinearAppManifest({
    $schema: LINEAR_APP_SCHEMA,
    schemaVersion: input.schemaVersion ?? LINEAR_APP_SCHEMA_VERSION,
    distribution: input.distribution ?? 'private',
    developer: { name: input.developer },
    oauth: {
      client_name: input.name,
      client_uri: webUrl(input.developerUrl, 'clientUri'),
      redirect_uris: [input.redirectUri],
      grant_types: ['authorization_code'],
    },
    ...(input.webhookUrl ? { webhook: { enabled: true, url: input.webhookUrl, resourceTypes: ['AgentSessionEvent'] } } : {}),
  });
}

/** Linear expects the minified manifest JSON, not a base64-encoded manifest. */
export function linearAppCreationUrl(manifest: LinearAppManifest): string {
  const checked = validateLinearAppManifest(manifest);
  return `${LINEAR_APP_CREATE_URL}?manifest=${encodeURIComponent(JSON.stringify(checked))}`;
}

export function parseLinearAppScopes(input?: string | readonly string[]): string[] {
  const raw = input === undefined
    ? [...LINEAR_APP_SCOPES]
    : typeof input === 'string' ? input.split(/[\s,]+/) : [...input];
  const scopes = strings(raw.filter((scope) => scope.length > 0), 'scopes');
  for (const scope of scopes) {
    if (!LINEAR_MANIFEST_SCOPES.has(scope)) {
      throw new LinearOAuthError(`Unsupported OAuth scope '${scope}'.`);
    }
  }
  return scopes;
}

function validVerifier(value: unknown): string {
  const verifier = value;
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
    throw new LinearOAuthError('codeVerifier is not a valid RFC 7636 PKCE verifier.');
  }
  return verifier;
}

export interface CreateLinearAppAuthorizationOptions {
  clientId: string;
  redirectUri: string;
  scopes?: string | readonly string[];
  state?: string;
  codeVerifier?: string;
  /** Entropy injection for deterministic offline tests, never a fixture default. */
  randomBytes?: (size: number) => Uint8Array;
}

export function createLinearAppAuthorization(
  options: CreateLinearAppAuthorizationOptions,
): LinearAppAuthorization {
  const entropy = options.randomBytes ?? randomBytes;
  const state = options.state ?? Buffer.from(entropy(32)).toString('base64url');
  text(state, 'state', 16, 512);
  const codeVerifier = options.codeVerifier ?? Buffer.from(entropy(32)).toString('base64url');
  validVerifier(codeVerifier);
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const scopes = parseLinearAppScopes(options.scopes);
  const redirectUri = httpUrl(options.redirectUri, 'redirectUri');
  const query = new URLSearchParams({
    client_id: text(options.clientId, 'clientId'),
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(','),
    state,
    actor: 'app',
    prompt: 'consent',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return {
    authorizationUrl: `${LINEAR_OAUTH_AUTHORIZE_URL}?${query.toString()}`,
    clientId: options.clientId,
    redirectUri,
    scopes,
    state,
    codeVerifier: validVerifier(codeVerifier),
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

export function parseLinearAppOAuthTransaction(value: unknown): LinearAppOAuthTransaction {
  const input = record(value, 'OAuth transaction');
  return {
    clientId: text(input.clientId, 'transaction.clientId'),
    redirectUri: httpUrl(input.redirectUri, 'transaction.redirectUri'),
    scopes: parseLinearAppScopes(strings(input.scopes, 'transaction.scopes')),
    state: text(input.state, 'transaction.state', 16, 512),
    codeVerifier: validVerifier(input.codeVerifier),
  };
}

function sameSecret(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Validate a redirect against the exact transaction, before reading its code. */
export function parseLinearOAuthCallback(
  callbackUrl: string,
  transaction: Pick<LinearAppOAuthTransaction, 'state' | 'redirectUri'>,
): { code: string; state: string } {
  let callback: URL;
  try {
    callback = new URL(callbackUrl);
  } catch {
    throw new LinearOAuthError('The Linear callback must be an absolute URL.');
  }
  const expected = new URL(httpUrl(transaction.redirectUri, 'transaction.redirectUri'));
  if (callback.origin !== expected.origin || callback.pathname !== expected.pathname || callback.hash) {
    throw new LinearOAuthError('The Linear callback does not match the registered redirect URI.');
  }
  const error = callback.searchParams.get('error');
  if (error) {
    const description = callback.searchParams.get('error_description');
    throw new LinearOAuthError(`Linear authorization failed: ${error}${description ? ` (${description})` : ''}.`);
  }
  const codes = callback.searchParams.getAll('code');
  const states = callback.searchParams.getAll('state');
  if (codes.length !== 1 || !codes[0] || states.length !== 1 || !states[0]) {
    throw new LinearOAuthError('The Linear callback must contain exactly one non-empty code and state.');
  }
  if (!sameSecret(states[0], transaction.state)) {
    throw new LinearOAuthError('Linear OAuth state mismatch; refusing the authorization code.');
  }
  return { code: codes[0], state: states[0] };
}

export interface ExchangeLinearAppOptions {
  transaction: LinearAppOAuthTransaction;
  callbackUrl: string;
  clientSecret?: string;
  fetchImpl?: typeof fetch;
  tokenEndpoint?: string;
  now?: () => Date;
}

function errorDescription(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const body = value as Record<string, unknown>;
  return [body.error, body.error_description]
    .filter((entry): entry is string => typeof entry === 'string')
    .join(': ')
    .slice(0, 500);
}

/** Exchange an app-actor authorization code. State is always checked locally first. */
export async function exchangeLinearAppAuthorization(
  options: ExchangeLinearAppOptions,
): Promise<LinearAppToken> {
  const transaction = parseLinearAppOAuthTransaction(options.transaction);
  const { code } = parseLinearOAuthCallback(options.callbackUrl, transaction);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new LinearOAuthError('A fetch implementation is required.');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: transaction.clientId,
    redirect_uri: transaction.redirectUri,
    code,
    code_verifier: transaction.codeVerifier,
    actor: 'app',
  });
  if (options.clientSecret) body.set('client_secret', options.clientSecret);

  let response: Response;
  try {
    response = await fetchImpl(options.tokenEndpoint ?? LINEAR_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new LinearOAuthError(`Linear token exchange failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const raw = await response.text();
  let result: unknown;
  try {
    result = JSON.parse(raw);
  } catch {
    throw new LinearOAuthError(`Linear token endpoint returned non-JSON (HTTP ${response.status}).`, response.status);
  }
  if (!response.ok) {
    throw new LinearOAuthError(
      `Linear token exchange rejected (HTTP ${response.status})${errorDescription(result) ? `: ${errorDescription(result)}` : '.'}`,
      response.status,
    );
  }
  const token = record(result, 'Linear token response');
  const accessToken = text(token.access_token, 'token access_token');
  if (typeof token.token_type !== 'string' || token.token_type.toLowerCase() !== 'bearer') {
    throw new LinearOAuthError('Linear token response did not return a Bearer token.');
  }
  if (token.actor !== undefined && token.actor !== 'app') {
    throw new LinearOAuthError('Linear token response was not issued for actor=app.');
  }
  let scopes: string[] = transaction.scopes;
  if (token.scope !== undefined) {
    if (typeof token.scope !== 'string') {
      throw new LinearOAuthError('Linear token response contains an invalid scope.');
    }
    scopes = parseLinearAppScopes(token.scope);
    if (scopes.some((scope) => !transaction.scopes.includes(scope))) {
      throw new LinearOAuthError('Linear token response granted an unrequested scope.');
    }
  }
  const now = (options.now ?? (() => new Date()))();
  if (Number.isNaN(now.getTime())) throw new LinearOAuthError('Invalid local clock while receiving an OAuth token.');
  let expiresAt: string | undefined;
  if (token.expires_in !== undefined) {
    if (typeof token.expires_in !== 'number' || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
      throw new LinearOAuthError('Linear token response contains an invalid expires_in.');
    }
    expiresAt = new Date(now.getTime() + token.expires_in * 1000).toISOString();
  }
  return {
    accessToken,
    tokenType: 'Bearer',
    scope: scopes.join(','),
    actor: 'app',
    obtainedAt: now.toISOString(),
    ...(expiresAt ? { expiresAt } : {}),
    ...(token.refresh_token !== undefined ? { refreshToken: text(token.refresh_token, 'token refresh_token') } : {}),
  };
}

interface StoredLinearToken {
  access_token: string;
  token_type: 'Bearer';
  scope: string;
  actor: 'app';
  obtained_at: string;
  expires_at?: string;
  refresh_token?: string;
}

export async function saveLinearAppOAuthTransaction(path: string, transaction: LinearAppOAuthTransaction): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writePrivateFile(path, `${JSON.stringify(parseLinearAppOAuthTransaction(transaction), null, 2)}\n`);
}

export async function readLinearAppOAuthTransaction(path: string): Promise<LinearAppOAuthTransaction> {
  if (process.platform !== 'win32' && (await stat(path)).mode & 0o077) {
    throw new LinearOAuthError(`Linear OAuth transaction file ${path} must not be accessible by group or other users.`);
  }
  let input: unknown;
  try {
    input = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    // Node's SyntaxError can quote input; do not expose the code verifier.
    throw new LinearOAuthError(`Cannot read Linear OAuth transaction file ${path}. Start a new flow and use its exact state file.`, undefined, { cause: error });
  }
  return parseLinearAppOAuthTransaction(input);
}

export async function saveLinearAppToken(path: string, token: LinearAppToken): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const stored: StoredLinearToken = {
    access_token: token.accessToken,
    token_type: 'Bearer',
    scope: token.scope,
    actor: token.actor,
    obtained_at: token.obtainedAt,
    ...(token.expiresAt ? { expires_at: token.expiresAt } : {}),
    ...(token.refreshToken ? { refresh_token: token.refreshToken } : {}),
  };
  await writePrivateFile(path, `${JSON.stringify(stored, null, 2)}\n`);
}

export async function readLinearAppAccessToken(path: string, now = new Date()): Promise<string> {
  let input: unknown;
  try {
    input = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    // Never pass malformed credential-file text through a JSON parse error.
    throw new LinearOAuthError(`Cannot read Linear OAuth token file ${path}. Request a new app token; no credentials were loaded.`, undefined, { cause: error });
  }
  if (process.platform !== 'win32' && (await stat(path)).mode & 0o077) {
    throw new LinearOAuthError(`Linear OAuth token file ${path} must not be accessible by group or other users.`);
  }
  const stored = record(input, 'Linear token file');
  if (stored.actor !== 'app' || stored.token_type !== 'Bearer') {
    throw new LinearOAuthError('Linear OAuth token file must contain an actor=app Bearer token.');
  }
  const accessToken = text(stored.access_token, 'token file access_token');
  if (stored.expires_at !== undefined) {
    const expiresAt = new Date(text(stored.expires_at, 'token file expires_at'));
    if (Number.isNaN(expiresAt.getTime())) throw new LinearOAuthError('Linear OAuth token file has an invalid expires_at.');
    if (expiresAt.getTime() <= now.getTime()) {
      throw new LinearOAuthError('The Linear OAuth access token has expired. Start a new authorization flow.');
    }
  }
  return accessToken;
}
