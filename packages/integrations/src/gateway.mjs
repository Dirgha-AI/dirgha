import { evaluatePolicy, computeSpendUsage } from './policy.mjs';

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

function redact(text, secret) {
  if (!secret || !text.includes(secret)) return text;
  return text.split(secret).join('[REDACTED]');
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

    async executeTool({ providerId, toolId, connectionId, args = {}, approved = false, amount, agentId = null, approval = null }) {
      const found = catalog.getTool(providerId, toolId);
      if (!found) {
        throw new GatewayError(`unknown tool: ${providerId}.${toolId}`, 'NOT_FOUND', 404);
      }
      const { provider, tool } = found;
      const conn = await store.getDecryptedConnection(connectionId);
      const policyConn = conn
        ? { id: conn.id, revoked: conn.revoked, allowedTools: conn.allowedTools, mandate: conn.mandate }
        : null;
      const effectiveAmount = amount ?? args.amount;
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
        connection: policyConn, providerId, tool, approved, amount: effectiveAmount,
        agentId: agentId ?? approval?.agentId ?? null, approval, approvalKey, windowUsage, now: nowDate,
      });
      // Recorded on every audit entry of this call (T-317/T-318): what was
      // at stake, who asked, and who approved — approver != agent is
      // visible in the chain itself.
      const auditMeta = {
        amount: typeof effectiveAmount === 'number' && Number.isFinite(effectiveAmount) ? effectiveAmount : null,
        agentId: agentId ?? approval?.agentId ?? null,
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
      const url = new URL(path, provider.apiBase);
      for (const [key, value] of Object.entries(args.query ?? {})) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }

      const headers = {
        accept: 'application/json',
        ...(provider.headers ?? {}),
        ...authHeaders(provider, credential),
      };
      const hasBody = !['GET', 'DELETE'].includes(tool.method);
      let body;
      if (hasBody) {
        const payload = args.body ?? args.input ?? {};
        if (provider.id === 'stripe') {
          body = encodeForm(payload);
          headers['content-type'] = 'application/x-www-form-urlencoded';
        } else {
          body = JSON.stringify(payload);
          headers['content-type'] = 'application/json';
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response;
      try {
        response = await fetchImpl(url.toString(), { method: tool.method, headers, body, signal: controller.signal });
      } catch (err) {
        clearTimeout(timer);
        await audit({
          connectionId: conn.id, providerId, toolId, access: tool.access,
          decision: 'allow', reason: 'NETWORK_ERROR', status: null, ...auditMeta, args, result: String(err?.message ?? err),
        });
        throw new GatewayError(`upstream request failed: ${err?.message ?? err}`, 'UPSTREAM_ERROR', 502);
      }
      clearTimeout(timer);

      let data = await parseBody(response);
      if (typeof data === 'string') data = redact(data, credential.secret);
      const result = {
        ok: response.ok,
        status: response.status,
        providerId,
        toolId,
        access: tool.access,
        data,
      };
      const entry = await audit({
        connectionId: conn.id, providerId, toolId, access: tool.access,
        decision: 'allow', reason: policy.code, status: response.status, ...auditMeta, args, result: data,
      });
      return { ...result, auditSeq: entry.seq, auditHash: entry.hash };
    },
  };
}
