/**
 * Explicit two-step Linear app OAuth. PKCE and tokens stay in private files,
 * never in command-line arguments or normal command output.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { stderr, stdout } from 'node:process';
import { parseFlags } from '../flags.js';
import {
  createLinearAppAuthorization,
  createLinearAppManifest,
  exchangeLinearAppAuthorization,
  linearAppCreationUrl,
  readLinearAppOAuthTransaction,
  saveLinearAppOAuthTransaction,
  saveLinearAppToken,
} from '../../integrations/linear-oauth.js';

export interface LinearAgentAuthOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

const START_FLAGS = ['client-id', 'client-uri', 'redirect-uri', 'webhook-url', 'scopes',
  'client-name', 'developer-name', 'state-file', 'distribution', 'schema-version', 'dry-run', 'json'];
const EXCHANGE_FLAGS = ['callback-url', 'client-secret-env', 'state-file', 'token-out', 'json'];

function valueFlag(parsed: ReturnType<typeof parseFlags>, name: string): string | undefined {
  const value = parsed.flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`--${name} requires a value.`);
  return value;
}

function emit(json: boolean, data: unknown, plain: string): void {
  stdout.write(json ? `${JSON.stringify({ ok: true, data })}\n` : `${plain}\n`);
}

/** Run the app-actor flow without registering or installing an app implicitly. */
export async function runLinearAgentAuth(
  argv: string[],
  options: LinearAgentAuthOptions = {},
): Promise<number> {
  const parsed = parseFlags(['auth', ...argv]);
  const action = parsed.positionals[1];
  const json = parsed.flags.json === true;
  if (parsed.unknownFlags.length > 0) {
    throw new Error(`Unknown option(s): ${parsed.unknownFlags.map((flag) => `--${flag}`).join(', ')}`);
  }
  if (parsed.positionals.length !== 2 || !['start', 'exchange'].includes(action)) {
    throw new Error('Usage: dirgha linear-agent auth start|exchange [options].');
  }
  const knownFlags = action === 'start' ? START_FLAGS : EXCHANGE_FLAGS;
  for (const flag of Object.keys(parsed.flags)) {
    if (!knownFlags.includes(flag)) throw new Error(`Unknown option --${flag} for auth ${action}.`);
  }
  const env = options.env ?? process.env;

  if (action === 'start') {
    const clientId = valueFlag(parsed, 'client-id') ?? env.LINEAR_CLIENT_ID;
    const clientUri = valueFlag(parsed, 'client-uri') ?? env.LINEAR_CLIENT_URI;
    const redirectUri = valueFlag(parsed, 'redirect-uri') ?? env.LINEAR_REDIRECT_URI ?? 'http://127.0.0.1:8788/callback';
    if (!clientId || !clientUri) {
      throw new Error('auth start requires --client-id and --client-uri (or LINEAR_CLIENT_ID and LINEAR_CLIENT_URI).');
    }
    const distribution = valueFlag(parsed, 'distribution') ?? 'private';
    if (distribution !== 'private' && distribution !== 'public') {
      throw new Error('--distribution must be private or public.');
    }
    const authorization = createLinearAppAuthorization({
      clientId, redirectUri, scopes: valueFlag(parsed, 'scopes'),
    });
    const manifest = createLinearAppManifest({
      name: valueFlag(parsed, 'client-name') ?? 'Dirgha Agent',
      developer: valueFlag(parsed, 'developer-name') ?? 'Dirgha-AI',
      developerUrl: clientUri,
      redirectUri,
      schemaVersion: valueFlag(parsed, 'schema-version'),
      distribution,
      webhookUrl: valueFlag(parsed, 'webhook-url'),
    });
    const dryRun = parsed.flags['dry-run'] === true;
    const stateFile = valueFlag(parsed, 'state-file')
      ?? join(homedir(), '.dirgha', 'linear', 'oauth-pending.json');
    if (!dryRun) await saveLinearAppOAuthTransaction(stateFile, authorization);
    const data = {
      actor: 'app' as const,
      dryRun,
      registered: false,
      installed: false,
      authorizationUrl: authorization.authorizationUrl,
      scopes: authorization.scopes,
      manifest,
      appCreationUrl: linearAppCreationUrl(manifest),
      ...(dryRun ? {} : { stateFile }),
    };
    emit(json, data, [
      dryRun ? 'DRY RUN — no registration, installation, network call or file write.'
        : 'Authorization transaction saved.',
      `Open to register: ${data.appCreationUrl}`,
      `Open to authorize as the app: ${data.authorizationUrl}`,
      `Scopes: ${data.scopes.join(',')}`,
      ...(dryRun ? [] : [`State file: ${stateFile}`]),
      `Manifest:\n${JSON.stringify(manifest, null, 2)}`,
      ...(dryRun ? [] : ['After authorization, run auth exchange with --callback-url and --token-out.']),
    ].join('\n\n'));
    return 0;
  }

  const stateFile = valueFlag(parsed, 'state-file');
  const callbackUrl = valueFlag(parsed, 'callback-url');
  const tokenOut = valueFlag(parsed, 'token-out');
  if (!stateFile || !callbackUrl || !tokenOut) {
    throw new Error('auth exchange requires --state-file, --callback-url and --token-out.');
  }
  const secretEnv = valueFlag(parsed, 'client-secret-env') ?? 'LINEAR_CLIENT_SECRET';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretEnv)) {
    throw new Error('--client-secret-env must be an environment variable name.');
  }
  const transaction = await readLinearAppOAuthTransaction(stateFile);
  const token = await exchangeLinearAppAuthorization({
    transaction, callbackUrl, clientSecret: env[secretEnv], fetchImpl: options.fetchImpl,
  });
  await saveLinearAppToken(tokenOut, token);
  emit(json, {
    actor: token.actor,
    tokenType: token.tokenType,
    scope: token.scope,
    obtainedAt: token.obtainedAt,
    ...(token.expiresAt ? { expiresAt: token.expiresAt } : {}),
    tokenFile: tokenOut,
  }, [
    'Linear app authorization exchanged successfully.',
    `Token saved with private permissions: ${tokenOut}`,
    ...(token.expiresAt ? [`Access token expires: ${token.expiresAt}`] : []),
    `Run: dirgha linear-agent serve --token-file ${tokenOut}`,
  ].join('\n'));
  return 0;
}

/** Top-level Linear CLI handler: errors use its existing JSON/text convention. */
export async function runLinearAgentAuthCommand(
  argv: string[],
  options: LinearAgentAuthOptions = {},
): Promise<number> {
  try {
    return await runLinearAgentAuth(argv, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (argv.includes('--json')) stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    else stderr.write(`${message}\n`);
    return 1;
  }
}
