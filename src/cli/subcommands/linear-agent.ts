/**
 * `dirgha linear-agent` — Linear Agent platform webhook receiver.
 *
 * Subcommands:
 *   dirgha linear-agent auth start --client-id <id> --client-uri <url> --redirect-uri <url>
 *   dirgha linear-agent auth exchange --state-file <file> --callback-url <url> --token-out <file>
 *   dirgha linear-agent serve --port <n> [--host 127.0.0.1] [--token-file <file>]
 *                             [--secret-env LINEAR_WEBHOOK_SECRET]
 *                             [--command <shell command>] [--dry-run] [--json]
 *   dirgha linear-agent verify --body <payload.json> --signature <hex>
 *                              [--secret-env LINEAR_WEBHOOK_SECRET]
 *                              [--timestamp <ms>] [--now <ms>] [--json]
 *
 * `serve` verifies `Linear-Signature` (hex HMAC-SHA256 of the raw body) and
 * the 60-second timestamp window, answers 200 immediately, then emits
 * Agent Activity (`thought`, `response` or `error`) and sets the session's
 * `externalUrls` when the handler returns a pull request URL. `--dry-run`
 * records activities locally instead of calling Linear. `verify` checks a
 * captured webhook payload offline.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { stdout, stderr } from 'node:process';
import { promisify } from 'node:util';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import {
  createLinearAgentClient,
  createLinearAgentServer,
  verifyLinearSignature,
  verifyLinearTimestamp,
  type HandleAgentSessionEventResult,
  type LinearAgentClient,
  type LinearAgentSessionContext,
  type LinearAgentSessionEvent,
  type LinearAgentSessionOutcome,
} from '../../integrations/linear-agent.js';
import { readLinearAppAccessToken } from '../../integrations/linear-oauth.js';
import { runLinearAgentAuthCommand } from './linear-agent-auth.js';

const execFileAsync = promisify(execFile);

const HELP = `Usage: dirgha linear-agent <auth|serve|verify> [options]

Linear Agent platform webhook receiver. Verifies Linear-Signature
(HMAC-SHA256 of the raw body) and the 60-second timestamp window, emits
Agent Activity, and attaches pull request URLs to the session.

Commands:
  auth start               Generate app manifest and actor=app OAuth/PKCE parameters.
  auth exchange            Check the callback and save an exchanged app token.
  serve                    Start the webhook receiver.
  verify                   Verify a captured webhook payload offline.

Options for auth start:
  --client-id <id>         Linear application client ID (or LINEAR_CLIENT_ID).
  --client-uri <url>       HTTPS application/developer URL (or LINEAR_CLIENT_URI).
  --redirect-uri <url>     Registered OAuth callback (or LINEAR_REDIRECT_URI).
  --webhook-url <url>      Optional manifest HTTPS webhook endpoint.
  --scopes <list>          Comma/space separated scopes (default app:assignable,app:mentionable).
  --client-name <name>     App name; --developer-name <name> sets its developer.
  --distribution <kind>    private (default; loopback allowed) or public (HTTPS callback).
  --schema-version <v>     Application manifest schema version (only 1.0.0).
  --state-file <path>      Private PKCE file (default ~/.dirgha/linear/oauth-pending.json).
  --dry-run                Print URL, scopes and manifest; no network or file writes.
  --json                   Stable { ok, data } success envelope.

Options for auth exchange:
  --state-file <path>      Private PKCE file created by auth start (required).
  --callback-url <url>     Exact redirect URL returned by Linear (required).
  --token-out <path>       Private, app-actor token output file (required).
  --client-secret-env <v>  Optional secret variable (default LINEAR_CLIENT_SECRET).
  --json                   Token metadata only; the access token is never printed.

Options for serve:
  --port <n>               Port to listen on (default 8787; 0 picks a free port).
  --host <addr>            Bind address (default 127.0.0.1).
  --secret-env <name>      Env var holding the signing secret (default LINEAR_WEBHOOK_SECRET).
  --command <cmd>          Shell command run per session; receives
                           DIRGHA_LINEAR_SESSION_ID, DIRGHA_LINEAR_ACTION,
                           DIRGHA_LINEAR_ISSUE_ID, DIRGHA_LINEAR_ISSUE_IDENTIFIER,
                           DIRGHA_LINEAR_ISSUE_TITLE and DIRGHA_LINEAR_PROMPT.
                           Its stdout becomes the response activity; a GitHub
                           pull request URL in stdout is attached to the session.
                           Linear credentials and the webhook secret are removed
                           from the child environment.
  --token-file <path>      Read actor=app token from auth exchange (0600 file).
  --dry-run                Record activities locally instead of calling Linear.
  --json                   Machine-readable output (JSON lines).

Options for verify:
  --body <file>            Raw webhook payload file (required).
  --signature <hex>        Linear-Signature header value (required).
  --secret-env <name>      Env var holding the signing secret (default LINEAR_WEBHOOK_SECRET).
  --timestamp <ms>         Override the payload timestamp (default webhookTimestamp).
  --now <ms>               Current time for the freshness check (default Date.now()).
  --json                   Machine-readable output.

Environment for serve:
  LINEAR_WEBHOOK_SECRET    Signing secret (or the variable named by --secret-env).
  LINEAR_ACCESS_TOKEN      Linear OAuth access token for an agent application.
  LINEAR_API_KEY           Linear API key (alternative to the access token).
  LINEAR_OAUTH_TOKEN_FILE  App token file; LINEAR_ACCESS_TOKEN takes precedence.
  LINEAR_CLIENT_ID, LINEAR_CLIENT_URI and LINEAR_REDIRECT_URI set auth start defaults.

auth start never registers or installs an application; those actions remain in Linear.

Exit codes: 0 ok, 1 error or invalid webhook.
`;

const SECRET_ENV_KEYS = [
  'LINEAR_ACCESS_TOKEN',
  'LINEAR_API_KEY',
  'DIRGHA_LINEAR_API_KEY',
  'DIRGHA_LINEAR_ACCESS_TOKEN',
  'LINEAR_CLIENT_SECRET',
  'LINEAR_WEBHOOK_SECRET',
];

export function createShellSessionHandler(
  command: string,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): (context: LinearAgentSessionContext) => Promise<LinearAgentSessionOutcome> {
  const timeoutMs = options.timeoutMs ?? 600_000;
  return async (context) => {
    const baseEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
    for (const key of SECRET_ENV_KEYS) delete baseEnv[key];
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      DIRGHA_LINEAR_SESSION_ID: context.sessionId,
      DIRGHA_LINEAR_ACTION: context.action,
      DIRGHA_LINEAR_ISSUE_ID: context.issue?.id ?? '',
      DIRGHA_LINEAR_ISSUE_IDENTIFIER: context.issue?.identifier ?? '',
      DIRGHA_LINEAR_ISSUE_TITLE: context.issue?.title ?? '',
      DIRGHA_LINEAR_PROMPT: context.prompt,
    };
    const { stdout: out } = await execFileAsync('/bin/sh', ['-c', command], {
      env,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    const text = String(out).trim();
    const prMatch = text.match(/https:\/\/github\.com\/[^\s)]+\/pull\/\d+/);
    const label = context.issue?.identifier ?? context.sessionId;
    return {
      summary: text || `Dirgha finished ${label}.`,
      ...(prMatch ? { prUrl: prMatch[0] } : {}),
    };
  };
}

function createDryRunClient(log: (event: Record<string, unknown>, line: string) => void): LinearAgentClient {
  return {
    async createActivity({ agentSessionId, content }) {
      log(
        { event: 'activity', dry_run: true, session_id: agentSessionId, content },
        `[dry-run] activity ${content.type} on ${agentSessionId}: ${content.body ?? content.action ?? ''}`,
      );
    },
    async updateSession({ agentSessionId, externalUrls }) {
      log(
        { event: 'session_update', dry_run: true, session_id: agentSessionId, external_urls: externalUrls },
        `[dry-run] externalUrls on ${agentSessionId}: ${externalUrls.map((entry) => `${entry.label}=${entry.url}`).join(', ')}`,
      );
    },
  };
}

function createEchoSessionHandler(): (context: LinearAgentSessionContext) => LinearAgentSessionOutcome {
  return (context) => {
    const label = context.issue?.identifier ?? context.sessionId;
    const excerpt = context.prompt.length > 200 ? `${context.prompt.slice(0, 200)}…` : context.prompt;
    return {
      summary: excerpt
        ? `Dirgha received the ${context.action} event for ${label}: ${excerpt}`
        : `Dirgha received the ${context.action} event for ${label}.`,
    };
  };
}

export interface LinearAgentCliDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** Production default is createLinearAgentClient; injected in offline CLI tests. */
  createClient?: typeof createLinearAgentClient;
}

export function createLinearAgentSubcommand(deps: LinearAgentCliDeps = {}): Subcommand {
  const env = deps.env ?? process.env;

  function readSecret(flags: Record<string, string | boolean>): string {
    const secretEnv = typeof flags['secret-env'] === 'string' ? flags['secret-env'] : 'LINEAR_WEBHOOK_SECRET';
    const secret = env[secretEnv];
    if (!secret) throw new Error(`Missing webhook signing secret: set ${secretEnv}.`);
    return secret;
  }

  async function runServe(flags: Record<string, string | boolean>): Promise<number> {
    const secret = readSecret(flags);
    const portRaw = typeof flags.port === 'string' ? flags.port : '8787';
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('--port must be an integer between 0 and 65535.');
    }
    const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
    const dryRun = flags['dry-run'] === true;
    const json = flags.json === true;
    const log = (event: Record<string, unknown>, line: string) => {
      if (json) stdout.write(`${JSON.stringify(event)}\n`);
      else stdout.write(`${line}\n`);
    };

    let client: LinearAgentClient;
    let fileAccessToken: string | undefined;
    const tokenFile = flags['oauth-token-file'] ?? flags['token-file'] ?? env.LINEAR_OAUTH_TOKEN_FILE;
    if (!dryRun && !env.LINEAR_ACCESS_TOKEN && typeof tokenFile === 'string') {
      fileAccessToken = await readLinearAppAccessToken(tokenFile);
    }
    if (tokenFile === true) throw new Error('--token-file requires a path.');
    if (dryRun) {
      client = createDryRunClient(log);
    } else {
      const accessToken = env.LINEAR_ACCESS_TOKEN ?? fileAccessToken;
      if (!accessToken && !env.LINEAR_API_KEY) {
        throw new Error('Missing Linear credentials: set LINEAR_ACCESS_TOKEN, LINEAR_API_KEY or --token-file, or pass --dry-run.');
      }
      client = (deps.createClient ?? createLinearAgentClient)({
        ...(accessToken ? { accessToken } : {}),
        ...(env.LINEAR_API_KEY ? { apiKey: env.LINEAR_API_KEY } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
    }

    const onSession =
      typeof flags.command === 'string' && flags.command.length > 0
        ? createShellSessionHandler(flags.command, { env })
        : createEchoSessionHandler();

    const server = createLinearAgentServer({
      secret,
      client,
      onSession,
      host,
      port,
      onResult: (result: HandleAgentSessionEventResult) => {
        log(
          {
            event: 'session_result',
            session_id: result.sessionId,
            action: result.action,
            handled: result.handled,
            activities: result.activities,
            external_urls: result.externalUrls,
            ...(result.error ? { error: result.error } : {}),
          },
          `[session ${result.sessionId}] ${result.action}: ${result.handled ? 'handled' : 'ignored'} (${result.activities} activities${result.error ? `, error: ${result.error}` : ''})`,
        );
      },
      onError: (error: unknown) => {
        stderr.write(`linear-agent error: ${error instanceof Error ? error.message : String(error)}\n`);
      },
    });

    const address = await server.listen();
    log(
      { event: 'listening', host: address.host, port: address.port, dry_run: dryRun },
      `Listening on http://${address.host}:${address.port}${dryRun ? ' (dry run)' : ''}`,
    );
    await new Promise<void>((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
    await server.close();
    return 0;
  }

  async function runVerify(flags: Record<string, string | boolean>): Promise<number> {
    const bodyPath = typeof flags.body === 'string' ? flags.body : '';
    const signature = typeof flags.signature === 'string' ? flags.signature : '';
    if (!bodyPath) throw new Error('linear-agent verify requires --body <file>.');
    if (!signature) throw new Error('linear-agent verify requires --signature <hex>.');
    const secret = readSecret(flags);
    const raw = await readFile(bodyPath);
    const json = flags.json === true;
    const fail = (error: string, detail: string): number => {
      if (json) stdout.write(`${JSON.stringify({ valid: false, error })}\n`);
      else stdout.write(`Invalid Linear webhook: ${detail}\n`);
      return 1;
    };
    if (!verifyLinearSignature(raw, signature, secret)) {
      return fail('invalid_signature', 'signature does not match the raw body');
    }
    let event: LinearAgentSessionEvent;
    try {
      event = JSON.parse(raw.toString('utf8')) as LinearAgentSessionEvent;
    } catch {
      return fail('invalid_json', 'payload is not valid JSON');
    }
    const now = typeof flags.now === 'string' ? Number(flags.now) : Date.now();
    if (typeof flags.now === 'string' && !Number.isFinite(now)) {
      throw new Error('--now must be a millisecond timestamp.');
    }
    const timestampMs =
      typeof flags.timestamp === 'string' ? Number(flags.timestamp) : event.webhookTimestamp;
    if (!verifyLinearTimestamp(timestampMs, now)) {
      return fail('stale_timestamp', 'timestamp is missing or outside the 60-second window');
    }
    const handled =
      event.type === 'AgentSessionEvent' && (event.action === 'created' || event.action === 'prompted');
    const summary = {
      valid: true,
      type: event.type ?? null,
      action: event.action ?? null,
      session_id: event.agentSession?.id ?? null,
      issue_identifier: event.agentSession?.issue?.identifier ?? null,
      handled,
    };
    if (json) stdout.write(`${JSON.stringify(summary)}\n`);
    else {
      stdout.write(
        `Valid Linear webhook: type=${summary.type ?? 'unknown'} action=${summary.action ?? 'none'} session=${summary.session_id ?? 'none'} issue=${summary.issue_identifier ?? 'none'}\n`,
      );
    }
    return 0;
  }

  return {
    name: 'linear-agent',
    description: 'Linear Agent platform webhook receiver (AgentSessionEvent, Agent Activity)',
    async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
      const { flags, positionals } = parseFlags(argv);
      if (flags.help === true || flags.h === true || positionals.length === 0) {
        stdout.write(HELP);
        return positionals.length === 0 && flags.help !== true && flags.h !== true ? 1 : 0;
      }
      const sub = positionals[0];
      try {
        if (sub === 'auth') {
          return await runLinearAgentAuthCommand(argv.slice(1), { env, fetchImpl: deps.fetchImpl });
        }
        if (sub === 'serve') return await runServe(flags);
        if (sub === 'verify') return await runVerify(flags);
        stderr.write(`Unknown linear-agent command '${sub}'. Run 'dirgha linear-agent --help'.\n`);
        return 1;
      } catch (error) {
        stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
      }
    },
  };
}

export const linearAgentSubcommand: Subcommand = createLinearAgentSubcommand();
