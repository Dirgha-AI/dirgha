/** Redaction for approval audit payloads and reasons. */
const SECRET_KEY_RE =
  /(token|secret|password|passwd|authorization|api[_-]?key|private[_-]?key|credential|cookie|proof)/i;

export function redactText(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghs|drg|xoxb|xoxp)[-_][A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b(token|secret|password|passwd|api[_-]?key)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]");
}

export function redactSecrets<T>(value: T): T {
  return redactInner(value) as T;
}

function redactInner(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactInner);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY_RE.test(key) ? "[REDACTED]" : redactInner(item);
    }
    return out;
  }
  return value;
}
