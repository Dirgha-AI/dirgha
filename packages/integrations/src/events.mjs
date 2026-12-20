import { createHmac } from 'node:crypto';
import { sha256 } from './audit.mjs';
import { tokenMatches } from './vault.mjs';

/**
 * Connector webhook contract: verify the provider's signature/token, map the
 * provider payload to a small internal event, and hand the caller a stable
 * dedupe key so redeliveries never trigger a routine twice.
 *
 * The internal event carries normalized metadata plus a digest of the raw
 * payload — never the raw payload itself — so an audit trail or routine prompt
 * cannot accidentally persist credentials or oversized bodies.
 */
export const INTERNAL_EVENT_TYPES = Object.freeze([
  'merge_request.opened',
  'merge_request.merged',
  'pipeline.failed',
  'issue.created',
  'issue.assigned',
  'issue.unassigned',
  'issue.status_changed',
  'issue.comment.created',
  'monitor.alert',
  'monitor.recovered',
  'error.issue.created',
  'error.issue.assigned',
  'error.issue.resolved',
  'alert.firing',
  'alert.resolved',
]);

export class EventError extends Error {
  constructor(message, code = 'EVENT_ERROR') {
    super(message);
    this.name = 'EventError';
    this.code = code;
  }
}

function headerMap(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === undefined || value === null) continue;
    const text = Array.isArray(value) ? value[0] : String(value);
    out[key.toLowerCase()] = text;
  }
  return out;
}

function iso(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    // Heuristic: seconds vs milliseconds epoch.
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function str(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function short(text, max = 300) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

function requireObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new EventError(`${label} payload must be a JSON object`, 'INVALID_PAYLOAD');
  }
  return value;
}

function normalizeGitLab(body, headers) {
  const kind = body.object_kind;
  const attrs = body.object_attributes && typeof body.object_attributes === 'object' ? body.object_attributes : {};
  const user = body.user && typeof body.user === 'object' ? body.user : null;
  const project = body.project && typeof body.project === 'object' ? body.project : null;
  const actor = user ? { id: user.id ?? null, name: str(user.name) ?? str(user.username) } : null;
  const eventUuid = str(headers['x-gitlab-event-uuid']);
  if (kind === 'merge_request') {
    const action = str(attrs.action) ?? 'update';
    let type = null;
    if (action === 'open' || action === 'reopen') type = 'merge_request.opened';
    else if (action === 'merge') type = 'merge_request.merged';
    if (!type) throw new EventError(`unsupported GitLab merge_request action: ${action}`, 'UNSUPPORTED_EVENT');
    const iid = attrs.iid ?? attrs.id ?? null;
    const projectId = project?.id ?? attrs.project_id ?? null;
    return {
      type,
      action,
      dedupeKey: eventUuid ?? `gitlab:mr:${attrs.id ?? iid}:${action}:${attrs.updated_at ?? attrs.created_at ?? ''}`,
      occurredAt: iso(attrs.updated_at ?? attrs.created_at),
      resource: {
        kind: 'merge_request',
        id: projectId !== null && iid !== null ? `${projectId}!${iid}` : String(attrs.id ?? ''),
        url: str(attrs.url),
        title: str(attrs.title),
      },
      actor,
      summary: `Merge request ${attrs.title ?? attrs.iid ?? ''} ${action === 'merge' ? 'merged' : 'opened'}`.trim(),
    };
  }
  if (kind === 'issue') {
    const action = str(attrs.action) ?? 'update';
    const changes = body.changes && typeof body.changes === 'object' ? body.changes : {};
    let type = null;
    if (action === 'open') type = 'issue.created';
    else if (action === 'update' && changes.assignees) {
      const assignees = Array.isArray(body.assignees) ? body.assignees : [];
      type = assignees.length > 0 ? 'issue.assigned' : 'issue.unassigned';
    } else if (action === 'update' && changes.labels) type = 'issue.status_changed';
    if (!type) throw new EventError(`unsupported GitLab issue action: ${action}`, 'UNSUPPORTED_EVENT');
    const iid = attrs.iid ?? attrs.id ?? null;
    const projectId = project?.id ?? attrs.project_id ?? null;
    return {
      type,
      action,
      dedupeKey: eventUuid ?? `gitlab:issue:${attrs.id ?? iid}:${action}:${attrs.updated_at ?? attrs.created_at ?? ''}`,
      occurredAt: iso(attrs.updated_at ?? attrs.created_at),
      resource: {
        kind: 'issue',
        id: projectId !== null && iid !== null ? `${projectId}#${iid}` : String(attrs.id ?? ''),
        url: str(attrs.url),
        title: str(attrs.title),
      },
      actor,
      summary: `Issue ${attrs.title ?? attrs.iid ?? ''} ${type.split('.')[1]}`.trim(),
    };
  }
  if (kind === 'pipeline') {
    const status = str(attrs.status) ?? '';
    if (status !== 'failed') throw new EventError(`unsupported GitLab pipeline status: ${status}`, 'UNSUPPORTED_EVENT');
    return {
      type: 'pipeline.failed',
      action: 'failed',
      dedupeKey: eventUuid ?? `gitlab:pipeline:${attrs.id}:${status}:${attrs.finished_at ?? attrs.updated_at ?? ''}`,
      occurredAt: iso(attrs.finished_at ?? attrs.updated_at ?? attrs.created_at),
      resource: {
        kind: 'pipeline',
        id: String(attrs.id ?? ''),
        url: str(attrs.url),
        title: str(attrs.name) ?? `Pipeline ${attrs.id ?? ''}`.trim(),
      },
      actor,
      summary: `Pipeline ${attrs.id ?? ''} failed on ${attrs.ref ?? 'branch'}`.trim(),
    };
  }
  throw new EventError(`unsupported GitLab event kind: ${String(kind ?? 'unknown')}`, 'UNSUPPORTED_EVENT');
}

function normalizeLinear(body, headers) {
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  const action = str(body.action) ?? 'update';
  const kind = str(body.type);
  const actorRaw = body.actor && typeof body.actor === 'object' ? body.actor : null;
  const actor = actorRaw ? { id: actorRaw.id ?? null, name: str(actorRaw.name) } : null;
  const delivery = str(headers['linear-delivery']) ?? str(body.webhookId);
  if (kind === 'Issue') {
    let type = null;
    const updatedFrom = body.updatedFrom && typeof body.updatedFrom === 'object' ? body.updatedFrom : {};
    if (action === 'create') type = 'issue.created';
    else if (action === 'update' && Object.prototype.hasOwnProperty.call(updatedFrom, 'assigneeId')) {
      type = data.assigneeId ? 'issue.assigned' : 'issue.unassigned';
    } else if (action === 'update' && Object.prototype.hasOwnProperty.call(updatedFrom, 'stateId')) {
      type = 'issue.status_changed';
    }
    if (!type) throw new EventError(`unsupported Linear issue action: ${action}`, 'UNSUPPORTED_EVENT');
    return {
      type,
      action,
      dedupeKey: delivery ?? `linear:issue:${data.id ?? ''}:${action}:${body.createdAt ?? ''}`,
      occurredAt: iso(body.createdAt ?? data.updatedAt ?? data.createdAt),
      resource: {
        kind: 'issue',
        id: String(data.identifier ?? data.id ?? ''),
        url: str(data.url),
        title: str(data.title),
      },
      actor,
      summary: `Linear issue ${data.identifier ?? data.id ?? ''} ${type.split('.')[1]}`.trim(),
    };
  }
  if (kind === 'Comment') {
    if (action !== 'create') throw new EventError(`unsupported Linear comment action: ${action}`, 'UNSUPPORTED_EVENT');
    return {
      type: 'issue.comment.created',
      action,
      dedupeKey: delivery ?? `linear:comment:${data.id ?? ''}:${body.createdAt ?? ''}`,
      occurredAt: iso(body.createdAt ?? data.createdAt),
      resource: {
        kind: 'comment',
        id: String(data.id ?? ''),
        url: str(data.url),
        title: short(data.body),
      },
      actor,
      summary: `Linear comment on issue ${data.issueId ?? ''}`.trim(),
    };
  }
  throw new EventError(`unsupported Linear event type: ${String(kind ?? 'unknown')}`, 'UNSUPPORTED_EVENT');
}

function normalizeJira(body, headers) {
  const eventName = str(body.webhookEvent);
  const issue = body.issue && typeof body.issue === 'object' ? body.issue : {};
  const fields = issue.fields && typeof issue.fields === 'object' ? issue.fields : {};
  const user = body.user && typeof body.user === 'object' ? body.user : null;
  const actor = user ? { id: user.accountId ?? null, name: str(user.displayName) ?? str(user.name) } : null;
  const webhookId = str(headers['x-atlassian-webhook-identifier']);
  const changelog = body.changelog && typeof body.changelog === 'object' ? body.changelog : {};
  const items = Array.isArray(changelog.items) ? changelog.items : [];
  let type = null;
  if (eventName === 'jira:issue_created') type = 'issue.created';
  else if (eventName === 'jira:issue_updated') {
    if (items.some((item) => item?.field === 'assignee')) {
      type = fields.assignee ? 'issue.assigned' : 'issue.unassigned';
    } else if (items.some((item) => item?.field === 'status')) {
      type = 'issue.status_changed';
    }
  }
  if (!type) throw new EventError(`unsupported Jira event: ${String(eventName ?? 'unknown')}`, 'UNSUPPORTED_EVENT');
  const key = str(issue.key) ?? String(issue.id ?? '');
  const self = str(issue.self);
  const base = self ? self.replace(/\/rest\/api\/\d+\/issue\/.*$/, '') : null;
  return {
    type,
    action: eventName === 'jira:issue_created' ? 'create' : 'update',
    dedupeKey: webhookId ?? `jira:${key}:${eventName}:${body.timestamp ?? ''}:${changelog.id ?? ''}`,
    occurredAt: iso(body.timestamp ?? fields.updated),
    resource: {
      kind: 'issue',
      id: key,
      url: base ? `${base}/browse/${key}` : null,
      title: str(fields.summary),
    },
    actor,
    summary: `Jira issue ${key} ${type.split('.')[1]}`.trim(),
  };
}

function normalizeDatadog(body, headers) {
  const payload = Array.isArray(body) ? body[0] : body;
  const record = requireObject(payload, 'Datadog');
  const alertType = str(record.alert_type) ?? '';
  const eventType = str(record.event_type) ?? '';
  let type = null;
  if (eventType === 'monitor_alert' || alertType) {
    if (alertType === 'success') type = 'monitor.recovered';
    else if (alertType === 'error' || alertType === 'warning' || eventType === 'monitor_alert') type = 'monitor.alert';
  }
  if (!type) throw new EventError(`unsupported Datadog event type: ${eventType || alertType || 'unknown'}`, 'UNSUPPORTED_EVENT');
  const monitorId = record.monitor_id ?? record.monitorId ?? null;
  const delivery = str(headers['x-datadog-delivery-id']);
  return {
    type,
    action: type === 'monitor.recovered' ? 'recover' : 'alert',
    dedupeKey: delivery ?? `datadog:${record.id ?? monitorId ?? ''}:${alertType || eventType}:${record.date_happened ?? record.dateHappened ?? ''}`,
    occurredAt: iso(record.date_happened ?? record.dateHappened ?? record.date_created),
    resource: {
      kind: 'monitor',
      id: String(monitorId ?? record.id ?? ''),
      url: str(record.url) ?? str(record.link),
      title: str(record.title),
    },
    actor: null,
    summary: short(record.title) ?? `Datadog monitor ${monitorId ?? ''} ${type.split('.')[1]}`.trim(),
  };
}

function normalizeSentry(body, headers) {
  const resource = str(headers['sentry-hook-resource']);
  const action = str(body.action) ?? 'created';
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  const issue = data.issue && typeof data.issue === 'object' ? data.issue : null;
  if (resource && resource !== 'issue') {
    throw new EventError(`unsupported Sentry resource: ${resource}`, 'UNSUPPORTED_EVENT');
  }
  if (!issue) throw new EventError('unsupported Sentry event: missing issue payload', 'UNSUPPORTED_EVENT');
  let type = null;
  if (action === 'created') type = 'error.issue.created';
  else if (action === 'assigned') type = 'error.issue.assigned';
  else if (action === 'resolved' || action === 'ignored') type = 'error.issue.resolved';
  if (!type) throw new EventError(`unsupported Sentry action: ${action}`, 'UNSUPPORTED_EVENT');
  const event = data.event && typeof data.event === 'object' ? data.event : {};
  const actorRaw = body.actor && typeof body.actor === 'object' ? body.actor : null;
  const actor = actorRaw ? { id: actorRaw.id ?? null, name: str(actorRaw.name) } : null;
  const eventId = event.event_id ?? event.eventID ?? null;
  return {
    type,
    action,
    dedupeKey: `sentry:${issue.id ?? ''}:${action}:${eventId ?? issue.lastSeen ?? ''}`,
    occurredAt: iso(event.dateCreated ?? issue.firstSeen ?? body.createdAt),
    resource: {
      kind: 'error_issue',
      id: String(issue.id ?? issue.shortId ?? ''),
      url: str(issue.webUrl) ?? str(issue.permalink) ?? str(issue.webLink),
      title: str(issue.title),
    },
    actor,
    summary: short(issue.title) ?? `Sentry issue ${issue.id ?? ''} ${action}`.trim(),
  };
}

function normalizeGrafana(body, headers) {
  const status = str(body.status) ?? '';
  if (status !== 'firing' && status !== 'resolved') {
    throw new EventError(`unsupported Grafana status: ${status || 'unknown'}`, 'UNSUPPORTED_EVENT');
  }
  const alerts = Array.isArray(body.alerts) ? body.alerts.filter((a) => a && typeof a === 'object') : [];
  if (alerts.length === 0) throw new EventError('Grafana payload has no alerts', 'UNSUPPORTED_EVENT');
  const first = alerts[0];
  const labels = first.labels && typeof first.labels === 'object' ? first.labels : {};
  const fingerprints = alerts.map((a) => str(a.fingerprint) ?? str(a.labels?.alertname) ?? 'unknown');
  const delivery = str(headers['x-grafana-delivery-id']);
  const type = status === 'firing' ? 'alert.firing' : 'alert.resolved';
  return {
    type,
    action: status,
    dedupeKey: delivery ?? `grafana:${status}:${[...fingerprints].sort().join(',')}:${first.startsAt ?? ''}`,
    occurredAt: iso(first.startsAt ?? first.endsAt ?? body.startsAt),
    resource: {
      kind: 'alert',
      id: fingerprints[0],
      url: str(first.panelURL) ?? str(first.generatorURL),
      title: str(labels.alertname) ?? str(body.title),
    },
    actor: null,
    summary: `Grafana alert ${labels.alertname ?? fingerprints[0]} ${status}${alerts.length > 1 ? ` (+${alerts.length - 1} more)` : ''}`,
  };
}

export const PROVIDER_EVENT_ADAPTERS = Object.freeze({
  gitlab: {
    signature: { kind: 'shared_token', header: 'x-gitlab-token' },
    normalize: normalizeGitLab,
  },
  linear: {
    signature: { kind: 'hmac_sha256', header: 'linear-signature', prefix: '' },
    normalize: normalizeLinear,
  },
  jira: {
    signature: { kind: 'hmac_sha256', header: 'x-hub-signature', prefix: 'sha256=' },
    normalize: normalizeJira,
  },
  datadog: {
    signature: { kind: 'shared_token', header: 'x-datadog-webhook-token' },
    normalize: normalizeDatadog,
  },
  sentry: {
    signature: { kind: 'hmac_sha256', header: 'sentry-hook-signature', prefix: '' },
    normalize: normalizeSentry,
  },
  grafana: {
    signature: { kind: 'shared_token', header: 'authorization', prefix: 'Bearer ' },
    normalize: normalizeGrafana,
  },
});

export function getEventAdapter(providerId) {
  const adapter = PROVIDER_EVENT_ADAPTERS[providerId];
  if (!adapter) throw new EventError(`unknown connector provider: ${providerId}`, 'UNKNOWN_PROVIDER');
  return adapter;
}

/** Verify a webhook request's signature/token against the configured secret. */
export function verifyProviderWebhook({ providerId, headers, rawBody, secret }) {
  const adapter = getEventAdapter(providerId);
  const h = headerMap(headers);
  const spec = adapter.signature;
  const providedRaw = h[spec.header];
  if (!providedRaw) {
    return { ok: false, code: 'SIGNATURE_MISSING', reason: `missing ${spec.header} header` };
  }
  if (typeof secret !== 'string' || secret.length === 0) {
    return { ok: false, code: 'SECRET_NOT_CONFIGURED', reason: 'webhook secret is not configured for this trigger' };
  }
  if (spec.kind === 'shared_token') {
    let provided = providedRaw.trim();
    if (spec.prefix) {
      if (!provided.startsWith(spec.prefix)) {
        return { ok: false, code: 'SIGNATURE_INVALID', reason: `expected ${spec.prefix.trim()} credential` };
      }
      provided = provided.slice(spec.prefix.length).trim();
    }
    return tokenMatches(provided, secret)
      ? { ok: true, code: 'SIGNATURE_VERIFIED' }
      : { ok: false, code: 'SIGNATURE_INVALID', reason: 'shared token does not match' };
  }
  let provided = providedRaw.trim().toLowerCase();
  if (spec.prefix) {
    if (!provided.startsWith(spec.prefix.toLowerCase())) {
      return { ok: false, code: 'SIGNATURE_INVALID', reason: `signature must start with ${spec.prefix}` };
    }
    provided = provided.slice(spec.prefix.length);
  }
  const expected = createHmac('sha256', secret).update(String(rawBody ?? ''), 'utf8').digest('hex');
  return tokenMatches(provided, expected)
    ? { ok: true, code: 'SIGNATURE_VERIFIED' }
    : { ok: false, code: 'SIGNATURE_INVALID', reason: 'HMAC signature does not verify' };
}

/** Parse a raw provider webhook body into the internal event contract. */
export function normalizeProviderEvent({ providerId, headers, rawBody, body = undefined }) {
  const adapter = getEventAdapter(providerId);
  let payload = body;
  if (payload === undefined) {
    if (typeof rawBody !== 'string' || rawBody.length === 0) {
      throw new EventError('webhook body is empty', 'INVALID_PAYLOAD');
    }
    try {
      payload = JSON.parse(rawBody);
    } catch {
      throw new EventError('webhook body is not valid JSON', 'INVALID_PAYLOAD');
    }
  }
  if (!payload || typeof payload !== 'object') {
    throw new EventError('webhook body must be a JSON object', 'INVALID_PAYLOAD');
  }
  const h = headerMap(headers);
  const normalized = adapter.normalize(payload, h);
  const digest = sha256(typeof rawBody === 'string' ? rawBody : JSON.stringify(payload));
  return {
    id: `${providerId}:${normalized.dedupeKey}`,
    provider: providerId,
    type: normalized.type,
    action: normalized.action,
    dedupeKey: normalized.dedupeKey,
    occurredAt: normalized.occurredAt ?? null,
    resource: normalized.resource,
    actor: normalized.actor ?? null,
    summary: normalized.summary,
    payloadDigest: digest,
  };
}

/** Simple in-memory dedupe store for tests/embedding; production uses a DB unique key. */
export function createMemoryDedupe() {
  const seen = new Set();
  return {
    async has(key) {
      return seen.has(key);
    },
    async add(key) {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
    size: () => seen.size,
  };
}

/**
 * End-to-end ingress helper: verify signature, parse to an internal event,
 * and dedupe. Returns `{ ok: true, status: 'accepted'|'duplicate', event }`;
 * throws EventError on signature/payload failures (fail closed).
 */
export async function ingestProviderWebhook({
  providerId,
  headers,
  rawBody,
  secret,
  dedupe = null,
  now = () => new Date(),
}) {
  const verdict = verifyProviderWebhook({ providerId, headers, rawBody, secret });
  if (!verdict.ok) throw new EventError(verdict.reason, verdict.code);
  const event = normalizeProviderEvent({ providerId, headers, rawBody });
  event.receivedAt = now().toISOString();
  if (dedupe) {
    const seen = await dedupe.has(event.dedupeKey);
    if (seen) return { ok: true, status: 'duplicate', event };
    const added = await dedupe.add(event.dedupeKey, event);
    if (added === false) return { ok: true, status: 'duplicate', event };
  }
  return { ok: true, status: 'accepted', event };
}
