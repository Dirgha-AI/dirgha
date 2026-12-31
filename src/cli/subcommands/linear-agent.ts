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
 *   dirgha linear-agent session create (--issue <id> | --comment <id>)
 *                                      [--apply] [--json]
 *
 * `serve` verifies `Linear-Signature` (hex HMAC-SHA256 of the raw body) and
 * the 60-second timestamp window, answers 200 immediately, then emits
 * Agent Activity (`thought`, `response` or `error`) and sets the session's
 * `externalUrls` when the handler returns a pull request URL. `--dry-run`
 * records activities locally instead of calling Linear. `verify` checks a
 * captured webhook payload offline. `auth` prints the `actor=app` authorize
 * URL, scopes, state and app manifest without network access, or exchanges an
 * authorization code with `--code` and prints redacted token metadata.
 * `session create` prints the `agentSessionCreateOnIssue` or
 * `agentSessionCreateOnComment` mutation and variables (dry-run), and calls
 * Linear only with `--apply`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { stdout, stderr } from "node:process";
import { promisify } from "node:util";
import type { Subcommand, SubcommandCtx } from "./index.js";
import { parseFlags } from "../flags.js";
import {
  LINEAR_OAUTH_DEFAULT_MANIFEST_NAME,
  buildLinearAgentSessionCreate,
  buildLinearAgentActivityCreate,
  LINEAR_AGENT_ACTIVITY_CREATE_MUTATION,
  type LinearActivityContent,
  type LinearActivitySignal,
  type LinearActivitySignalMetadata,
  buildLinearAppManifest,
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
  type LinearAgentSessionContext,
  type LinearAgentSessionEvent,
  type LinearAgentSessionOutcome,
} from "../../integrations/linear-agent.js";

const execFileAsync = promisify(execFile);

const HELP = `Usage: dirgha linear-agent <serve|verify|auth|session|activity> [options]

Linear Agent platform integration. Verifies Linear-Signature (HMAC-SHA256 of
the raw body) and the 60-second timestamp window, emits Agent Activity,
attaches pull request URLs to the session, builds the OAuth actor=app
authorize URL and app manifest, and creates agent sessions proactively.

Commands:
  serve                    Start the webhook receiver.
  verify                   Verify a captured webhook payload offline.
  auth                     Print the OAuth authorize URL, scopes, state and app
                           manifest (dry-run), or exchange --code for tokens.
  session create           Print the agent-session mutation and variables
                           (dry-run), or call Linear with --apply.
  activity <id>            Print an activity mutation (dry-run), or publish
                           Agent API output with --apply.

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

Options for session create:
  --issue <id>             Create an agent session on this Linear issue.
  --comment <id>           Create an agent session on this Linear comment.
  --apply                  Call Linear; without it, print the mutation and variables.
  --json                   Machine-readable output.

Options for activity:
  <session id>             UUID of an unarchived session owned by this OAuth agent.
  --content <json>         Complete content object, or use --type with the fields below.
  --type <type>            thought, response, error, elicitation or action.
  --body <markdown>        Required body for thought, response, error or elicitation.
  --action <name>          Required action name for an action activity.
  --parameter <text>       Required action parameter (string, can be empty).
  --result <markdown>      Optional action result.
  --activity-id <uuid>     Optional client-generated activity id; default Linear-generated.
  --ephemeral              Hide a thought/action after the next activity.
  --signal <signal>        continue (response only) or auth/select (elicitation only).
  --signal-metadata <json> Required JSON object for auth/select.
  --contextual-metadata <json>  Optional user-provided context JSON object.
  --apply                  Publish; without it, print the mutation and input without network.
  --json                   Machine-readable output.
  User prompt activities and the stop signal are reserved for Linear's input path.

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
  "LINEAR_ACCESS_TOKEN",
  "LINEAR_API_KEY",
  "DIRGHA_LINEAR_API_KEY",
  "DIRGHA_LINEAR_ACCESS_TOKEN",
  "LINEAR_WEBHOOK_SECRET",
  "LINEAR_CLIENT_SECRET",
];

function flagString(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`--${name} requires a value.`);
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
      DIRGHA_LINEAR_ISSUE_ID: context.issue?.id ?? "",
      DIRGHA_LINEAR_ISSUE_IDENTIFIER: context.issue?.identifier ?? "",
      DIRGHA_LINEAR_ISSUE_TITLE: context.issue?.title ?? "",
      DIRGHA_LINEAR_PROMPT: context.prompt,
    };
    const { stdout: out } = await execFileAsync("/bin/sh", ["-c", command], {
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

function createDryRunClient(
  log: (event: Record<string, unknown>, line: string) => void,
): LinearAgentClient {
  return {
    async createActivity({ agentSessionId, content }) {
      log(
        {
          event: "activity",
          dry_run: true,
          session_id: agentSessionId,
          content,
        },
        `[dry-run] activity ${content.type} on ${agentSessionId}: ${content.type === "action" ? content.action : content.body}`,
      );
      return { activityId: "dry-run-activity" };
    },
    async updateSession({ agentSessionId, externalUrls }) {
      log(
        {
          event: "session_update",
          dry_run: true,
          session_id: agentSessionId,
          external_urls: externalUrls,
        },
        `[dry-run] externalUrls on ${agentSessionId}: ${externalUrls.map((entry) => `${entry.label}=${entry.url}`).join(", ")}`,
      );
    },
    async createSessionOnIssue(issueId) {
      log(
        {
          event: "session_create",
          dry_run: true,
          operation: "agentSessionCreateOnIssue",
          issue_id: issueId,
        },
        `[dry-run] agentSessionCreateOnIssue on issue ${issueId}`,
      );
      return { sessionId: `dry-run-issue-${issueId}` };
    },
    async createSessionOnComment(commentId) {
      log(
        {
          event: "session_create",
          dry_run: true,
          operation: "agentSessionCreateOnComment",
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
      context.prompt.length > 200
        ? `${context.prompt.slice(0, 200)}…`
        : context.prompt;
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
}

export function createLinearAgentSubcommand(
  deps: LinearAgentCliDeps = {},
): Subcommand {
  const env = deps.env ?? process.env;

  function readSecret(flags: Record<string, string | boolean>): string {
    const secretEnv =
      typeof flags["secret-env"] === "string"
        ? flags["secret-env"]
        : "LINEAR_WEBHOOK_SECRET";
    const secret = env[secretEnv];
    if (!secret)
      throw new Error(`Missing webhook signing secret: set ${secretEnv}.`);
    return secret;
  }

  async function runServe(
    flags: Record<string, string | boolean>,
  ): Promise<number> {
    const secret = readSecret(flags);
    const portRaw = typeof flags.port === "string" ? flags.port : "8787";
    const port = Number(portRaw);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error("--port must be an integer between 0 and 65535.");
    }
    const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
    const dryRun = flags["dry-run"] === true;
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
          "Missing Linear credentials: set LINEAR_ACCESS_TOKEN or LINEAR_API_KEY, or pass --dry-run.",
        );
      }
      client = createLinearAgentClient({
        ...(env.LINEAR_ACCESS_TOKEN
          ? { accessToken: env.LINEAR_ACCESS_TOKEN }
          : {}),
        ...(env.LINEAR_API_KEY ? { apiKey: env.LINEAR_API_KEY } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
    }

    const onSession =
      typeof flags.command === "string" && flags.command.length > 0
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
            event: "session_result",
            session_id: result.sessionId,
            action: result.action,
            handled: result.handled,
            activities: result.activities,
            external_urls: result.externalUrls,
            ...(result.error ? { error: result.error } : {}),
          },
          `[session ${result.sessionId}] ${result.action}: ${result.handled ? "handled" : "ignored"} (${result.activities} activities${result.error ? `, error: ${result.error}` : ""})`,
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
      {
        event: "listening",
        host: address.host,
        port: address.port,
        dry_run: dryRun,
      },
      `Listening on http://${address.host}:${address.port}${dryRun ? " (dry run)" : ""}`,
    );
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    await server.close();
    return 0;
  }

  async function runVerify(
    flags: Record<string, string | boolean>,
  ): Promise<number> {
    const bodyPath = typeof flags.body === "string" ? flags.body : "";
    const signature =
      typeof flags.signature === "string" ? flags.signature : "";
    if (!bodyPath)
      throw new Error("linear-agent verify requires --body <file>.");
    if (!signature)
      throw new Error("linear-agent verify requires --signature <hex>.");
    const secret = readSecret(flags);
    const raw = await readFile(bodyPath);
    const json = flags.json === true;
    const fail = (error: string, detail: string): number => {
      if (json) stdout.write(`${JSON.stringify({ valid: false, error })}\n`);
      else stdout.write(`Invalid Linear webhook: ${detail}\n`);
      return 1;
    };
    if (!verifyLinearSignature(raw, signature, secret)) {
      return fail("invalid_signature", "signature does not match the raw body");
    }
    let event: LinearAgentSessionEvent;
    try {
      event = JSON.parse(raw.toString("utf8")) as LinearAgentSessionEvent;
    } catch {
      return fail("invalid_json", "payload is not valid JSON");
    }
    const now = typeof flags.now === "string" ? Number(flags.now) : Date.now();
    if (typeof flags.now === "string" && !Number.isFinite(now)) {
      throw new Error("--now must be a millisecond timestamp.");
    }
    const timestampMs =
      typeof flags.timestamp === "string"
        ? Number(flags.timestamp)
        : event.webhookTimestamp;
    if (!verifyLinearTimestamp(timestampMs, now)) {
      return fail(
        "stale_timestamp",
        "timestamp is missing or outside the 60-second window",
      );
    }
    const handled =
      event.type === "AgentSessionEvent" &&
      (event.action === "created" || event.action === "prompted");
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
        `Valid Linear webhook: type=${summary.type ?? "unknown"} action=${summary.action ?? "none"} session=${summary.session_id ?? "none"} issue=${summary.issue_identifier ?? "none"}\n`,
      );
    }
    return 0;
  }

  async function runAuth(
    flags: Record<string, string | boolean>,
  ): Promise<number> {
    const json = flags.json === true;
    const clientId = (
      flagString(flags, "client-id") ??
      env.LINEAR_CLIENT_ID ??
      ""
    ).trim();
    if (!clientId) {
      throw new Error(
        "linear-agent auth requires --client-id <id> (or LINEAR_CLIENT_ID).",
      );
    }
    const redirectUri = (
      flagString(flags, "redirect-uri") ??
      env.LINEAR_REDIRECT_URI ??
      "http://127.0.0.1:8787/callback"
    ).trim();
    const scopesFlag = flagString(flags, "scopes");
    const scopes =
      scopesFlag === undefined
        ? undefined
        : scopesFlag
            .split(",")
            .map((scope) => scope.trim())
            .filter((scope) => scope.length > 0);

    const code = flagString(flags, "code");
    const expectedState = flagString(flags, "expected-state");
    if (code === undefined && expectedState !== undefined) {
      throw new Error("--expected-state requires --code.");
    }
    if (code !== undefined) {
      if (expectedState !== undefined) {
        const providedState = flagString(flags, "state");
        if (!verifyLinearOAuthState(expectedState, providedState)) {
          throw new Error(
            "OAuth state mismatch: --state does not match --expected-state.",
          );
        }
      }
      const secretEnv = (
        flagString(flags, "client-secret-env") ?? "LINEAR_CLIENT_SECRET"
      ).trim();
      if (!secretEnv)
        throw new Error("--client-secret-env requires a variable name.");
      if (
        !secretEnv.startsWith("LINEAR_") &&
        !secretEnv.startsWith("DIRGHA_LINEAR_")
      ) {
        throw new Error(
          "--client-secret-env must name an environment variable starting with LINEAR_ or DIRGHA_LINEAR_.",
        );
      }
      const clientSecret = env[secretEnv];
      if (!clientSecret)
        throw new Error(`Missing Linear client secret: set ${secretEnv}.`);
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
        access_token: "<redacted>",
        ...(token.refreshToken !== undefined
          ? { refresh_token: "<redacted>" }
          : {}),
      };
      if (json) {
        stdout.write(`${JSON.stringify(result)}\n`);
      } else {
        stdout.write("OAuth token exchanged.\n");
        stdout.write(`token_type: ${result.token_type}\n`);
        stdout.write(`expires_in: ${result.expires_in ?? "unknown"}\n`);
        stdout.write(`scope: ${result.scope}\n`);
        stdout.write("access_token: <redacted>\n");
        if (token.refreshToken !== undefined)
          stdout.write("refresh_token: <redacted>\n");
      }
      return 0;
    }

    const state = flagString(flags, "state") ?? createLinearOAuthState();
    const name =
      flagString(flags, "name") ?? LINEAR_OAUTH_DEFAULT_MANIFEST_NAME;
    const description = flagString(flags, "description");
    const authorizeUrl = buildLinearAuthorizeUrl({
      clientId,
      redirectUri,
      scopes,
      state,
      actor: "app",
    });
    const manifest = buildLinearAppManifest({
      name,
      ...(description !== undefined ? { description } : {}),
      redirectUris: [redirectUri],
      scopes,
    });
    const result = {
      dry_run: true,
      actor: "app",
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
      stdout.write(`Scopes: ${manifest.scopes.join(", ")}\n`);
      stdout.write(`State: ${state}\n`);
      stdout.write(`App manifest:\n${JSON.stringify(manifest, null, 2)}\n`);
    }
    return 0;
  }

  async function runSession(
    flags: Record<string, string | boolean>,
    positionals: string[],
  ): Promise<number> {
    if (positionals[0] !== "create") {
      throw new Error(
        "Unknown linear-agent session command. Use 'dirgha linear-agent session create (--issue <id> | --comment <id>) [--apply] [--json]'.",
      );
    }
    const issueId = flagString(flags, "issue");
    const commentId = flagString(flags, "comment");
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
        "Missing Linear credentials: set LINEAR_ACCESS_TOKEN or LINEAR_API_KEY, or omit --apply for a dry run.",
      );
    }
    const client = createLinearAgentClient({
      ...(env.LINEAR_ACCESS_TOKEN
        ? { accessToken: env.LINEAR_ACCESS_TOKEN }
        : {}),
      ...(env.LINEAR_API_KEY ? { apiKey: env.LINEAR_API_KEY } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
    const created =
      request.operation === "agentSessionCreateOnIssue"
        ? await client.createSessionOnIssue(request.variables.input.issueId)
        : await client.createSessionOnComment(
            request.variables.input.commentId,
          );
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
      stdout.write(
        `Created Linear agent session ${created.sessionId} (${request.operation}).\n`,
      );
    }
    return 0;
  }

  function readActivityJson(
    flags: Record<string, string | boolean>,
    name: string,
  ): unknown {
    const raw = flagString(flags, name);
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new Error(`--${name} must be valid JSON.`);
    }
  }

  async function runActivity(
    flags: Record<string, string | boolean>,
    positionals: string[],
    unknownFlags: string[],
  ): Promise<number> {
    if (unknownFlags.length > 0) {
      throw new Error(
        `Unknown linear-agent activity flag: --${unknownFlags[0]}.`,
      );
    }
    if (positionals.length !== 1 || !positionals[0]) {
      throw new Error(
        "linear-agent activity requires exactly one non-empty session id.",
      );
    }
    const rawContent = readActivityJson(flags, "content");
    if (
      rawContent !== undefined &&
      ["type", "body", "action", "parameter", "result"].some(
        (name) => flags[name] !== undefined,
      )
    ) {
      throw new Error(
        "--content cannot be combined with --type, --body, --action, --parameter or --result.",
      );
    }
    let content: unknown = rawContent;
    if (content === undefined) {
      const type = flagString(flags, "type");
      if (!type)
        throw new Error(
          "linear-agent activity requires --content <json> or --type <type>.",
        );
      content =
        type === "action"
          ? {
              type,
              ...(flags.action !== undefined
                ? { action: flagString(flags, "action") }
                : {}),
              ...(flags.parameter !== undefined
                ? { parameter: flagString(flags, "parameter") }
                : {}),
              ...(flags.result !== undefined
                ? { result: flagString(flags, "result") }
                : {}),
            }
          : {
              type,
              ...(flags.body !== undefined
                ? { body: flagString(flags, "body") }
                : {}),
              ...Object.fromEntries(
                ["action", "parameter", "result"]
                  .filter((name) => flags[name] !== undefined)
                  .map((name) => [name, flagString(flags, name)]),
              ),
            };
    }
    const signal = flagString(flags, "signal");
    if (flags.ephemeral !== undefined && typeof flags.ephemeral !== "boolean") {
      throw new Error(
        "--ephemeral is a switch; do not give it a string value.",
      );
    }
    const activityInput: Parameters<
      LinearAgentClient["createActivity"]
    >[0] = {
      agentSessionId: positionals[0],
      content: content as LinearActivityContent,
      ...(flags["activity-id"] !== undefined
        ? { activityId: flagString(flags, "activity-id") }
        : {}),
      ...(flags.ephemeral === true ? { ephemeral: true } : {}),
      ...(signal !== undefined
        ? { signal: signal as LinearActivitySignal }
        : {}),
      ...(flags["signal-metadata"] !== undefined
        ? {
            signalMetadata: readActivityJson(
              flags,
              "signal-metadata",
            ) as LinearActivitySignalMetadata,
          }
        : {}),
      ...(flags["contextual-metadata"] !== undefined
        ? {
            contextualMetadata: readActivityJson(
              flags,
              "contextual-metadata",
            ) as Record<string, unknown>,
          }
        : {}),
    };
    const variables = {
      input: buildLinearAgentActivityCreate(activityInput),
    };
    const json = flags.json === true;
    const apply = flags.apply === true || flags.apply === "true";
    const dryRun =
      flags["dry-run"] === true || flags["dry-run"] === "true";
    if (apply && dryRun) {
      throw new Error("--apply cannot be combined with --dry-run.");
    }
    if (!apply) {
      const result = {
        dry_run: true,
        operation: "agentActivityCreate",
        mutation: LINEAR_AGENT_ACTIVITY_CREATE_MUTATION,
        variables,
      };
      if (json) stdout.write(`${JSON.stringify(result)}\n`);
      else {
        stdout.write("[dry-run] agentActivityCreate\n");
        stdout.write(`variables: ${JSON.stringify(variables)}\n`);
        stdout.write(`mutation: ${LINEAR_AGENT_ACTIVITY_CREATE_MUTATION}\n`);
      }
      return 0;
    }
    if (!env.LINEAR_ACCESS_TOKEN && !env.LINEAR_API_KEY) {
      throw new Error(
        "Missing Linear credentials: set LINEAR_ACCESS_TOKEN or LINEAR_API_KEY, or omit --apply for a dry run.",
      );
    }
    const client = createLinearAgentClient({
      ...(env.LINEAR_ACCESS_TOKEN
        ? { accessToken: env.LINEAR_ACCESS_TOKEN }
        : {}),
      ...(env.LINEAR_API_KEY ? { apiKey: env.LINEAR_API_KEY } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });
    const created = await client.createActivity(activityInput);
    const result = {
      dry_run: false,
      applied: true,
      operation: "agentActivityCreate",
      activity_id: created.activityId,
      session_id: positionals[0],
      variables,
    };
    if (json) stdout.write(`${JSON.stringify(result)}\n`);
    else
      stdout.write(
        `Created Linear agent activity ${created.activityId} on ${positionals[0]}.\n`,
      );
    return 0;
  }

  return {
    name: "linear-agent",
    description:
      "Linear Agent platform receiver, OAuth (actor=app) and proactive session creation",
    async run(argv: string[], _ctx: SubcommandCtx): Promise<number> {
      const { flags, positionals, unknownFlags } = parseFlags(argv);
      if (flags.help === true || flags.h === true || positionals.length === 0) {
        stdout.write(HELP);
        return positionals.length === 0 &&
          flags.help !== true &&
          flags.h !== true
          ? 1
          : 0;
      }
      const sub = positionals[0];
      try {
        if (sub === "serve") return await runServe(flags);
        if (sub === "verify") return await runVerify(flags);
        if (sub === "auth") return await runAuth(flags);
        if (sub === "session")
          return await runSession(flags, positionals.slice(1));
        if (sub === "activity")
          return await runActivity(flags, positionals.slice(1), unknownFlags);
        stderr.write(
          `Unknown linear-agent command '${sub}'. Run 'dirgha linear-agent --help'.\n`,
        );
        return 1;
      } catch (error) {
        stderr.write(
          `${error instanceof Error ? error.message : String(error)}\n`,
        );
        return 1;
      }
    },
  };
}

export const linearAgentSubcommand: Subcommand = createLinearAgentSubcommand();
