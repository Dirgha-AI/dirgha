/**
 * Stable upstream error taxonomy shared by every connector adapter.
 *
 * Provider APIs disagree on status codes and error body shapes; callers
 * (agents, routines, the HTTP/MCP surfaces) branch on one vocabulary instead.
 * Classification is pure and never performs network I/O. Messages are
 * extracted for diagnostics only and must already be redacted of secrets by
 * the caller before they are logged or returned.
 */
export const ERROR_TAXONOMY = Object.freeze({
  AUTH_FAILED: { category: 'auth', retryable: false, statuses: [401] },
  FORBIDDEN: { category: 'permission', retryable: false, statuses: [403] },
  NOT_FOUND: { category: 'not_found', retryable: false, statuses: [404, 410] },
  VALIDATION: { category: 'validation', retryable: false, statuses: [400, 422] },
  CONFLICT: { category: 'conflict', retryable: false, statuses: [409] },
  RATE_LIMITED: { category: 'rate_limit', retryable: true, statuses: [429] },
  SERVER_ERROR: { category: 'server', retryable: true, statuses: [500, 502, 503, 504] },
  NETWORK_ERROR: { category: 'network', retryable: true, statuses: [] },
  TIMEOUT: { category: 'network', retryable: true, statuses: [] },
  UNKNOWN: { category: 'unknown', retryable: false, statuses: [] },
});

const STATUS_TO_CODE = new Map();
for (const [code, meta] of Object.entries(ERROR_TAXONOMY)) {
  for (const status of meta.statuses) STATUS_TO_CODE.set(status, code);
}

function safeMessage(value) {
  if (value === null || value === undefined) return null;
  let text;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'object') {
    const candidates = [
      value.message,
      value.error,
      value.error_description,
      value.detail,
      value.title,
      Array.isArray(value.errorMessages) ? value.errorMessages[0] : undefined,
      Array.isArray(value.errors) ? value.errors[0]?.message ?? value.errors[0] : undefined,
      value.errors && typeof value.errors === 'object' ? Object.values(value.errors)[0] : undefined,
    ];
    const hit = candidates.find((c) => typeof c === 'string' && c.length > 0);
    if (!hit) {
      try {
        text = JSON.stringify(value);
      } catch {
        text = String(value);
      }
    } else {
      text = hit;
    }
  } else {
    text = String(value);
  }
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

export function classifyUpstreamError({ providerId = null, status = null, data = null, networkError = null, timedOut = false } = {}) {
  let code = 'UNKNOWN';
  if (timedOut) code = 'TIMEOUT';
  else if (networkError) code = 'NETWORK_ERROR';
  else if (typeof status === 'number' && STATUS_TO_CODE.has(status)) code = STATUS_TO_CODE.get(status);
  else if (typeof status === 'number' && status >= 500) code = 'SERVER_ERROR';
  else if (typeof status === 'number' && status >= 400) code = 'VALIDATION';
  else if (data && typeof data === 'object' && !Array.isArray(data) && (
    (Array.isArray(data.errors) && data.errors.length > 0)
    || (Array.isArray(data.errorMessages) && data.errorMessages.length > 0)
  )) code = 'VALIDATION';
  const meta = ERROR_TAXONOMY[code];
  const message = networkError
    ? String(networkError?.message ?? networkError)
    : safeMessage(data);
  return {
    code,
    category: meta.category,
    retryable: meta.retryable,
    status: typeof status === 'number' ? status : null,
    providerId,
    message: message ?? null,
  };
}
