/**
 * Linear Agent platform integration — webhook verification, Agent Activity
 * client, AgentSessionEvent handler and a small HTTP receiver.
 *
 * Implements the Linear Agent Interaction protocol:
 *   - `Linear-Signature` is the hex HMAC-SHA256 of the raw request body with
 *     the webhook signing secret; `webhookTimestamp` (the signed body field,
 *     UNIX milliseconds) must be within 60 seconds of now.
 *   - `agentActivityCreateId` emits `thought`, `action`, `elicitation`,
 *     `response` and `error` activities on an AgentSession.
 *   - `agentSessionUpdate` sets `externalUrls` (for example the pull request
 *     URL) so Linear can render review artifacts in Workbench.
 *   - `agentSessionCreateOnIssue` and `agentSessionCreateOnComment` create
 *     agent sessions proactively on an issue or a comment.
 *   - Webhook receivers must answer within 5 seconds and emit an activity or
 *     set an external URL within 10 seconds of a `created` event.
 *
 * OAuth 2.0 (`actor=app`), state and app-manifest helpers live in
 * `linear-oauth.ts` and are re-exported from this module.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export * from './linear-oauth.js';

export const LINEAR_GRAPHQL_ENDPOINT = 'https://api.linear.app/graphql';
export const LINEAR_WEBHOOK_TOLERANCE_MS = 60_000;
export const LINEAR_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

export type LinearActivityType = 'thought' | 'action' | 'elicitation' | 'response' | 'error';

/** Agent-owned output. Linear owns prompt activities and the stop signal. */
export type LinearActivityContent =
  | { type: Exclude<LinearActivityType, 'action'>; body: string }
  | { type: 'action'; action: string; parameter: string; result?: string };

export interface LinearActivityCreateInput {
  agentSessionId: string;
  content: LinearActivityContent;
  /** Optional caller-owned UUID v4, used by Linear to deduplicate retries. */
  activityId?: string;
  /** Linear permits transient thought and action activities only. */
  ephemeral?: boolean;
}

export interface LinearCreatedAgentActivity {
  activityId: string;
}

const LINEAR_ACTIVITY_ID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LINEAR_ACTIVITY_CONTENT_FIELDS = new Set(['type', 'body', 'action', 'parameter', 'result']);
const LINEAR_ACTIVITY_BODY_TYPES = new Set(['thought', 'elicitation', 'response', 'error']);
export const LINEAR_ACTIVITY_BODY_MAX_CHARACTERS = 250_000;

export interface LinearActivityMutationInput {
  agentSessionId: string;
  content: LinearActivityContent;
  id?: string;
  ephemeral?: boolean;
}

export function buildLinearAgentActivityCreate(input: LinearActivityCreateInput): LinearActivityMutationInput {
  if (!input || typeof input !== 'object') throw new Error('Linear activity input must be a JSON object.');
  if (typeof input.agentSessionId !== 'string' || input.agentSessionId.trim().length === 0) {
    throw new Error('A non-empty agentSessionId is required.');
  }
  const content = input.content as unknown;
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new Error('Linear activity content must be a JSON object.');
  }
  const raw = content as Record<string, unknown>;
  for (const field of Object.keys(raw)) {
    if (!LINEAR_ACTIVITY_CONTENT_FIELDS.has(field)) {
      throw new Error(`Linear activity content has unknown field: ${field}.`);
    }
  }

  let normalized: LinearActivityContent;
  if (raw.type === 'action') {
    if (raw.body !== undefined || typeof raw.action !== 'string' || raw.action.length === 0 ||
        typeof raw.parameter !== 'string') {
      throw new Error('Linear action content requires non-empty action and a parameter string, with no body.');
    }
    if (raw.result !== undefined && typeof raw.result !== 'string') {
      throw new Error('Linear action result must be a string.');
    }
    normalized = {
      type: 'action',
      action: raw.action,
      parameter: raw.parameter,
      ...(raw.result === undefined ? {} : { result: raw.result }),
    };
  } else if (typeof raw.type === 'string' && LINEAR_ACTIVITY_BODY_TYPES.has(raw.type)) {
    if (typeof raw.body !== 'string' || raw.body.length === 0 ||
        raw.action !== undefined || raw.parameter !== undefined || raw.result !== undefined) {
      throw new Error(`Linear ${raw.type} content requires a non-empty body and no action fields.`);
    }
    normalized = { type: raw.type as Exclude<LinearActivityType, 'action'>, body: raw.body };
  } else {
    throw new Error('Linear activity type must be thought, action, elicitation, response or error; prompt is server-owned.');
  }
  for (const value of [normalized.type === 'action' ? normalized.result : normalized.body]) {
    if (value !== undefined && value.length > LINEAR_ACTIVITY_BODY_MAX_CHARACTERS) {
      throw new Error(`Linear activity body or result must contain at most ${LINEAR_ACTIVITY_BODY_MAX_CHARACTERS} characters.`);
    }
  }
  if (input.activityId !== undefined &&
      (typeof input.activityId !== 'string' || !LINEAR_ACTIVITY_ID_V4.test(input.activityId))) {
    throw new Error('Linear activityId must be a UUID v4.');
  }
  if (input.ephemeral !== undefined && typeof input.ephemeral !== 'boolean') {
    throw new Error('Linear activity ephemeral must be a boolean.');
  }
  if (input.ephemeral === true && normalized.type !== 'thought' && normalized.type !== 'action') {
    throw new Error('Only thought and action activities can be ephemeral.');
  }
  return {
    agentSessionId: input.agentSessionId.trim(),
    content: normalized,
    ...(input.activityId === undefined ? {} : { id: input.activityId }),
    ...(input.ephemeral === undefined ? {} : { ephemeral: input.ephemeral }),
  };
}

export interface LinearExternalUrl {
  label: string;
  url: string;
}

export interface LinearCreatedAgentSession {
  sessionId: string;
}

export type LinearSessionCreateRequest =
  | {
      operation: 'agentSessionCreateOnIssue';
      mutation: string;
      variables: { input: { issueId: string; externalUrls?: LinearExternalUrl[] } };
    }
  | {
      operation: 'agentSessionCreateOnComment';
      mutation: string;
      variables: { input: { commentId: string; externalUrls?: LinearExternalUrl[] } };
    };

export interface LinearAgentClient {
  createActivity(input: LinearActivityCreateInput): Promise<LinearCreatedAgentActivity>;
  updateSession(input: { agentSessionId: string; externalUrls: LinearExternalUrl[] }): Promise<void>;
  createSessionOnIssue(
    issueId: string,
    options?: { externalUrls?: LinearExternalUrl[] },
  ): Promise<LinearCreatedAgentSession>;
  createSessionOnComment(
    commentId: string,
    options?: { externalUrls?: LinearExternalUrl[] },
  ): Promise<LinearCreatedAgentSession>;
}

export interface LinearAgentClientOptions {
  apiKey?: string;
  accessToken?: string;
  endpoint?: string;
  fetchImpl?: typeof fetch;
}

export const LINEAR_AGENT_ACTIVITY_CREATE_MUTATION = `mutation AgentActivityCreateId($input: AgentActivityCreateInput!) {
  agentActivityCreateId(input: $input) {
    success
    agentActivity { id }
  }
}`;

const AGENT_SESSION_UPDATE = `mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
  agentSessionUpdate(id: $id, input: $input) {
    success
  }
}`;

export const LINEAR_AGENT_SESSION_CREATE_ON_ISSUE_MUTATION = `mutation AgentSessionCreateOnIssue($input: AgentSessionCreateOnIssue!) {
  agentSessionCreateOnIssue(input: $input) {
    success
    agentSession { id }
  }
}`;

export const LINEAR_AGENT_SESSION_CREATE_ON_COMMENT_MUTATION = `mutation AgentSessionCreateOnComment($input: AgentSessionCreateOnComment!) {
  agentSessionCreateOnComment(input: $input) {
    success
    agentSession { id }
  }
}`;

function normalizeSessionExternalUrls(
  externalUrls: LinearExternalUrl[] | undefined,
): LinearExternalUrl[] | undefined {
  if (externalUrls === undefined) return undefined;
  if (!Array.isArray(externalUrls)) {
    throw new Error('externalUrls must be an array.');
  }
  if (externalUrls.length === 0) return undefined;
  return externalUrls.map((entry) => {
    if (!entry || typeof entry.url !== 'string' || entry.url.trim().length === 0) {
      throw new Error('Each externalUrls entry requires a non-empty url.');
    }
    return { label: entry.label || 'Link', url: entry.url };
  });
}

export function buildLinearAgentSessionCreate(input: {
  issueId?: string;
  commentId?: string;
  externalUrls?: LinearExternalUrl[];
}): LinearSessionCreateRequest {
  const issueId = typeof input.issueId === 'string' ? input.issueId.trim() : '';
  const commentId = typeof input.commentId === 'string' ? input.commentId.trim() : '';
  if (issueId.length > 0 && commentId.length > 0) {
    throw new Error('Provide either issueId or commentId, not both.');
  }
  if (issueId.length === 0 && commentId.length === 0) {
    throw new Error('A non-empty issueId or commentId is required.');
  }
  const externalUrls = normalizeSessionExternalUrls(input.externalUrls);
  if (issueId.length > 0) {
    return {
      operation: 'agentSessionCreateOnIssue',
      mutation: LINEAR_AGENT_SESSION_CREATE_ON_ISSUE_MUTATION,
      variables: { input: { issueId, ...(externalUrls ? { externalUrls } : {}) } },
    };
  }
  return {
    operation: 'agentSessionCreateOnComment',
    mutation: LINEAR_AGENT_SESSION_CREATE_ON_COMMENT_MUTATION,
    variables: { input: { commentId, ...(externalUrls ? { externalUrls } : {}) } },
  };
}

export function createLinearAgentClient(options: LinearAgentClientOptions): LinearAgentClient {
  const accessToken = options.accessToken;
  const apiKey = options.apiKey;
  if (!accessToken && !apiKey) throw new Error('Linear agent client requires an API key or OAuth access token.');
  const authorization = accessToken ? `Bearer ${accessToken}` : (apiKey as string);
  const endpoint = options.endpoint ?? LINEAR_GRAPHQL_ENDPOINT;
  const fetchImpl = options.fetchImpl ?? fetch;

  async function graphql<T extends { success?: boolean }>(
    field: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization,
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) {
      throw new Error(`Linear GraphQL request failed with HTTP ${response.status}`);
    }
    const payload = (await response.json()) as {
      data?: Record<string, unknown>;
      errors?: Array<{ message?: string }>;
    };
    if (payload.errors && payload.errors.length > 0) {
      const detail = payload.errors.map((entry) => entry.message ?? 'unknown error').join('; ');
      throw new Error(`Linear GraphQL error: ${detail}`);
    }
    const result = payload.data?.[field] as T | undefined;
    if (!result || result.success !== true) {
      throw new Error(`Linear ${field} did not succeed.`);
    }
    return result;
  }

  async function createSession(request: LinearSessionCreateRequest): Promise<LinearCreatedAgentSession> {
    const result = await graphql<{ success?: boolean; agentSession?: { id?: string } }>(
      request.operation,
      request.mutation,
      request.variables,
    );
    const sessionId = result.agentSession?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error(`Linear ${request.operation} did not return an agent session id.`);
    }
    return { sessionId };
  }

  return {
    async createActivity(input) {
      const result = await graphql<{ success?: boolean; agentActivity?: { id?: string } }>(
        'agentActivityCreateId',
        LINEAR_AGENT_ACTIVITY_CREATE_MUTATION,
        { input: buildLinearAgentActivityCreate(input) },
      );
      const activityId = result.agentActivity?.id;
      if (typeof activityId !== 'string' || activityId.trim().length === 0) {
        throw new Error('Linear agentActivityCreateId did not return an agent activity id.');
      }
      return { activityId: activityId.trim() };
    },
    async updateSession({ agentSessionId, externalUrls }) {
      await graphql<{ success?: boolean }>('agentSessionUpdate', AGENT_SESSION_UPDATE, {
        id: agentSessionId,
        input: { externalUrls },
      });
    },
    async createSessionOnIssue(issueId, sessionOptions) {
      return createSession(
        buildLinearAgentSessionCreate({
          issueId,
          ...(sessionOptions?.externalUrls ? { externalUrls: sessionOptions.externalUrls } : {}),
        }),
      );
    },
    async createSessionOnComment(commentId, sessionOptions) {
      return createSession(
        buildLinearAgentSessionCreate({
          commentId,
          ...(sessionOptions?.externalUrls ? { externalUrls: sessionOptions.externalUrls } : {}),
        }),
      );
    },
  };
}

export function signLinearWebhook(rawBody: string | Buffer, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function verifyLinearSignature(
  rawBody: string | Buffer,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature || !secret) return false;
  const expected = signLinearWebhook(rawBody, secret);
  const provided = signature.trim().toLowerCase();
  if (provided.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}

export function verifyLinearTimestamp(
  timestampMs: number | undefined,
  nowMs: number = Date.now(),
  toleranceMs: number = LINEAR_WEBHOOK_TOLERANCE_MS,
): boolean {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) return false;
  return Math.abs(nowMs - timestampMs) <= toleranceMs;
}

export interface LinearAgentSessionIssue {
  id?: string;
  identifier?: string;
  title?: string;
  description?: string;
  url?: string;
}

export interface LinearAgentSession {
  id: string;
  issue?: LinearAgentSessionIssue;
  comment?: { id?: string; body?: string };
  previousComments?: Array<{ id?: string; body?: string }>;
  guidance?: string;
  promptContext?: string;
}

export interface LinearAgentSessionEvent {
  type?: string;
  action?: string;
  agentSession?: LinearAgentSession;
  agentActivity?: { id?: string; body?: string; type?: string };
  webhookTimestamp?: number;
  createdAt?: string;
  organizationId?: string;
  appUserId?: string;
}

export interface LinearAgentSessionContext {
  sessionId: string;
  action: 'created' | 'prompted';
  issue?: LinearAgentSessionIssue;
  prompt: string;
  promptContext?: string;
  guidance?: string;
}

export interface LinearAgentSessionOutcome {
  summary: string;
  prUrl?: string;
  externalUrls?: LinearExternalUrl[];
}

export interface HandleAgentSessionEventDeps {
  client: LinearAgentClient;
  onSession: (
    context: LinearAgentSessionContext,
  ) => Promise<LinearAgentSessionOutcome> | LinearAgentSessionOutcome;
}

export interface HandleAgentSessionEventResult {
  sessionId: string;
  action: string;
  handled: boolean;
  activities: number;
  externalUrls: LinearExternalUrl[];
  outcome?: LinearAgentSessionOutcome;
  error?: string;
}

function mergeExternalUrls(outcome: LinearAgentSessionOutcome): LinearExternalUrl[] {
  const urls: LinearExternalUrl[] = [];
  const seen = new Set<string>();
  const push = (entry: LinearExternalUrl | undefined) => {
    if (!entry || typeof entry.url !== 'string' || entry.url.length === 0) return;
    if (seen.has(entry.url)) return;
    seen.add(entry.url);
    urls.push({ label: entry.label || 'Link', url: entry.url });
  };
  for (const entry of outcome.externalUrls ?? []) push(entry);
  if (outcome.prUrl) push({ label: 'Pull request', url: outcome.prUrl });
  return urls;
}

export async function handleAgentSessionEvent(
  event: LinearAgentSessionEvent,
  deps: HandleAgentSessionEventDeps,
): Promise<HandleAgentSessionEventResult> {
  const session = event.agentSession;
  if (!session || typeof session.id !== 'string' || session.id.length === 0) {
    throw new Error('AgentSessionEvent is missing agentSession.id.');
  }
  const action = typeof event.action === 'string' ? event.action : '';
  if (action !== 'created' && action !== 'prompted') {
    return { sessionId: session.id, action, handled: false, activities: 0, externalUrls: [] };
  }
  const label = session.issue?.identifier ?? session.id;
  const prompt =
    action === 'prompted'
      ? (event.agentActivity?.body ?? '').trim()
      : (session.promptContext ?? session.issue?.description ?? '').trim();

  let activities = 0;
  await deps.client.createActivity({
    agentSessionId: session.id,
    content: {
      type: 'thought',
      body:
        action === 'created'
          ? `Dirgha picked up ${label}.`
          : `Dirgha received a follow-up on ${label}.`,
    },
  });
  activities += 1;

  let outcome: LinearAgentSessionOutcome;
  try {
    outcome = await deps.onSession({
      sessionId: session.id,
      action,
      issue: session.issue,
      prompt,
      promptContext: session.promptContext,
      guidance: session.guidance,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await deps.client.createActivity({
      agentSessionId: session.id,
      content: { type: 'error', body: `Dirgha could not complete this session: ${message}` },
    });
    activities += 1;
    return { sessionId: session.id, action, handled: true, activities, externalUrls: [], error: message };
  }

  const summary = outcome.summary.trim() || `Dirgha finished ${label}.`;
  await deps.client.createActivity({
    agentSessionId: session.id,
    content: { type: 'response', body: summary },
  });
  activities += 1;

  const externalUrls = mergeExternalUrls(outcome);
  if (externalUrls.length > 0) {
    await deps.client.updateSession({ agentSessionId: session.id, externalUrls });
  }

  return {
    sessionId: session.id,
    action,
    handled: true,
    activities,
    externalUrls,
    outcome,
  };
}

export interface LinearWebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string | Buffer;
}

export interface LinearWebhookResponse {
  status: number;
  body: Record<string, unknown>;
  result?: Promise<HandleAgentSessionEventResult>;
}

export interface LinearAgentWebhookOptions extends HandleAgentSessionEventDeps {
  secret: string;
  now?: () => number;
  toleranceMs?: number;
}

export type LinearAgentWebhookHandler = (request: LinearWebhookRequest) => LinearWebhookResponse;

function headerValue(headers: LinearWebhookRequest['headers'], name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

export function createLinearAgentWebhookHandler(options: LinearAgentWebhookOptions): LinearAgentWebhookHandler {
  return function handleLinearWebhook(request: LinearWebhookRequest): LinearWebhookResponse {
    const signature = headerValue(request.headers, 'linear-signature');
    if (!verifyLinearSignature(request.rawBody, signature, options.secret)) {
      return { status: 401, body: { ok: false, error: 'invalid_signature' } };
    }
    let event: LinearAgentSessionEvent;
    try {
      const text = typeof request.rawBody === 'string' ? request.rawBody : request.rawBody.toString('utf8');
      event = JSON.parse(text) as LinearAgentSessionEvent;
    } catch {
      return { status: 400, body: { ok: false, error: 'invalid_json' } };
    }
    if (!event || typeof event !== 'object') {
      return { status: 400, body: { ok: false, error: 'invalid_payload' } };
    }
    const now = options.now ?? Date.now;
    if (!verifyLinearTimestamp(event.webhookTimestamp, now(), options.toleranceMs)) {
      return { status: 401, body: { ok: false, error: 'stale_timestamp' } };
    }
    if (event.type !== 'AgentSessionEvent') {
      return { status: 200, body: { ok: true, ignored: true, type: event.type ?? null } };
    }
    const result = handleAgentSessionEvent(event, {
      client: options.client,
      onSession: options.onSession,
    }).catch((error: unknown) => ({
      sessionId: event.agentSession?.id ?? '',
      action: event.action ?? '',
      handled: false,
      activities: 0,
      externalUrls: [],
      error: error instanceof Error ? error.message : String(error),
    }));
    return { status: 200, body: { ok: true, accepted: true }, result };
  };
}

export interface LinearAgentServerOptions extends LinearAgentWebhookOptions {
  host?: string;
  port?: number;
  onResult?: (result: HandleAgentSessionEventResult) => void;
  onError?: (error: unknown) => void;
}

export interface LinearAgentServer {
  server: Server;
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

function readRawBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on('data', (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buffer.length;
      if (total > LINEAR_WEBHOOK_MAX_BODY_BYTES) {
        reject(new Error('Request body exceeds the 1 MiB webhook limit.'));
        request.destroy();
        return;
      }
      chunks.push(buffer);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

export function createLinearAgentServer(options: LinearAgentServerOptions): LinearAgentServer {
  const handler = createLinearAgentWebhookHandler(options);
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8787;

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      try {
        const rawBody = await readRawBody(request);
        const outcome = handler({ headers: request.headers, rawBody });
        response.writeHead(outcome.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(outcome.body));
        if (outcome.result) {
          outcome.result
            .then((result) => options.onResult?.(result))
            .catch((error: unknown) => options.onError?.(error));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!response.headersSent) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: message }));
        }
        options.onError?.(error);
      }
    })();
  });

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const address = server.address();
          if (address && typeof address === 'object') {
            resolve({ host: address.address, port: address.port });
          } else {
            resolve({ host, port });
          }
        });
      }),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
