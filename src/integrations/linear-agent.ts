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

export interface LinearActivityContent {
  type: LinearActivityType;
  body?: string;
  action?: string;
  parameter?: string;
  result?: string;
  /** Signal metadata are top-level GraphQL inputs, never activity content. */
  signal?: never;
  signalMetadata?: never;
}

export type LinearSignalType = 'auth' | 'select';
export type LinearIncomingSignalType = LinearSignalType | 'stop';
export type LinearSignal =
  | {
      signal: 'auth';
      signalMetadata: { url: string; userId?: string; providerName?: string };
    }
  | {
      signal: 'select';
      signalMetadata: { options: Array<{ label?: string; value: string }> };
    };

export type LinearSignalInput =
  | { signal: 'auth'; url: string; userId?: string; providerName?: string }
  | {
      signal: 'select';
      options: ReadonlyArray<string | { label?: string; value: string }>;
    };

/** Build top-level AgentActivityCreateInput.signal and .signalMetadata fields. */
export function buildLinearSignal(input: LinearSignalInput): LinearSignal {
  if (input.signal === 'auth') {
    const url = input.url.trim();
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('An Absolute URL is required for an auth signal.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Auth signal URL must use http or https.');
    }
    const userId = input.userId?.trim();
    const providerName = input.providerName?.trim();
    if (input.userId !== undefined && !userId) {
      throw new Error('Auth signal userId must be non-empty when provided.');
    }
    if (input.providerName !== undefined && !providerName) {
      throw new Error('Auth signal providerName must be non-empty when provided.');
    }
    return {
      signal: 'auth',
      signalMetadata: {
        url: parsed.toString(),
        ...(userId ? { userId } : {}),
        ...(providerName ? { providerName } : {}),
      },
    };
  }
  if (input.signal !== 'select') {
    throw new Error('Stop is an incoming prompt signal; acknowledge it with a response activity.');
  }
  const options = input.options.map((option) => {
    const label = typeof option === 'string' ? undefined : option.label?.trim();
    const value = typeof option === 'string' ? option.trim() : option.value.trim();
    if (!value || (typeof option !== 'string' && option.label !== undefined && !label)) {
      throw new Error(
        'Select signal options require a non-empty value and optional non-empty label.',
      );
    }
    return { ...(label ? { label } : {}), value };
  });
  if (options.length === 0) {
    throw new Error('A select signal requires at least one non-empty option.');
  }
  return { signal: 'select', signalMetadata: { options } };
}

export type LinearActivityCreateInput = {
  agentSessionId: string;
  content: LinearActivityContent;
} & ({ signal?: never; signalMetadata?: never } | LinearSignal);

function linearActivityInput(input: LinearActivityCreateInput): LinearActivityCreateInput {
  if (!input.content || typeof input.content !== 'object') {
    throw new Error('An activity content object is required.');
  }
  if ('signal' in input.content || 'signalMetadata' in input.content) {
    throw new Error('Outbound signals belong in top-level input, not activity content.');
  }
  if (input.signal === undefined) {
    if (input.signalMetadata !== undefined) {
      throw new Error('signalMetadata requires an auth or select signal.');
    }
    return { agentSessionId: input.agentSessionId, content: input.content };
  }
  if (input.content?.type !== 'elicitation') {
    throw new Error('Auth and select signals require an elicitation activity.');
  }
  const metadata = input.signalMetadata;
  if (!metadata || typeof metadata !== 'object') {
    throw new Error('An outgoing signal requires its documented signalMetadata.');
  }
  if (input.signal === 'auth') {
    const data = metadata as Record<string, unknown>;
    return {
      agentSessionId: input.agentSessionId,
      content: input.content,
      ...buildLinearSignal({
        signal: 'auth',
        url: typeof data.url === 'string' ? data.url : '',
        ...(typeof data.userId === 'string' ? { userId: data.userId } : {}),
        ...(typeof data.providerName === 'string' ? { providerName: data.providerName } : {}),
      }),
    };
  }
  if (input.signal === 'select') {
    const data = metadata as Record<string, unknown>;
    const options = data.options;
    if (
      !Array.isArray(options) ||
      options.some((option) => typeof option !== 'object' && typeof option !== 'string')
    ) {
      throw new Error('Select signalMetadata requires an options array.');
    }
    return {
      agentSessionId: input.agentSessionId,
      content: input.content,
      ...buildLinearSignal({ signal: 'select', options }),
    };
  }
  throw new Error('Only auth and select may be emitted; stop is an incoming prompt signal.');
}

/** Fail before sending auth/select on an activity type Linear does not accept. */
export function withLinearActivitySignal(
  content: LinearActivityContent,
  signal: LinearSignal,
): { content: LinearActivityContent } & LinearSignal {
  if (content.type !== 'elicitation') {
    throw new Error('Auth and select signals require an elicitation activity.');
  }
  if (signal.signal === 'auth') {
    return { content, signal: 'auth', signalMetadata: signal.signalMetadata };
  }
  return { content, signal: 'select', signalMetadata: signal.signalMetadata };
}

export interface LinearExternalUrl {
  label: string;
  url: string;
}

/** Session-create input; the server accepts a URL without a display label. */
export type LinearExternalUrlInput = Omit<LinearExternalUrl, 'label'> & { label?: string };

export interface LinearCreatedAgentSession {
  sessionId: string;
}

export type LinearSessionCreateRequest =
  | {
      operation: 'agentSessionCreateOnIssue';
      mutation: string;
      variables: {
        input: { issueId: string; externalUrls?: LinearExternalUrl[] };
      };
    }
  | {
      operation: 'agentSessionCreateOnComment';
      mutation: string;
      variables: {
        input: { commentId: string; externalUrls?: LinearExternalUrl[] };
      };
    };

export interface LinearAgentClient {
  createActivity(input: LinearActivityCreateInput): Promise<void>;
  updateSession(input: {
    agentSessionId: string;
    externalUrls: LinearExternalUrl[];
  }): Promise<void>;
  createSessionOnIssue(
    issueId: string,
    options?: { externalUrls?: LinearExternalUrlInput[] },
  ): Promise<LinearCreatedAgentSession>;
  createSessionOnComment(
    commentId: string,
    options?: { externalUrls?: LinearExternalUrlInput[] },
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
  externalUrls: LinearExternalUrlInput[] | undefined,
): LinearExternalUrl[] | undefined {
  if (externalUrls === undefined) return undefined;
  if (!Array.isArray(externalUrls)) {
    throw new Error('externalUrls must be an array.');
  }
  if (externalUrls.length === 0) return undefined;
  const seen = new Set<string>();
  return Array.from(externalUrls, (entry) => {
    if (!entry || typeof entry.url !== 'string' || entry.url.trim().length === 0) {
      throw new Error('Each externalUrls entry requires a non-empty url.');
    }
    if (entry.label !== undefined && typeof entry.label !== 'string') {
      throw new Error('Each externalUrls entry requires a string label when provided.');
    }
    const url = entry.url.trim();
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('Each externalUrls entry requires an absolute HTTP(S) URL.');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Each externalUrls entry requires an absolute HTTP(S) URL.');
    }
    if (seen.has(parsed.href)) {
      throw new Error('externalUrls entries must be unique.');
    }
    seen.add(parsed.href);
    return { label: entry.label?.trim() || 'Link', url };
  });
}

export function buildLinearAgentSessionCreate(input: {
  issueId?: string;
  commentId?: string;
  externalUrls?: LinearExternalUrlInput[];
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
      variables: {
        input: { issueId, ...(externalUrls ? { externalUrls } : {}) },
      },
    };
  }
  return {
    operation: 'agentSessionCreateOnComment',
    mutation: LINEAR_AGENT_SESSION_CREATE_ON_COMMENT_MUTATION,
    variables: {
      input: { commentId, ...(externalUrls ? { externalUrls } : {}) },
    },
  };
}

export function createLinearAgentClient(options: LinearAgentClientOptions): LinearAgentClient {
  const accessToken = options.accessToken;
  const apiKey = options.apiKey;
  if (!accessToken && !apiKey)
    throw new Error('Linear agent client requires an API key or OAuth access token.');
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

  async function createSession(
    request: LinearSessionCreateRequest,
  ): Promise<LinearCreatedAgentSession> {
    const result = await graphql<{
      success?: boolean;
      agentSession?: { id?: string };
    }>(request.operation, request.mutation, request.variables);
    const sessionId = result.agentSession?.id;
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      throw new Error(`Linear ${request.operation} did not return an agent session id.`);
    }
    return { sessionId: sessionId.trim() };
  }

  return {
    async createActivity(input: LinearActivityCreateInput) {
      await graphql<{ success?: boolean }>('agentActivityCreate', AGENT_ACTIVITY_CREATE, {
        input: linearActivityInput(input),
      });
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
          ...(sessionOptions?.externalUrls !== undefined ? { externalUrls: sessionOptions.externalUrls } : {}),
        }),
      );
    },
    async createSessionOnComment(commentId, sessionOptions) {
      return createSession(
        buildLinearAgentSessionCreate({
          commentId,
          ...(sessionOptions?.externalUrls !== undefined ? { externalUrls: sessionOptions.externalUrls } : {}),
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
  agentActivity?: {
    id?: string;
    body?: string;
    type?: string;
    /** Current prompt signal enum, or a legacy nested signal object. */
    signal?:
      LinearIncomingSignalType | { signal?: LinearIncomingSignalType; signalMetadata?: unknown };
    content?:
      LinearActivityContent | { type: 'signal'; signal: LinearSignal | LinearIncomingSignalType };
  };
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
  /** Signalled when a user stops this session. Shell handlers abort their child. */
  signal?: AbortSignal;
  /** Working directory for local command-backed handlers. */
  cwd?: string;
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
  stopped?: boolean;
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

interface SessionState {
  controller: AbortController;
  stopping?: Promise<HandleAgentSessionEventResult>;
  stopSettled: boolean;
  running: number;
  stopped: boolean;
  mutationTail: Promise<void>;
}
const sessionStates = new WeakMap<LinearAgentClient, Map<string, SessionState>>();
/** Successful terminal responses are replayed for duplicate Linear activity deliveries. */
const stopReceipts = new WeakMap<
  LinearAgentClient,
  Map<string, Promise<HandleAgentSessionEventResult>>
>();
const STOP_RECEIPT_LIMIT = 256;

/** Bound retry history per live client; never cache a failed acknowledgement. */
function rememberStopReceipt(
  client: LinearAgentClient,
  key: string,
  promise: Promise<HandleAgentSessionEventResult>,
): Promise<HandleAgentSessionEventResult> {
  let receipts = stopReceipts.get(client);
  if (!receipts) {
    receipts = new Map();
    stopReceipts.set(client, receipts);
  }
  if (receipts.size >= STOP_RECEIPT_LIMIT) {
    const oldest = receipts.keys().next().value;
    if (oldest !== undefined) receipts.delete(oldest);
  }
  receipts.set(key, promise);
  void promise.catch(() => {
    if (receipts?.get(key) === promise) receipts.delete(key);
  });
  return promise;
}

/** Serialize mutations so a stop cannot overtake an in-flight final response. */
async function queueSessionMutation(
  state: SessionState,
  expectedStopped: boolean,
  operation: () => Promise<void>,
): Promise<boolean> {
  // Check before linking into the queue as well as before invoking the
  // operation. Once stopped, no new ordinary activity may sit in front of the
  // acknowledgement; an already-started activity still completes first.
  if (state.stopped !== expectedStopped) return false;
  const previous = state.mutationTail;
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.mutationTail = previous.catch(() => undefined).then(() => tail);
  try {
    await previous;
  } catch {
    // A failed activity must not poison the queue or swallow a later stop.
    release();
    return false;
  }
  try {
    if (state.stopped !== expectedStopped) return false;
    await operation();
    return true;
  } finally {
    release();
  }
}

function eventIsStop(event: LinearAgentSessionEvent): boolean {
  const activity = event.agentActivity;
  const signal = activity?.signal;
  if (signal === 'stop' || (typeof signal === 'object' && signal?.signal === 'stop')) return true;
  return activity?.content?.type === 'signal' && activity.content.signal === 'stop';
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
    return {
      sessionId: session.id,
      action,
      handled: false,
      activities: 0,
      externalUrls: [],
    };
  }
  const label = session.issue?.identifier ?? session.id;
  const isStop = eventIsStop(event);
  const activityId = event.agentActivity?.id;
  const receiptKey =
    isStop && typeof activityId === 'string' ? `${session.id}:${activityId}` : undefined;
  const previousReceipt = receiptKey ? stopReceipts.get(deps.client)?.get(receiptKey) : undefined;
  // Replay before allocating state: a late duplicate must not block new work.
  if (previousReceipt) return previousReceipt;
  let states = sessionStates.get(deps.client);
  if (!states) {
    states = new Map();
    sessionStates.set(deps.client, states);
  }
  let state = states.get(session.id);
  if (!state) {
    state = {
      controller: new AbortController(),
      stopSettled: false,
      running: 0,
      stopped: false,
      mutationTail: Promise.resolve(),
    };
    states.set(session.id, state);
  }
  if (isStop) {
    // Observe cancellation before waiting behind an already-started activity.
    state.stopped = true;
    state.controller.abort();
    if (state.stopping) {
      const previousAcknowledgement = state.stopping;
      try {
        if (receiptKey) {
          return await rememberStopReceipt(deps.client, receiptKey, previousAcknowledgement);
        }
        return await previousAcknowledgement;
      } catch {
        // Only one waiter may replace a failed shared acknowledgement. A
        // sibling that wakes later joins that retry rather than creating a
        // concurrent acknowledgement and overwriting the shared promise.
        const retry = state.stopping;
        if (retry && retry !== previousAcknowledgement) {
          if (receiptKey) return await rememberStopReceipt(deps.client, receiptKey, retry);
          return await retry;
        }
        // A settled acknowledgement may release an idle session. In that case
        // begin against the current state instead of a detached one, so a new
        // prompt and its cancellation stay under the same ownership.
        if (states.get(session.id) !== state) {
          return handleAgentSessionEvent(event, deps);
        }
        // The original acknowledgement callers still receive its error. This
        // delivery may retry while other work is finishing cancellation.
      }
    }
    state.stopSettled = false;
    const acknowledgement = (async () => {
      const sent = await queueSessionMutation(state, true, () =>
        deps.client.createActivity({
          agentSessionId: session.id,
          content: {
            type: 'response',
            body: 'Dirgha stopped this session. Stopping autonomous work.',
          },
        }),
      );
      if (!sent) throw new Error('The session changed before the stop response could be sent.');
      return {
        sessionId: session.id,
        action,
        handled: true,
        activities: 1,
        externalUrls: [],
        stopped: true,
      };
    })();
    state.stopping = acknowledgement.then(
      (result) => {
        state.stopSettled = true;
        if (state.running === 0 && states.get(session.id) === state) states.delete(session.id);
        return result;
      },
      (error) => {
        state.stopSettled = true;
        if (state.stopping === settled) state.stopping = undefined;
        if (state.running === 0 && states.get(session.id) === state) states.delete(session.id);
        throw error;
      },
    );
    const settled = state.stopping;
    if (receiptKey) rememberStopReceipt(deps.client, receiptKey, settled);
    return settled;
  }
  if (state.stopped) {
    if (state.stopping) return state.stopping;
    return {
      sessionId: session.id,
      action,
      handled: false,
      activities: 0,
      externalUrls: [],
      stopped: true,
    };
  }
  state.running += 1;
  try {
    const prompt =
      action === 'prompted'
        ? (event.agentActivity?.body ?? '').trim()
        : (session.promptContext ?? session.issue?.description ?? '').trim();

    let activities = 0;
    await queueSessionMutation(state, false, () =>
      deps.client.createActivity({
        agentSessionId: session.id,
        content: {
          type: 'thought',
          body:
            action === 'created'
              ? `Dirgha picked up ${label}.`
              : `Dirgha received a follow-up on ${label}.`,
        },
      }),
    );
    activities += 1;
    if (state.stopped) {
      if (state.stopping) return state.stopping;
      return {
        sessionId: session.id,
        action,
        handled: false,
        activities,
        externalUrls: [],
        stopped: true,
      };
    }

    let outcome: LinearAgentSessionOutcome;
    try {
      outcome = await deps.onSession({
        sessionId: session.id,
        action,
        issue: session.issue,
        prompt,
        promptContext: session.promptContext,
        guidance: session.guidance,
        signal: state.controller.signal,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A cancellation already observed cannot leave a new error activity
      // linked in front of the acknowledgement it needs to wait for.
      if (state.stopped) {
        if (state.stopping) await state.stopping;
        return {
          sessionId: session.id,
          action,
          handled: true,
          activities,
          externalUrls: [],
          stopped: true,
          error: message,
        };
      }
      // Once started, an error write remains in front of the acknowledgement.
      const emittedError = await queueSessionMutation(state, false, () =>
        deps.client.createActivity({
          agentSessionId: session.id,
          content: {
            type: 'error',
            body: `Dirgha could not complete this session: ${message}`,
          },
        }),
      );
      if (!emittedError || state.stopped) {
        if (state.stopping) await state.stopping;
        return {
          sessionId: session.id,
          action,
          handled: true,
          activities: activities + (emittedError ? 1 : 0),
          externalUrls: [],
          stopped: true,
          error: message,
        };
      }
      activities += 1;
      return {
        sessionId: session.id,
        action,
        handled: true,
        activities,
        externalUrls: [],
        error: message,
      };
    }

    if (state.stopped) {
      if (state.stopping) await state.stopping;
      return {
        sessionId: session.id,
        action,
        handled: true,
        activities,
        externalUrls: [],
        stopped: true,
      };
    }
    const summary = outcome.summary.trim() || `Dirgha finished ${label}.`;
    await queueSessionMutation(state, false, () =>
      deps.client.createActivity({
        agentSessionId: session.id,
        content: { type: 'response', body: summary },
      }),
    );
    activities += 1;
    if (state.stopped) {
      if (state.stopping) return state.stopping;
      return {
        sessionId: session.id,
        action,
        handled: false,
        activities,
        externalUrls: [],
        stopped: true,
      };
    }

    const externalUrls = mergeExternalUrls(outcome);
    if (externalUrls.length > 0) {
      await queueSessionMutation(state, false, () =>
        deps.client.updateSession({
          agentSessionId: session.id,
          externalUrls,
        }),
      );
    }
    if (state.stopped) {
      if (state.stopping) return state.stopping;
      return {
        sessionId: session.id,
        action,
        handled: false,
        activities,
        externalUrls: [],
        stopped: true,
      };
    }

    return {
      sessionId: session.id,
      action,
      handled: true,
      activities,
      externalUrls,
      outcome,
    };
  } finally {
    state.running -= 1;
    if (
      ((state.stopped && state.stopSettled) || !state.stopped) &&
      state.running === 0 &&
      states.get(session.id) === state
    ) {
      states.delete(session.id);
    }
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

export function createLinearAgentWebhookHandler(
  options: LinearAgentWebhookOptions,
): LinearAgentWebhookHandler {
  return function handleLinearWebhook(request: LinearWebhookRequest): LinearWebhookResponse {
    const signature = headerValue(request.headers, 'linear-signature');
    if (!verifyLinearSignature(request.rawBody, signature, options.secret)) {
      return { status: 401, body: { ok: false, error: 'invalid_signature' } };
    }
    let event: LinearAgentSessionEvent;
    try {
      const text =
        typeof request.rawBody === 'string' ? request.rawBody : request.rawBody.toString('utf8');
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
      return {
        status: 200,
        body: { ok: true, ignored: true, type: event.type ?? null },
      };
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
        response.writeHead(outcome.status, {
          'content-type': 'application/json',
        });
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
