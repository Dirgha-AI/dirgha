/**
 * `dirgha linear-agent` — Linear Agent platform webhook receiver, OAuth
 * (actor=app) helper and proactive agent-session creation.
 *
 * Subcommands:
 *   dirgha linear-agent serve --port <n> [--host 127.0.0.1]
 *                             [--secret-env LINEAR_WEBHOOK_SECRET]
 *                             [--command <shell command>] [--dry-run] [--json]
 *   dirgha linear-agent verify --body <payload.json> --signature <hex>
 *                              [--secret-env LINEAR_WEBHOOK_SECRET]
 *                              [--timestamp <ms>] [--now <ms>] [--json]
 *   dirgha linear-agent auth [--client-id <id>] [--redirect-uri <url>]
 *                            [--scopes a,b] [--state <s>]
 *                            [--client-secret-env LINEAR_CLIENT_SECRET]
 *                            [--code <code>] [--expected-state <s>]
 *                            [--name <name>] [--description <text>] [--json]
 *   dirgha linear-agent activity --session <id> --type <type>
 *                                [--signal auth|select] [--apply]
 *   dirgha linear-agent session create (--issue <id> | --comment <id>)
 *                                      [--apply] [--json]
 *
 * `serve` verifies `Linear-Signature` (hex HMAC-SHA256 of the raw body) and
 * the 60-second timestamp window, answers 200 immediately, then emits
 * Agent Activity (`thought`, `response` or `error`) and sets the session's
 * `externalUrls` when the handler returns one or more pull request URLs. `--dry-run`
 * records activities locally instead of calling Linear. `verify` checks a
 * captured webhook payload offline. `auth` prints the `actor=app` authorize
 * URL, scopes, state and app manifest without network access, or exchanges an
 * authorization code with `--code` and prints redacted token metadata.
 * `activity` previews documented activity content and auth/select signals;
 * `--apply` sends that activity. `session create` prints the `agentSessionCreateOnIssue` or
 * `agentSessionCreateOnComment` mutation and variables (dry-run), and calls
 * Linear only with `--apply`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { stdout, stderr } from 'node:process';
import type { Subcommand, SubcommandCtx } from './index.js';
import { parseFlags } from '../flags.js';
import {
  LINEAR_OAUTH_DEFAULT_MANIFEST_NAME,
  buildLinearAgentSessionCreate,
  buildLinearAppManifest,
  buildLinearSignal,
  withLinearActivitySignal,
  buildLinearAuthorizeUrl,
  createLinearAgentClient,
  createLinearAgentServer,
  createLinearOAuthState,
  exchangeLinearCode,
  verifyLinearOAuthState,
  verifyLinearSignature,
  verifyLinearTimestamp,
  type HandleAgentSessionEventResult,
  type LinearAgentClient,
  type LinearActivityContent,
  type LinearActivityCreateInput,
  type LinearAgentSessionContext,
  type LinearAgentSessionEvent,
  type LinearAgentSessionOutcome,
} from '../../integrations/linear-agent.js';

const LINEAR_OUTPUT_MAX_BYTES = 1024 * 1024;
const HELP = `Usage: dirgha linear-agent <serve|verify|auth|activity|session> [options]

Linear Agent platform integration. Verifies Linear-Signature (HMAC-SHA256 of
the raw body) and the 60-second timestamp window, emits Agent Activity,
attaches pull request URLs to the session, builds the OAuth actor=app
authorize URL and app manifest, and creates agent sessions proactively.

Commands:
  serve                    Start the webhook receiver.
  verify                   Verify a captured webhook payload offline.
  auth                     Print the OAuth authorize URL, scopes, state and app
                           manifest (dry-run), or exchange --code for tokens.
  activity                 Preview auth/select activity (dry-run), apply to send.
  session create           Print the agent-session mutation and variables
                           (dry-run), or call Linear with --apply.

Options for serve:
  --port <n>               Port to listen on (default 8787; 0 picks a free port).
  --host <addr>            Bind address (default 127.0.0.1).
  --secret-env <name>      Env var holding the signing secret (default LINEAR_WEBHOOK_SECRET).
  --command <cmd>          Shell command run per session; receives
                           DIRGHA_LINEAR_SESSION_ID, DIRGHA_LINEAR_ACTION,
                           DIRGHA_LINEAR_ISSUE_ID, DIRGHA_LINEAR_ISSUE_IDENTIFIER,
                           DIRGHA_LINEAR_ISSUE_TITLE and DIRGHA_LINEAR_PROMPT.
                           Its stdout becomes the response activity; GitHub
                           pull request URLs in stdout are attached to the session.
                           Linear credentials and the webhook secret are removed
                           from the child environment.
  --dry-run                Record activities locally instead of calling Linear.
  --json                   Machine-readable output (JSON lines).

Options for verify:
  --body <file>            Raw webhook payload file (required).
  --signature <hex>        Linear-Signature header value (required).
  --secret-env <name>      Env var holding the signing secret (default LINEAR_WEBHOOK_SECRET).
  --timestamp <ms>         Override the payload timestamp (default webhookTimestamp).
  --now <ms>               Current time for the freshness check (default Date.now()).
  --json                   Machine-readable output.

Options for auth:
  --client-id <id>         OAuth application client id (or LINEAR_CLIENT_ID).
  --redirect-uri <url>     OAuth callback URL (default http://127.0.0.1:8787/callback).
  --scopes <a,b>           Comma-separated scopes (default read,write,app:assignable,app:mentionable).
  --state <s>              OAuth state value (default: random URL-safe state).
  --client-secret-env <n>  Env var holding the OAuth client secret (default LINEAR_CLIENT_SECRET;
                           must start with LINEAR_ or DIRGHA_LINEAR_).
  --code <code>            Authorization code to exchange for tokens.
  --expected-state <s>     Saved OAuth state to verify against --state before exchanging --code.
  --name <name>            Application name for the manifest (default "Dirgha Agent").
  --description <text>     Application description for the manifest.
  --json                   Machine-readable output. Tokens are always redacted.

Options for activity:
  --session <id>           Agent session receiving the activity.
  --type <type>            thought, response, elicitation, action or error.
  --message <text>         Response/thought/elicitation body, or error message.
  --signal <auth|select>   Agent signal to emit; stop is received, not emitted.
  --url <url>              HTTP(S) authorization URL for --signal auth.
  --options <a,b>          Comma-separated values for --signal select.
  --action <name>          Action name for --type action.
  --parameter <text>       Action parameter (required with --action).
  --result <text>          Action result (optional with --action).
  --apply                  Call Linear; without it, print the dry-run JSON payload.
  --json                   Machine-readable output (activity is always JSON).

Options for session create:
  --issue <id>             Create an agent session on this Linear issue.
  --comment <id>           Create an agent session on this Linear comment.
  --apply                  Call Linear; without it, print the mutation and variables.
  --json                   Machine-readable output.

Environment:
  LINEAR_WEBHOOK_SECRET    Signing secret (or the variable named by --secret-env).
  LINEAR_ACCESS_TOKEN      Linear OAuth access token for an agent application.
  LINEAR_API_KEY           Linear API key (alternative to the access token).
  LINEAR_CLIENT_ID         OAuth application client id when --client-id is omitted.
  LINEAR_CLIENT_SECRET     OAuth client secret (or the variable named by --client-secret-env).
  LINEAR_REDIRECT_URI      OAuth callback URL when --redirect-uri is omitted.

Exit codes: 0 ok, 1 error or invalid webhook.
`;

const SECRET_ENV_KEYS = [
  'LINEAR_ACCESS_TOKEN',
  'LINEAR_API_KEY',
  'DIRGHA_LINEAR_API_KEY',
  'DIRGHA_LINEAR_ACCESS_TOKEN',
  'LINEAR_WEBHOOK_SECRET',
  'LINEAR_CLIENT_SECRET',
];

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`--${name} requires a value.`);
  return value;
}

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
    if (context.signal?.aborted) throw new Error('Linear session stopped by the user.');
    const { stdout: out } = await new Promise<{ stdout: string }>((resolve, reject) => {
      const child = spawn('/bin/sh', ['-c', command], {
        cwd: context.cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: 'pipe',
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let timedOut = false;
      let outputExceeded = false;
      let forceKillTimer: NodeJS.Timeout | undefined;
      const signalCommand = (signal: NodeJS.Signals) => {
        if (process.platform !== 'win32' && child.pid !== undefined) {
          try {
            // A dead shell can leave descendants in the process group.
            process.kill(-child.pid, signal);
            return;
          } catch {
            // The shell may have changed process group; still signal it directly.
          }
        }
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill(signal);
          } catch {
            // The child exited between the status check and this signal.
          }
        }
      };
      const kill = () => {
        signalCommand('SIGTERM');
        // A command may ignore SIGTERM. Grace cannot hold the agent session forever.
        forceKillTimer ??= setTimeout(() => {
          forceKillTimer = undefined;
          signalCommand('SIGKILL');
        }, 2_000);
        forceKillTimer.unref();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      const abort = () => kill();
      const cleanup = () => {
        clearTimeout(timer);
        // A descendant with redirected stdio may still be alive after the
        // shell closes. Deliberately leave the unref'd forced-kill timer armed.
        context.signal?.removeEventListener('abort', abort);
      };
      const append = (target: 'stdout' | 'stderr', chunk: Buffer) => {
        const current = target === 'stdout' ? stdoutBytes : stderrBytes;
        const remaining = LINEAR_OUTPUT_MAX_BYTES - current;
        const kept = chunk.subarray(0, Math.max(0, remaining));
        // Copy the retained slice instead of pinning a potentially huge chunk.
        if (kept.length > 0) {
          (target === 'stdout' ? stdoutChunks : stderrChunks).push(Buffer.from(kept));
        }
        if (target === 'stdout') stdoutBytes += kept.length;
        else stderrBytes += kept.length;
        if (chunk.length > remaining) {
          outputExceeded = true;
          kill();
        }
      };
      child.stdout.on('data', (chunk: Buffer) => append('stdout', chunk));
      child.stderr.on('data', (chunk: Buffer) => append('stderr', chunk));
      child.once('error', (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      });
      child.once('close', (code, signal) => {
        if (settled) return;
        settled = true;
        cleanup();
        const stdout = Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8');
        const stderr = Buffer.concat(stderrChunks, stderrBytes).toString('utf8');
        if (outputExceeded) {
          reject(new Error('Linear shell output exceeded the 1 MiB limit.'));
        } else if (timedOut)
          reject(new Error(`Linear shell command timed out after ${timeoutMs}ms.`));
        else if (context.signal?.aborted) reject(new Error('Linear session stopped by the user.'));
        else if (code !== 0) {
          const detail = stderr.trim();
          reject(
            new Error(
              `Linear shell command failed (${signal ?? code}).${detail ? ` ${detail}` : ''}`,
            ),
          );
        } else resolve({ stdout });
      });
      if (context.signal?.aborted) abort();
      else context.signal?.addEventListener('abort', abort, { once: true });
    });
    const text = String(out).trim();
    const prMatches =
      text.match(/https:\/\/github\.com(?!@|\/\/)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+(?![A-Za-z0-9_%-]|\.[A-Za-z0-9])/g) ?? [];
    const prUrls = [...new Set(prMatches)].map((url) => ({ label: 'Pull request', url }));
    const label = context.issue?.identifier ?? context.sessionId;
    return {
      summary: text || `Dirgha finished ${label}.`,
      ...(prUrls[0] ? { prUrl: prUrls[0].url } : {}),
      ...(prUrls.length > 0 ? { externalUrls: prUrls } : {}),
    };
  };
}

function createDryRunClient(
  log: (event: Record<string, unknown>, line: string) => void,
): LinearAgentClient {
  return {
    async createActivity({ agentSessionId, content }) {
      log(
        { event: 'activity', dry_run: true, session_id: agentSessionId, content },
        `[dry-run] activity ${content.type} on ${agentSessionId}: ${content.body ?? content.action ?? ''}`,
      );
    },
    async updateSession({ agentSessionId, externalUrls }) {
      log(
        {
          event: 'session_update',
          dry_run: true,
          session_id: agentSessionId,
          external_urls: externalUrls,
        },
        `[dry-run] externalUrls on ${agentSessionId}: ${externalUrls.map((entry) => `${entry.label}=${entry.url}`).join(', ')}`,
      );
    },
    async createSessionOnIssue(issueId) {
      log(
        {
          event: 'session_create',
          dry_run: true,
          operation: 'agentSessionCreateOnIssue',
          issue_id: issueId,
        },
        `[dry-run] agentSessionCreateOnIssue on issue ${issueId}`,
      );
      return { sessionId: `dry-run-issue-${issueId}` };
    },
    async createSessionOnComment(commentId) {
      log(
        {
          event: 'session_create',
          dry_run: true,
          operation: 'agentSessionCreateOnComment',
          comment_id: commentId,
        },
        `[dry-run] agentSessionCreateOnComment on comment ${commentId}`,
      );
      return { sessionId: `dry-run-comment-${commentId}` };
    },
  };
}

function createEchoSessionHandler(): (
  context: LinearAgentSessionContext,
) => LinearAgentSessionOutcome {
  return (context) => {
    const label = context.issue?.identifier ?? context.sessionId;
    const excerpt =
      context.prompt.length > 200 ? `${context.prompt.slice(0, 200)}…` : context.prompt;
    return {
      summary: excerpt
        ? `Dirgha received the ${context.action} event for ${label}: ${excerpt}`
        : `Dirgha received the ${context.action} event for ${label}.`,
    };
  };
}

export function buildLinearAgentActivity(input: {
  agentSessionId: string;
  type: LinearActivityContent['type'];
  body?: string;
  action?: string;
  parameter?: string;
  result?: string;
  signal?: Parameters<typeof buildLinearSignal>[0];
}): LinearActivityCreateInput {
  const agentSessionId = input.agentSessionId.trim();
  if (!agentSessionId) throw new Error('A non-empty agentSessionId is required.');
  const allowed = ['thought', 'response', 'error', 'action', 'elicitation'];
  if (!allowed.includes(input.type))
    throw new Error(`Unknown activity type ${String(input.type)}.`);
  const body = input.body?.trim();
  const action = input.action?.trim();
  const parameter = input.parameter?.trim();
  const result = input.result?.trim();
  if (input.type === 'action') {
    if (input.body !== undefined) {
      throw new Error('Action activities use --action, --parameter and --result, not --message.');
    }
    if (!action || !parameter) {
      throw new Error('Action activities require --action and --parameter; --result is optional.');
    }
    if (input.signal) throw new Error('Auth and select signals require an elicitation activity.');
    return {
      agentSessionId,
      content: { type: 'action', action, parameter, ...(result ? { result } : {}) },
    };
  }
  if (input.action !== undefined || input.parameter !== undefined || input.result !== undefined) {
    throw new Error('The --action, --parameter and --result fields require --type action.');
  }
  if (!body) throw new Error(`${input.type} activities require a non-empty activity body.`);
  const signaled = input.signal
    ? withLinearActivitySignal({ type: input.type, body }, buildLinearSignal(input.signal))
    : undefined;
  if (signaled?.signal === 'auth') {
    return {
      agentSessionId,
      content: signaled.content,
      signal: 'auth',
      signalMetadata: signaled.signalMetadata,
    };
  }
  if (signaled?.signal === 'select') {
    return {
      agentSessionId,
      content: signaled.content,
      signal: 'select',
      signalMetadata: signaled.signalMetadata,
    };
  }
  return { agentSessionId, content: { type: input.type, body } };
}

export interface LinearAgentCliDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export function createLinearAgentSubcommand(deps: LinearAgentCliDeps = {}): Subcommand {
  const env = deps.env ?? process.env;

  function readSecret(flags: Record<string, string | boolean>): string {
    const secretEnv =
      typeof flags['secret-env'] === 'string' ? flags['secret-env'] : 'LINEAR_WEBHOOK_SECRET';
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
    if (dryRun) {
      client = createDryRunClient(log);
    } else {
      if (!env.LINEAR_ACCESS_TOKEN && !env.LINEAR_API_KEY) {
        throw new Error(
          'Missing Linear credentials: set LINEAR_ACCESS_TOKEN or LINEAR_API_KEY, or pass --dry-run.',
        );
      }
      client = createLinearAgentClient({
        ...(env.LINEAR_ACCESS_TOKEN ? { accessToken: env.LINEAR_ACCESS_TOKEN } : {}),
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
            stopped: result.stopped === true,
            external_urls: result.externalUrls,
            ...(result.error ? { error: result.error } : {}),
          },
          `[session ${result.sessionId}] ${result.action}: ${result.handled ? 'handled' : 'ignored'} (${result.activities} activities${result.error ? `, error: ${result.error}` : ''})`,
        );
      },
      onError: (error: unknown) => {
        stderr.write(
          `linear-agent error: ${error instanceof Error ? error.message : String(error)}\n`,
        );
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
      event.type === 'AgentSessionEvent' &&
      (event.action === 'created' || event.action === 'prompted');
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

  async function runAuth(flags: Record<string, string | boolean>): Promise<number> {
    const json = flags.json === true;
    const clientId = (flagString(flags, 'client-id') ?? env.LINEAR_CLIENT_ID ?? '').trim();
    if (!clientId) {
      throw new Error('linear-agent auth requires --client-id <id> (or LINEAR_CLIENT_ID).');
    }
    const redirectUri = (
      flagString(flags, 'redirect-uri') ??
      env.LINEAR_REDIRECT_URI ??
      'http://127.0.0.1:8787/callback'
    ).trim();
    const scopesFlag = flagString(flags, 'scopes');
    const scopes =
      scopesFlag === undefined
        ? undefined
        : scopesFlag
            .split(',')
            .map((scope) => scope.trim())
            .filter((scope) => scope.length > 0);

    const code = flagString(flags, 'code');
    const expectedState = flagString(flags, 'expected-state');
    if (code === undefined && expectedState !== undefined) {
      throw new Error('--expected-state requires --code.');
    }
    if (code !== undefined) {
      if (expectedState !== undefined) {
        const providedState = flagString(flags, 'state');
        if (!verifyLinearOAuthState(expectedState, providedState)) {
          throw new Error('OAuth state mismatch: --state does not match --expected-state.');
        }
      }
      const secretEnv = (flagString(flags, 'client-secret-env') ?? 'LINEAR_CLIENT_SECRET').trim();
      if (!secretEnv) throw new Error('--client-secret-env requires a variable name.');
      if (!secretEnv.startsWith('LINEAR_') && !secretEnv.startsWith('DIRGHA_LINEAR_')) {
        throw new Error(
          '--client-secret-env must name an environment variable starting with LINEAR_ or DIRGHA_LINEAR_.',
        );
      }
      const clientSecret = env[secretEnv];
      if (!clientSecret) throw new Error(`Missing Linear client secret: set ${secretEnv}.`);
      const token = await exchangeLinearCode({
        code,
        clientId,
        clientSecret,
        redirectUri,
        ...(deps.fetchImpl ? { fetch: deps.fetchImpl } : {}),
      });
      const result = {
        dry_run: false,
        token_type: token.tokenType,
        expires_in: token.expiresIn ?? null,
        scope: token.scope,
        access_token: '<redacted>',
        ...(token.refreshToken !== undefined ? { refresh_token: '<redacted>' } : {}),
      };
      if (json) {
        stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        stdout.write('OAuth token exchanged.\n');
        stdout.write(`token_type: ${result.token_type}\n`);
        stdout.write(`expires_in: ${result.expires_in ?? 'unknown'}\n`);
        stdout.write(`scope: ${result.scope}\n`);
        stdout.write('access_token: <redacted>\n');
        if (token.refreshToken !== undefined) stdout.write('refresh_token: <redacted>\n');
      }
      return 0;
    }

    const state = flagString(flags, 'state') ?? createLinearOAuthState();
    const name = flagString(flags, 'name') ?? LINEAR_OAUTH_DEFAULT_MANIFEST_NAME;
    const description = flagString(flags, 'description');
    const authorizeUrl = buildLinearAuthorizeUrl({
      clientId,
      redirectUri,
      scopes,
      state,
      actor: 'app',
    });
    const manifest = buildLinearAppManifest({
      name,
      ...(description !== undefined ? { description } : {}),
      redirectUris: [redirectUri],
      scopes,
    });
    const result = {
      dry_run: true,
      actor: 'app',
      client_id: clientId,
      redirect_uri: redirectUri,
      scopes: manifest.scopes,
      state,
      authorize_url: authorizeUrl,
      manifest,
    };
    if (json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      stdout.write(`Authorize URL: ${authorizeUrl}\n`);
      stdout.write(`Scopes: ${manifest.scopes.join(', ')}\n`);
      stdout.write(`State: ${state}\n`);
      stdout.write(`App manifest:\n${JSON.stringify(manifest, null, 2)}\n`);
    }
    return 0;
  }

  async function runActivity(flags: Record<string, string | boolean>): Promise<number> {
    const signalFlag = flagString(flags, 'signal');
    const options = flagString(flags, 'options');
    let signal: Parameters<typeof buildLinearSignal>[0] | undefined;
    if (signalFlag === 'auth') signal = { signal: 'auth', url: flagString(flags, 'url') ?? '' };
    if (signalFlag === 'select') signal = { signal: 'select', options: (options ?? '').split(',') };
    if (signalFlag !== undefined && !signal) {
      throw new Error(
        '--signal supports auth/select. Use a plain --type response to acknowledge a stop.',
      );
    }
    if (signalFlag !== 'auth' && flagString(flags, 'url') !== undefined) {
      throw new Error('--url requires --signal auth.');
    }
    if (signalFlag !== 'select' && options !== undefined) {
      throw new Error('--options requires --signal select.');
    }
    const request = buildLinearAgentActivity({
      agentSessionId: flagString(flags, 'session') ?? '',
      type: flagString(flags, 'type') as Parameters<typeof buildLinearAgentActivity>[0]['type'],
      body: flagString(flags, 'message'),
      action: flagString(flags, 'action'),
      parameter: flagString(flags, 'parameter'),
      result: flagString(flags, 'result'),
      signal,
    });
    const apply = flags.apply === true;
    if (apply && !env.LINEAR_ACCESS_TOKEN && !env.LINEAR_API_KEY) {
      throw new Error('Missing Linear credentials: set LINEAR_ACCESS_TOKEN or LINEAR_API_KEY.');
    }
    if (apply) {
      await createLinearAgentClient({
        ...(env.LINEAR_ACCESS_TOKEN ? { accessToken: env.LINEAR_ACCESS_TOKEN } : {}),
        ...(env.LINEAR_API_KEY ? { apiKey: env.LINEAR_API_KEY } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      }).createActivity(request);
    }
    stdout.write(
      `${JSON.stringify({ dry_run: !apply, operation: 'agentActivityCreate', variables: { input: request }, ...(apply ? { sent: true } : {}) })}\n`,
    );
    return 0;
  }

  async function runSession(
    flags: Record<string, string | boolean>,
    positionals: string[],
  ): Promise<number> {
    if (positionals[0] !== 'create') {
      throw new Error(
        "Unknown linear-agent session command. Use 'dirgha linear-agent session create (--issue <id> | --comment <id>) [--apply] [--json]'.",
      );
    }
    const issueId = flagString(flags, 'issue');
    const commentId = flagString(flags, 'comment');
    const request = buildLinearAgentSessionCreate({
      ...(issueId !== undefined ? { issueId } : {}),
      ...(commentId !== undefined ? { commentId } : {}),
    });
    const json = flags.json === true;
    const apply = flags.apply === true;
    if (!apply) {
      const result = {
        dry_run: true,
        operation: request.operation,
        mutation: request.mutation,
        variables: request.variables,
      };
      if (json) {
        stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        stdout.write(`[dry-run] ${request.operation}\n`);
        stdout.write(`variables: ${JSON.stringify(request.variables)}\n`);
        stdout.write(`mutation: ${request.mutation}\n`);
      }
      return 0;
    }
    if (!env.LINEAR_ACCESS_TOKEN && !env.LINEAR_API_KEY) {
      throw new Error(
        'Missing Linear credentials: set LINEAR_ACCESS_TOKEN or LINEAR_API_KEY, or omit --apply for a dry run.',
      );
    }
    const client = createLinearAgentClient({
      ...(env.LINEAR_ACCESS_TOKEN ? { accessToken: env.LINEAR_ACCESS_TOKEN } : {}),
      ...(env.LINEAR_API_KEY ? { apiKey: env.LINEAR_API_KEY } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
    const created =
      request.operation === 'agentSessionCreateOnIssue'
        ? await client.createSessionOnIssue(request.variables.input.issueId, {
            externalUrls: request.variables.input.externalUrls,
          })
        : await client.createSessionOnComment(request.variables.input.commentId, {
            externalUrls: request.variables.input.externalUrls,
          });
    const result = {
      dry_run: false,
      applied: true,
      operation: request.operation,
      session_id: created.sessionId,
      variables: request.variables,
    };
    if (json) {
      stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      stdout.write(`Created Linear agent session ${created.sessionId} (${request.operation}).\n`);
    }
    return 0;
  }

  return {
    name: 'linear-agent',
    description: 'Linear Agent platform receiver, OAuth (actor=app) and proactive session creation',
    async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
      const { flags, positionals } = parseFlags(argv);
      if (flags.help === true || flags.h === true || positionals.length === 0 || positionals[0] === 'help') {
        stdout.write(HELP);
        return positionals.length === 0 && flags.help !== true && flags.h !== true ? 1 : 0;
      }
      const sub = positionals[0];
      try {
        if (sub === 'serve') return await runServe(flags);
        if (sub === 'verify') return await runVerify(flags);
        if (sub === 'auth') return await runAuth(flags);
        if (sub === 'activity') return await runActivity(flags);
        if (sub === 'session') return await runSession(flags, positionals.slice(1));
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
