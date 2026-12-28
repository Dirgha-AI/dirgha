import { randomUUID } from 'node:crypto';
import { evaluatePolicy, computeSpendUsage } from './policy.mjs';
import { findSettlementByPaymentId, listSettlements as selectSettlements } from './audit.mjs';
import { classifyUpstreamError } from './errors.mjs';

/**
 * Execution gateway: catalog + vault-backed store + policy gate + HTTP
 * executor + audit. This is the whole product core in one seam:
 *
 *   agent intent -> discover (search) -> policy decision -> authenticated
 *   request with the credential injected server-side -> result + signed
 *   audit receipt. The credential never returns to the caller.
 *
 * Provider quirks live here and only here, keyed by provider id:
 *  - stripe:   form-encoded bodies, API key as HTTP Basic username
 *  - linear:   GraphQL JSON passthrough (already the request body)
 *  - gmail:    JSON {raw} passthrough for messages.send
 * Everything else is plain REST with a bearer/API-key credential.
 */
export class GatewayError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.status = status;
  }
}

export class PolicyDeniedError extends GatewayError {
  constructor(policy) {
    super(policy.reason, policy.code, 403);
    this.name = 'PolicyDeniedError';
    this.policy = policy;
  }
}

export function encodeForm(obj, prefix = '') {
  const parts = [];
  const walk = (name, value) => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(`${name}[${i}]`, item));
    } else if (value !== null && typeof value === 'object') {
      for (const [key, nested] of Object.entries(value)) walk(`${name}[${key}]`, nested);
    } else if (value !== undefined && value !== null) {
      parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`);
    }
  };
  for (const [key, value] of Object.entries(obj ?? {})) {
    walk(prefix ? `${prefix}[${key}]` : key, value);
  }
  return parts.filter(Boolean).join('&');
}

function substitutePath(path, args) {
  const pathParams = args.pathParams ?? {};
  const missing = [];
  const resolved = path.replace(/\{([^}]+)\}/g, (match, name) => {
    const value = pathParams[name] ?? args[name];
    if (value === undefined || value === null || value === '') {
      missing.push(name);
      return match;
    }
    return encodeURIComponent(String(value));
  });
  if (missing.length > 0) {
    throw new GatewayError(`missing path parameter(s): ${[...new Set(missing)].join(', ')}`, 'VALIDATION', 400);
  }
  return resolved;
}

/**
 * Per-tool request headers declared in the catalog. `$uuid` mints a fresh
 * idempotency key per call; `{name}` substitutes a path parameter (or a
 * top-level arg) without URL-encoding, for headers such as X-Confirm-Delete
 * that must echo the target id.
 */
function substituteHeaders(headers, args) {
  const out = {};
  for (const [name, template] of Object.entries(headers ?? {})) {
    if (template === '$uuid') {
      out[name] = randomUUID();
      continue;
    }
    const pathParams = args.pathParams ?? {};
    const missing = [];
    const value = template.replace(/\{([^}]+)\}/g, (match, key) => {
      const v = pathParams[key] ?? args[key];
      if (v === undefined || v === null || v === '') {
        missing.push(key);
        return match;
      }
      return String(v);
    });
    if (missing.length > 0) {
      throw new GatewayError(`missing header parameter(s): ${[...new Set(missing)].join(', ')}`, 'VALIDATION', 400);
    }
    out[name] = value;
  }
  return out;
}

function redact(text, secret) {
  if (!secret || !text.includes(secret)) return text;
  return text.split(secret).join('[REDACTED]');
}

/** Recursively redact a credential echoed anywhere in a parsed JSON response. */
function redactValue(value, secret) {
  if (!secret) return value;
  if (typeof value === 'string') return redact(value, secret);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secret));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, nested] of Object.entries(value)) out[key] = redactValue(nested, secret);
    return out;
  }
  return value;
}

/**
 * Provider payment/transaction id from an upstream result body (T-319).
 * Top-level id fields in provider-convention priority order (`id` covers
 * Stripe's plink_/pi_/ch_ objects); numbers are coerced to strings. When
 * nothing usable is present the reason says so — settlement records must
 * never invent an id.
 */
const PAYMENT_ID_FIELDS = ['id', 'payment_id', 'paymentId', 'transaction_id', 'transactionId', 'payment_intent_id', 'payment_intent', 'charge_id', 'chargeId'];

export function extractProviderPaymentId(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { paymentId: null, paymentIdReason: 'upstream result was not an object; no provider transaction id available' };
  }
  for (const field of PAYMENT_ID_FIELDS) {
    const value = data[field];
    if (typeof value === 'string' && value.length > 0) return { paymentId: value, paymentIdReason: null };
    if (typeof value === 'number' && Number.isFinite(value)) return { paymentId: String(value), paymentIdReason: null };
  }
  return { paymentId: null, paymentIdReason: 'upstream result carried no provider transaction id' };
}

/**
 * Amount carried by the payload that will actually be forwarded upstream
 * (SEC-GAP-1 amount-split fix). Top-level `amount` / `amount_usd` fields
 * of `args.body ?? args.input`; numeric strings (form-encoded providers)
 * parse to numbers. A present-but-unparseable amount field is reported
 * invalid so the caller can fail closed instead of ignoring it.
 */
export const PAYLOAD_AMOUNT_FIELDS = ['amount', 'amount_usd'];

export function extractPayloadAmount(payload) {
  if (!payload || typeof payload !== 'object') return { amount: undefined, invalid: false, field: null };
  for (const field of PAYLOAD_AMOUNT_FIELDS) {
    if (!(field in payload)) continue;
    const value = payload[field];
    if (value === undefined || value === null) continue;
    if (typeof value === 'number' && Number.isFinite(value)) return { amount: value, invalid: false, field };
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return { amount: Number(value), invalid: false, field };
    }
    return { amount: undefined, invalid: true, field };
  }
  return { amount: undefined, invalid: false, field: null };
}

export function createGateway({ catalog, store, fetchImpl = globalThis.fetch, timeoutMs = 15000, approvalKey = null, now = () => new Date() }) {
  if (!catalog) throw new GatewayError('gateway requires a catalog index', 'CONFIG', 500);
  if (!store) throw new GatewayError('gateway requires a store', 'CONFIG', 500);
  if (typeof fetchImpl !== 'function') throw new GatewayError('gateway requires a fetch implementation', 'CONFIG', 500);

  async function audit(fields) {
    return store.appendAudit(fields);
  }

  async function refreshIfNeeded(conn, provider) {
    const cred = conn.credential;
    const tokenUrl = provider.auth?.tokenUrl;
    if (!tokenUrl || !cred.refreshToken || !cred.expiresAt) return cred;
    const expiresAtMs = Date.parse(cred.expiresAt);
    if (Number.isNaN(expiresAtMs) || expiresAtMs - Date.now() > 60_000) return cred;
    if (!cred.clientId || !cred.clientSecret) return cred;
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: cred.refreshToken,
      client_id: cred.clientId,
      client_secret: cred.clientSecret,
    });
    const res = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
    });
    const data = await parseBody(res);
    if (!res.ok || !data.access_token) {
      throw new GatewayError('oauth refresh failed', 'OAUTH_REFRESH_FAILED', 502);
    }
    const fresh = {
      ...cred,
      secret: data.access_token,
      refreshToken: data.refresh_token ?? cred.refreshToken,
      expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000).toISOString() : null,
    };
    await store.updateCredential(conn.id, fresh);
    return fresh;
  }

  async function parseBody(res) {
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  function authHeaders(provider, credential) {
    const auth = provider.auth;
    const secret = credential.secret;
    switch (auth.scheme) {
      case 'bearer':
        return { authorization: `Bearer ${secret}` };
      case 'api_key_header':
      case 'header_value':
        return { [auth.header]: `${auth.prefix ?? ''}${secret}` };
      case 'basic_secret':
        return { authorization: `Basic ${Buffer.from(`${secret}:`).toString('base64')}` };
      default:
        throw new GatewayError(`unsupported auth scheme: ${auth.scheme}`, 'CONFIG', 500);
    }
  }

  return {
    listProviders() {
      return catalog.providers.map((p) => ({
        id: p.id,
        name: p.name,
        category: p.category,
        description: p.description ?? null,
        auth: { scheme: p.auth.scheme, scopes: p.auth.scopes ?? [] },
        toolCount: p.tools.length,
      }));
    },

    getProvider(providerId) {
      const provider = catalog.getProvider(providerId);
      if (!provider) throw new GatewayError(`unknown provider: ${providerId}`, 'NOT_FOUND', 404);
      return provider;
    },

    searchTools(query, opts) {
      return catalog.searchTools(query, opts);
    },

    getToolSchemas(providerId = null) {
      const providers = providerId ? [catalog.getProvider(providerId)].filter(Boolean) : catalog.providers;
      const out = [];
      for (const provider of providers) {
        for (const tool of provider.tools) {
          out.push({
            providerId: provider.id,
            toolId: tool.id,
            name: tool.name,
            description: tool.description,
            access: tool.access,
            method: tool.method,
            path: tool.path,
            parameters: tool.parameters ?? {},
          });
        }
      }
      return out;
    },

    async createConnection(input) {
      const provider = catalog.getProvider(input.providerId);
      if (!provider) throw new GatewayError(`unknown provider: ${input.providerId}`, 'NOT_FOUND', 404);
      return store.createConnection(input);
    },

    async listConnections(providerId = null) {
      return store.listConnections(providerId);
    },

    async revokeConnection(id) {
      const conn = await store.revokeConnection(id);
      if (!conn) throw new GatewayError(`unknown connection: ${id}`, 'NOT_FOUND', 404);
      return conn;
    },

    /** Settlement evidence entries (T-319) from the audit chain. */
    async listSettlements() {
      return selectSettlements(await store.listAudit());
    },

    /** Settlement entries by provider payment/transaction id ([] when none). */
    async getSettlementByPaymentId(paymentId) {
      return findSettlementByPaymentId(await store.listAudit(), paymentId);
    },

    buildAuthorizeUrl(providerId, { clientId, redirectUri, state } = {}) {
      const provider = this.getProvider(providerId);
      const auth = provider.auth;
      if (!auth.authorizeUrl) {
        throw new GatewayError(`provider ${providerId} has no oauth authorize url`, 'OAUTH_UNSUPPORTED', 400);
      }
      if (!clientId) throw new GatewayError('clientId is required', 'VALIDATION', 400);
      const url = new URL(auth.authorizeUrl);
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('response_type', 'code');
      if (redirectUri) url.searchParams.set('redirect_uri', redirectUri);
      if (state) url.searchParams.set('state', state);
      if (auth.scopes?.length) url.searchParams.set('scope', auth.scopes.join(auth.scopeSeparator ?? ' '));
      return url.toString();
    },

    async exchangeOAuthCode({ providerId, code, clientId, clientSecret, redirectUri, label, allowedTools, mandate }) {
      const provider = this.getProvider(providerId);
      const tokenUrl = provider.auth?.tokenUrl;
      if (!tokenUrl) throw new GatewayError(`provider ${providerId} has no oauth token url`, 'OAUTH_UNSUPPORTED', 400);
      if (!code || !clientId || !clientSecret) {
        throw new GatewayError('code, clientId and clientSecret are required', 'VALIDATION', 400);
      }
      const form = {
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        client_secret: clientSecret,
      };
      if (redirectUri) form.redirect_uri = redirectUri;
      const res = await fetchImpl(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
      });
      const data = await parseBody(res);
      if (!res.ok || !data?.access_token) {
        throw new GatewayError('oauth code exchange failed', 'OAUTH_EXCHANGE_FAILED', 502);
      }
      return store.createConnection({
        providerId,
        label,
        credential: {
          kind: 'oauth',
          secret: data.access_token,
          refreshToken: data.refresh_token ?? null,
          expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000).toISOString() : null,
          clientId,
          clientSecret,
        },
        allowedTools,
        mandate,
      });
    },

    async executeTool({ providerId, toolId, connectionId, args = {}, approved = false, amount, currency, agentId = null, approval = null }) {
      const found = catalog.getTool(providerId, toolId);
      if (!found) {
        throw new GatewayError(`unknown tool: ${providerId}.${toolId}`, 'NOT_FOUND', 404);
      }
      const { provider, tool } = found;
      const conn = await store.getDecryptedConnection(connectionId);
      const policyConn = conn
        ? { id: conn.id, revoked: conn.revoked, allowedTools: conn.allowedTools, mandate: conn.mandate }
        : null;
      // SEC-GAP-1 amount binding: policy must judge the amount that will
      // actually be forwarded (`args.body ?? args.input`), never a low
      // execute-param shadowing a high payload amount. Param present and
      // payload present with different values -> AMOUNT_MISMATCH (policy
      // deny). Payload-only amount becomes the effective amount.
      const payload = args.body ?? args.input ?? {};
      const paramAmount = amount ?? args.amount;
      const payloadAmount = extractPayloadAmount(payload);
      let amountMismatch = null;
      if (payloadAmount.invalid) {
        amountMismatch = `payload amount field ${payloadAmount.field} is present but not numeric; refusing spend whose forwarded amount cannot be bound to policy`;
      } else if (
        payloadAmount.amount !== undefined
        && typeof paramAmount === 'number' && Number.isFinite(paramAmount)
        && Math.round(paramAmount * 100) !== Math.round(payloadAmount.amount * 100)
      ) {
        amountMismatch = `execute amount ${paramAmount} does not match payload amount ${payloadAmount.amount} (${payloadAmount.field}); refusing split-amount spend`;
      }
      const effectiveAmount = payloadAmount.amount ?? paramAmount;
      // T-317: window usage is derived from the persisted audit log on
      // every decision (no trusted in-memory counters), so it survives
      // restart and this same derivation is the approval-time budget
      // re-check for T-318 four-eyes spends.
      const rawNow = now();
      const nowDate = rawNow instanceof Date ? rawNow : new Date(rawNow);
      const windowUsage = conn && tool.access === 'spend'
        ? computeSpendUsage(await store.listAudit(), conn.id, nowDate)
        : undefined;
      const policy = evaluatePolicy({
        connection: policyConn, providerId, tool, approved, amount: effectiveAmount, amountMismatch,
        // SEC-GAP-1: requesting identity is never derived from the approval
        // record itself; policy denies AGENT_ID_REQUIRED when four-eyes is
        // configured and the host omitted it.
        agentId: agentId ?? null,
        approval, approvalKey, windowUsage, now: nowDate,
      });
      // Recorded on every audit entry of this call (T-317/T-318): what was
      // at stake, who asked, and who approved — approver != agent is
      // visible in the chain itself.
      const auditMeta = {
        amount: typeof effectiveAmount === 'number' && Number.isFinite(effectiveAmount) ? effectiveAmount : null,
        agentId: agentId ?? null,
        approverId: approval?.approverId ?? null,
      };

      if (policy.decision === 'deny') {
        await audit({
          connectionId: connectionId ?? null,
          providerId,
          toolId,
          access: tool.access,
          decision: 'deny',
          reason: policy.code,
          ...auditMeta,
          args,
          result: null,
        });
        throw new PolicyDeniedError(policy);
      }
      if (!conn || conn.providerId !== providerId) {
        await audit({
          connectionId: connectionId ?? null, providerId, toolId, access: tool.access,
          decision: 'deny', reason: 'CONNECTION_PROVIDER_MISMATCH', ...auditMeta, args, result: null,
        });
        throw new PolicyDeniedError({ decision: 'deny', code: 'CONNECTION_PROVIDER_MISMATCH', reason: 'connection belongs to a different provider' });
      }

      let credential;
      try {
        credential = await refreshIfNeeded(conn, provider);
      } catch (err) {
        await audit({
          connectionId: conn.id, providerId, toolId, access: tool.access,
          decision: 'deny', reason: err.code ?? 'OAUTH_REFRESH_FAILED', ...auditMeta, args, result: null,
        });
        throw err;
      }

      const path = substitutePath(tool.path, args);
      // Preserve any base path on apiBase (e.g. GitLab /api/v4, Sentry /api/0)
      // instead of letting `new URL('/path', base)` discard it.
      const base = String(provider.apiBase).replace(/\/+$/, '');
      const url = new URL(`${base}${path.startsWith('/') ? path : `/${path}`}`);
      for (const [key, value] of Object.entries(args.query ?? {})) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }

      const headers = {
        accept: 'application/json',
        ...(provider.headers ?? {}),
        ...substituteHeaders(tool.headers, args),
        ...authHeaders(provider, credential),
      };
      const hasBody = !['GET', 'DELETE'].includes(tool.method);
      let body;
      if (hasBody) {
        // `payload` was bound to policy above (SEC-GAP-1); forward exactly it.
        if (provider.id === 'stripe') {
          body = encodeForm(payload);
          headers['content-type'] = 'application/x-www-form-urlencoded';
        } else {
          body = JSON.stringify(payload);
          headers['content-type'] = 'application/json';
        }
      }

      // SEC-GAP-1 pre-commit audit: for spend, consume the four-eyes
      // approval (single-use jti registry) and append the intent/allow
      // decision entry BEFORE money moves. The intent entry counts toward
      // the T-317 windows exactly once; the settlement/failure entry after
      // the fetch never re-counts (decision is not 'allow'). A crash
      // between intent and outcome leaves the intent trace in the chain.
      // Non-spend tools keep the single post-fetch decision entry.
      let intentEntry = null;
      if (tool.access === 'spend') {
        if (Array.isArray(policy.rules) && policy.rules.includes('FOUR_EYES_APPROVAL')) {
          const fresh = await store.recordUsedApproval({
            jti: approval?.jti, approverId: approval?.approverId ?? null, agentId: agentId ?? null,
          });
          if (!fresh) {
            const replay = {
              decision: 'deny', code: 'APPROVAL_REPLAYED',
              reason: `approval ${approval?.jti ?? '(no jti)'} has already been presented; approvals are single-use`,
            };
            await audit({
              connectionId: conn.id, providerId, toolId, access: tool.access,
              decision: 'deny', reason: replay.code, ...auditMeta, args, result: null,
            });
            throw new PolicyDeniedError(replay);
          }
        }
        intentEntry = await audit({
          connectionId: conn.id, providerId, toolId, access: 'spend',
          decision: 'allow', reason: policy.code, status: null, ...auditMeta, args, result: null,
        });
      }

      const controller = new AbortController();
      const effectiveTimeoutMs = Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0 ? tool.timeoutMs : timeoutMs;
      const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
      let response;
      try {
        // Never follow a redirect with credentials attached: a 3xx comes back
        // as a normal non-ok response and is returned in-envelope.
        response = await fetchImpl(url.toString(), { method: tool.method, headers, body, signal: controller.signal, redirect: 'manual' });
      } catch (err) {
        clearTimeout(timer);
        const timedOut = err?.name === 'AbortError' || err?.code === 'aborted' || err?.code === 'timeout';
        const classified = classifyUpstreamError({
          providerId, networkError: err, timedOut,
        });
        const safeMessage = redact(String(err?.message ?? err), credential.secret);
        if (intentEntry) {
          await audit({
            connectionId: conn.id, providerId, toolId, access: tool.access,
            decision: 'failure', reason: 'NETWORK_ERROR', status: null, errorCode: classified.code,
            ...auditMeta, args, result: safeMessage,
          });
        } else {
          await audit({
            connectionId: conn.id, providerId, toolId, access: tool.access,
            decision: 'allow', reason: 'NETWORK_ERROR', status: null, errorCode: classified.code,
            ...auditMeta, args, result: safeMessage,
          });
        }
        const gatewayErr = new GatewayError(`upstream request failed: ${safeMessage}`, 'UPSTREAM_ERROR', 502);
        gatewayErr.errorCode = classified.code;
        throw gatewayErr;
      }
      clearTimeout(timer);

      let data = await parseBody(response);
      data = redactValue(data, credential.secret);
      const graphqlErrors = data && typeof data === 'object' && !Array.isArray(data)
        && Array.isArray(data.errors) && data.errors.length > 0;
      const upstreamError = !response.ok || graphqlErrors
        ? classifyUpstreamError({ providerId, status: response.status, data })
        : null;
      const result = {
        ok: response.ok,
        status: response.status,
        providerId,
        toolId,
        access: tool.access,
        data,
        ...(upstreamError ? { error: upstreamError } : {}),
      };
      // Spend already has its pre-fetch intent entry (SEC-GAP-1);
      // write/failure outcomes follow it without re-counting as 'allow'.
      const entry = intentEntry ?? await audit({
        connectionId: conn.id, providerId, toolId, access: tool.access,
        decision: 'allow', reason: policy.code, status: response.status,
        errorCode: upstreamError?.code ?? null,
        ...auditMeta, args, result: data,
      });
      if (intentEntry && !response.ok) {
        await audit({
          connectionId: conn.id, providerId, toolId, access: tool.access,
          decision: 'failure', reason: 'UPSTREAM_FAILED', status: response.status,
          errorCode: upstreamError?.code ?? null,
          ...auditMeta, args, result: data,
        });
      }

      // T-319: settlement evidence — only for executed spend (policy-allowed
      // AND upstream succeeded). Failed upstream calls keep the intent entry
      // above but get no settlement. The settlement entry uses
      // decision 'settlement' (not 'allow') so computeSpendUsage never
      // double-counts it against the mandate windows.
      let settlementSeq = null;
      let settlementHash = null;
      let paymentId = null;
      if (tool.access === 'spend' && response.ok) {
        const extracted = extractProviderPaymentId(data);
        paymentId = extracted.paymentId;
        const ruleIds = policy.rules ?? [policy.code];
        const approvalRef = ruleIds.includes('FOUR_EYES_APPROVAL')
          ? `four-eyes:${auditMeta.approverId}`
          : approved === true ? 'approved:true' : null;
        const currencyCandidates = [currency, args.currency, args.body?.currency, conn.mandate?.currency];
        const effectiveCurrency = currencyCandidates.find((c) => typeof c === 'string' && c.length > 0) ?? null;
        const settlement = {
          paymentId,
          paymentIdReason: extracted.paymentIdReason,
          currency: effectiveCurrency,
          ruleIds,
          decisionSeq: entry.seq,
          approvalRef,
        };
        const sEntry = await audit({
          connectionId: conn.id, providerId, toolId, access: 'spend',
          decision: 'settlement', reason: 'SETTLEMENT_RECORDED', status: response.status,
          ...auditMeta, settlement,
        });
        settlementSeq = sEntry.seq;
        settlementHash = sEntry.hash;
      }
      return { ...result, auditSeq: entry.seq, auditHash: entry.hash, settlementSeq, settlementHash, paymentId };
    },
  };
}
