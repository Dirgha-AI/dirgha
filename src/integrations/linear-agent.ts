/**
 * Linear Agent platform integration — webhook verification, Agent Activity
 * client, AgentSessionEvent handler and a small HTTP receiver.
 *
 * Implements the Linear Agent Interaction protocol:
 *   - `Linear-Signature` is the hex HMAC-SHA256 of the raw request body with
 *     the webhook signing secret; `webhookTimestamp` (the signed body field,
 *     UNIX milliseconds) must be within 60 seconds of now.
 *   - `agentActivityCreate` emits `thought`, `action`, `elicitation`,
 *     `response` and `error` activities on an AgentSession.
 *   - `agentSession` reads Linear's lifecycle status. `thought`/`action`
 *     project `active`, `elicitation` projects `awaitingInput`, `response`
 *     projects `complete` and `error` projects `error`; `pending` and
 *     `stale` are observed from Linear, never guessed locally.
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

/** Linear's documented AgentSession statuses at the time this contract was written. */
export const LINEAR_AGENT_SESSION_STATUSES = [
  'pending',
  'active',
  'error',
  'awaitingInput',
  'complete',
  'stale',
] as const;

/**
 * Linear owns session status; unknown values are preserved for forward compatibility.
 * Applications project status from activities, never write it with agentSessionUpdate.
 */
export type LinearAgentSessionStatus = (typeof LINEAR_AGENT_SESSION_STATUSES)[number] | (string & {});
export type LinearAgentStatusSource = 'observed' | 'projected' | 'unavailable';

export const LINEAR_AGENT_SESSION_ACTIVITY_STATUS = {
  thought: 'active',
  action: 'active',
  elicitation: 'awaitingInput',
  response: 'complete',
  error: 'error',
} as const satisfies Record<LinearActivityType, LinearAgentSessionStatus>;

export interface LinearActivityContent {
  type: LinearActivityType;
  body?: string;
  action?: string;
  parameter?: string;
  result?: string;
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

export interface LinearAgentSessionLifecycle {
  id: string;
  status: LinearAgentSessionStatus;
  statusSource: 'observed';
}

export interface LinearAgentClient {
  createActivity(input: { agentSessionId: string; content: LinearActivityContent }): Promise<void>;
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

export interface LinearAgentStatusClient extends LinearAgentClient {
  getSessionStatus(sessionId: string): Promise<LinearAgentSessionLifecycle>;
}

export interface LinearAgentClientOptions {
  apiKey?: string;
  accessToken?: string;
  endpoint?: string;
  fetchImpl?: typeof fetch;
}

const AGENT_ACTIVITY_CREATE = `mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
  agentActivityCreate(input: $input) {
    success
    agentActivity { id }
  }
}`;

const AGENT_SESSION_UPDATE = `mutation AgentSessionUpdate($id: String!, $input: AgentSessionUpdateInput!) {
  agentSessionUpdate(id: $id, input: $input) {
    success
  }
}`;

export const LINEAR_AGENT_SESSION_STATUS_QUERY = `query AgentSessionStatus($id: String!) {
  agentSession(id: $id) {
    id
    status
  }
}`;

interface LinearGraphQLResponse<T> {
  data?: T;
  errors?: Array<{ message?: string }>;
}

async function queryLinearGraphQL<T>(
  options: LinearAgentClientOptions,
  query: string,
  variables: Record<string, unknown>,
): Promise<LinearGraphQLResponse<T>> {
  const accessToken = options.accessToken;
  const apiKey = options.apiKey;
  if (!accessToken && !apiKey) {
    throw new Error('Linear agent client requires an API key or OAuth access token.');
  }
  const response = await (options.fetchImpl ?? fetch)(options.endpoint ?? LINEAR_GRAPHQL_ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `${accessToken ? `Bearer ${accessToken}` : apiKey}`,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) {
    throw new Error(`Linear GraphQL request failed with HTTP ${response.status}`);
  }
  const body = (await response.json()) as LinearGraphQLResponse<T>;
  if (body.errors && body.errors.length > 0) {
    const detail = body.errors.map((entry) => entry.message ?? 'unknown error').join('; ');
    throw new Error(`Linear GraphQL error: ${detail}`);
  }
  return body;
}

function validateSessionId(sessionId: string): string {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) throw new Error('A non-empty agent session id is required.');
  return id;
}

function validateSessionStatus(status: unknown): LinearAgentSessionStatus {
  if (typeof status !== 'string' || status.trim().length === 0) {
    throw new Error('Linear agentSession did not return a non-empty status.');
  }
  return status.trim();
}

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

export function createLinearAgentClient(options: LinearAgentClientOptions): LinearAgentStatusClient {
  if (!options.accessToken && !options.apiKey) {
    throw new Error('Linear agent client requires an API key or OAuth access token.');
  }

  async function graphql<T extends { success?: boolean }>(
    field: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    const payload = await queryLinearGraphQL<Record<string, unknown>>(options, query, variables);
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
    async createActivity({ agentSessionId, content }) {
      await graphql<{ success?: boolean }>('agentActivityCreate', AGENT_ACTIVITY_CREATE, {
        input: { agentSessionId, content },
      });
    },
    async updateSession({ agentSessionId, externalUrls }) {
      await graphql<{ success?: boolean }>('agentSessionUpdate', AGENT_SESSION_UPDATE, {
        id: agentSessionId,
        input: { externalUrls },
      });
    },
    async getSessionStatus(sessionId) {
      const payload = await queryLinearGraphQL<{ agentSession?: { id?: string; status?: string } | null }>(
        options,
        LINEAR_AGENT_SESSION_STATUS_QUERY,
        { id: validateSessionId(sessionId) },
      );
      const session = payload.data?.agentSession;
      if (!session || typeof session.id !== 'string' || session.id.length === 0) {
        throw new Error('Linear agentSession did not return an agent session id.');
      }
      return { id: session.id, status: validateSessionStatus(session.status), statusSource: 'observed' };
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
  /** Server state when the webhook was delivered; never infer freshness from timestamps. */
  status?: string | null;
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
  status?: LinearAgentSessionStatus;
  issue?: LinearAgentSessionIssue;
  prompt: string;
  promptContext?: string;
  guidance?: string;
}

export interface LinearAgentSessionOutcome {
  /** A complete response by default; awaitingInput emits an elicitation instead. */
  kind?: 'complete' | 'awaitingInput';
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
  status?: LinearAgentSessionStatus;
  statusSource: LinearAgentStatusSource;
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

function observedSessionStatus(status: string | null | undefined): LinearAgentSessionStatus | undefined {
  if (status === undefined || status === null) return undefined;
  return validateSessionStatus(status);
}

export function isLinearAgentSessionStale(status: string | null | undefined): boolean {
  return observedSessionStatus(status) === 'stale';
}

/** Keep delivery failures tied to the work Linear actually accepted, not the work merely attempted. */
class AgentSessionProcessingFailure extends Error {
  constructor(
    readonly result: HandleAgentSessionEventResult,
    cause: unknown,
  ) {
    super(result.error ?? 'Linear agent session processing failed.', { cause });
    this.name = 'AgentSessionProcessingFailure';
  }
}

function activityError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
  const observedStatus = observedSessionStatus(session.status);
  // Never revive a session that Linear has already marked stale.
  if ((action !== 'created' && action !== 'prompted') || isLinearAgentSessionStale(session.status)) {
    return {
      sessionId: session.id,
      action,
      handled: false,
      statusSource: observedStatus === undefined ? 'unavailable' : 'observed',
      activities: 0,
      externalUrls: [],
      ...(observedStatus !== undefined ? { status: observedStatus } : {}),
    };
  }
  const label = session.issue?.identifier ?? session.id;
  const prompt =
    action === 'prompted'
      ? (event.agentActivity?.body ?? '').trim()
      : (session.promptContext ?? session.issue?.description ?? '').trim();

  let activities = 0;
  let projectedStatus: LinearAgentSessionStatus | undefined;
  const emitActivity = async (content: LinearActivityContent): Promise<void> => {
    await deps.client.createActivity({ agentSessionId: session.id, content });
    activities += 1;
    projectedStatus = LINEAR_AGENT_SESSION_ACTIVITY_STATUS[content.type];
  };

  try {
    await emitActivity({
      type: 'thought',
      body:
        action === 'created'
          ? `Dirgha picked up ${label}.`
          : `Dirgha received a follow-up on ${label}.`,
    });

    let outcome: LinearAgentSessionOutcome;
    try {
      outcome = await deps.onSession({
        sessionId: session.id,
        action,
        ...(observedStatus !== undefined ? { status: observedStatus } : {}),
        issue: session.issue,
        prompt,
        promptContext: session.promptContext,
        guidance: session.guidance,
      });
    } catch (error) {
      const message = activityError(error);
      await emitActivity({ type: 'error', body: `Dirgha could not complete this session: ${message}` });
      return {
        sessionId: session.id,
        action,
        handled: true,
        status: LINEAR_AGENT_SESSION_ACTIVITY_STATUS.error,
        statusSource: 'projected',
        activities,
        externalUrls: [],
        error: message,
      };
    }

    const activityType = outcome.kind === 'awaitingInput' ? 'elicitation' : 'response';
    const fallback =
      outcome.kind === 'awaitingInput' ? `Dirgha needs more information for ${label}.` : `Dirgha finished ${label}.`;
    const summary = outcome.summary.trim() || fallback;
    await emitActivity({ type: activityType, body: summary });

    const externalUrls = mergeExternalUrls(outcome);
    if (externalUrls.length > 0) {
      await deps.client.updateSession({ agentSessionId: session.id, externalUrls });
    }

    return {
      sessionId: session.id,
      action,
      handled: true,
      status: LINEAR_AGENT_SESSION_ACTIVITY_STATUS[activityType],
      statusSource: 'projected',
      activities,
      externalUrls,
      outcome,
    };
  } catch (cause) {
    // A final activity may have succeeded even if its subsequent URL update failed.
    throw new AgentSessionProcessingFailure(
      {
        sessionId: session.id,
        action,
        handled: false,
        statusSource: projectedStatus === undefined ? 'unavailable' : 'projected',
        ...(projectedStatus !== undefined ? { status: projectedStatus } : {}),
        activities,
        externalUrls: [],
        error: activityError(cause),
      },
      cause,
    );
  }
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
    }).catch((error: unknown): HandleAgentSessionEventResult => {
      if (error instanceof AgentSessionProcessingFailure) return error.result;
      return {
        sessionId: event.agentSession?.id ?? '',
        action: event.action ?? '',
        handled: false,
        statusSource: 'unavailable',
        activities: 0,
        externalUrls: [],
        error: activityError(error),
      };
    });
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
