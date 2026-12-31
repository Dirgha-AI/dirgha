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
 *   - `agentSessionUpdate` sets `externalUrls` (for example the pull request
 *     URL) so Linear can render review artifacts in Workbench.
 *   - `agentSessionCreateOnIssue` and `agentSessionCreateOnComment` create
 *     agent sessions proactively on an issue or a comment.
 *   - Webhook receivers must answer within 5 seconds and emit an activity or
 *     set an external URL within 10 seconds of a `created` event. The HTTP
 *     server therefore bounds request receipt to 4.5 seconds and the initial
 *     activity mutation to 9 seconds, leaving transport/scheduling headroom.
 *
 * OAuth 2.0 (`actor=app`), state and app-manifest helpers live in
 * `linear-oauth.ts` and are re-exported from this module.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

export * from './linear-oauth.js';

export const LINEAR_GRAPHQL_ENDPOINT = 'https://api.linear.app/graphql';
export const LINEAR_WEBHOOK_TOLERANCE_MS = 60_000;
export const LINEAR_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
// Leave transport and scheduling headroom inside Linear's 5s/10s budgets.
export const LINEAR_WEBHOOK_ACK_TIMEOUT_MS = 4_500;
export const LINEAR_AGENT_INITIAL_ACTIVITY_TIMEOUT_MS = 9_000;

export type LinearActivityType = 'thought' | 'action' | 'elicitation' | 'response' | 'error';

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

export interface LinearAgentClient {
  createActivity(input: {
    agentSessionId: string;
    content: LinearActivityContent;
    signal?: AbortSignal;
  }): Promise<void>;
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
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization,
      },
      body: JSON.stringify({ query, variables }),
      ...(signal ? { signal } : {}),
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
    async createActivity({ agentSessionId, content, signal }) {
      await graphql<{ success?: boolean }>('agentActivityCreate', AGENT_ACTIVITY_CREATE, {
        input: { agentSessionId, content },
      }, signal);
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
  /** Deadline for the first activity, below Linear's 10-second requirement. */
  initialActivityTimeoutMs?: number;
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

function assertInitialActivityTimeout(value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('initialActivityTimeoutMs must be a positive finite number.');
  }
}

async function createInitialActivity(
  deps: HandleAgentSessionEventDeps,
  input: { agentSessionId: string; content: LinearActivityContent },
): Promise<void> {
  const timeoutMs = deps.initialActivityTimeoutMs ?? LINEAR_AGENT_INITIAL_ACTIVITY_TIMEOUT_MS;
  assertInitialActivityTimeout(timeoutMs);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Initial Linear agent activity timed out after ${timeoutMs} ms.`);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    await Promise.race([
      deps.client.createActivity({ ...input, signal: controller.signal }),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
  await createInitialActivity(deps, {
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
  /** Time at which request headers arrived; receiving the body consumes the activity budget. */
  receivedAt?: number;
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
  assertInitialActivityTimeout(options.initialActivityTimeoutMs ?? LINEAR_AGENT_INITIAL_ACTIVITY_TIMEOUT_MS);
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
    // Receiving and verifying the body consume the same activity-publication budget.
    const elapsedBodyMs = request.receivedAt === undefined ? 0 : Math.max(0, now() - request.receivedAt);
    const remainingActivityMs = Math.max(
      1,
      (options.initialActivityTimeoutMs ?? LINEAR_AGENT_INITIAL_ACTIVITY_TIMEOUT_MS) - elapsedBodyMs,
    );
    const result = handleAgentSessionEvent(event, {
      client: options.client,
      onSession: options.onSession,
      initialActivityTimeoutMs: remainingActivityMs,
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
  /** Maximum time to receive a request body before a 408 response. */
  ackTimeoutMs?: number;
  onResult?: (result: HandleAgentSessionEventResult) => void;
  onError?: (error: unknown) => void;
}

export interface LinearAgentServer {
  server: Server;
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

class LinearWebhookRequestTimeout extends Error {
  constructor(timeoutMs: number) {
    super(`Webhook request body timed out after ${timeoutMs} ms.`);
    this.name = 'LinearWebhookRequestTimeout';
  }
}

function readRawBody(request: IncomingMessage, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => {
      request.pause();
      reject(new LinearWebhookRequestTimeout(timeoutMs));
    }, timeoutMs);
    request.on('data', (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buffer.length;
      if (total > LINEAR_WEBHOOK_MAX_BODY_BYTES) {
        clearTimeout(timer);
        reject(new Error('Request body exceeds the 1 MiB webhook limit.'));
        request.destroy();
        return;
      }
      chunks.push(buffer);
    });
    request.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    request.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export function createLinearAgentServer(options: LinearAgentServerOptions): LinearAgentServer {
  const handler = createLinearAgentWebhookHandler(options);
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8787;
  const ackTimeoutMs = options.ackTimeoutMs ?? LINEAR_WEBHOOK_ACK_TIMEOUT_MS;
  if (!Number.isInteger(ackTimeoutMs) || ackTimeoutMs <= 0) {
    throw new Error('ackTimeoutMs must be a positive integer.');
  }

  const clock = options.now ?? Date.now;
  // Observe the first network byte before Node's HTTP parser. This covers slow headers,
  // bodies and keep-alive requests with one common acknowledgement/activity origin.
  const firstByteReceivedAt = new WeakMap<Socket, number>();
  const timeoutBody = JSON.stringify({ ok: false, error: 'request_timeout' });
  const server = createServer(
    {
      // Include the socket checker overshoot in the 5s acknowledgement headroom.
      connectionsCheckingInterval: Math.min(ackTimeoutMs, 250),
    },
    (request: IncomingMessage, response: ServerResponse) => {
      const socket = request.socket;
      // Trailing body packets belong to this request, not the next keep-alive request.
      const clearArrival = () => firstByteReceivedAt.delete(socket);
      response.once('finish', clearArrival);
      response.once('close', clearArrival);
      const receivedAt = firstByteReceivedAt.get(socket) ?? clock();
      const remainingAckMs = Math.max(1, ackTimeoutMs - Math.max(0, clock() - receivedAt));
      void (async () => {
        try {
          const rawBody = await readRawBody(request, remainingAckMs);
          const outcome = handler({ headers: request.headers, rawBody, receivedAt });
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
            const timedOut = error instanceof LinearWebhookRequestTimeout;
            response.writeHead(timedOut ? 408 : 400, {
              'content-type': 'application/json',
              ...(timedOut
                ? { connection: 'close', 'content-length': Buffer.byteLength(timeoutBody) }
                : {}),
            });
            response.end(timedOut ? timeoutBody : JSON.stringify({ ok: false, error: message }));
          }
          options.onError?.(error);
        }
      })();
    },
  );
  server.requestTimeout = ackTimeoutMs;
  server.headersTimeout = Math.min(server.headersTimeout, ackTimeoutMs);
  server.on('connection', (socket: Socket) => {
    socket.prependListener('data', () => {
      if (!firstByteReceivedAt.has(socket)) firstByteReceivedAt.set(socket, clock());
    });
  });
  server.on('clientError', (error: NodeJS.ErrnoException, socket: Socket) => {
    if (error.code !== 'ERR_HTTP_REQUEST_TIMEOUT') {
      socket.destroy();
      return;
    }
    // Node's aggregate request timer covers both headers and the body. Keep
    // its response consistent with readRawBody's application-side deadline.
    if (socket.writable) {
      socket.end(
        'HTTP/1.1 408 Request Timeout\r\n' +
          'Content-Type: application/json\r\n' +
          `Content-Length: ${Buffer.byteLength(timeoutBody)}\r\n` +
          'Connection: close\r\n\r\n' +
          timeoutBody,
      );
    }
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
