/**
 * Redaction for notification payloads and workspace event journal entries.
 *
 * Notifications travel to mobile and web clients outside the request that
 * created them, so they never carry credentials, signatures or secret-bearing
 * input. Redaction is applied before persistence, not at render time.
 */

const REDACTED = "[redacted]";

/**
 * Object keys whose values are secrets by convention. Approval event payloads
 * include `decisionSignature`; tool inputs may carry API keys, tokens or
 * passwords. Matching is case-insensitive and bounded to the key name.
 */
const SECRET_KEY_PATTERN =
  /(secret|token|password|passwd|api[-_]?key|authorization|cookie|credential|private[-_]?key|csrf|lease_?token|session)/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bdrg_[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

export function redactText(value: string): string {
  let redacted = value;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    redacted = redacted.replace(pattern, REDACTED);
  }
  return redacted;
}

function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

/**
 * Deep-copy a JSON-like value with secret-looking keys and credential-shaped
 * strings replaced. Cycles are broken with a `[redacted]` marker rather than
 * throwing; callers only ever pass parsed JSON, but the guard keeps a hand-
 * built event payload safe too.
 */
export function redactValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return REDACTED;
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen));
  }

  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretKey(key)) {
      result[key] = REDACTED;
    } else {
      result[key] = redactValue(entry, seen);
    }
  }
  return result;
}

/** Convenience for payloads known to be JSON objects. */
export function redactRecord(value: Record<string, unknown>): Record<string, unknown> {
  const redacted = redactValue(value);
  return typeof redacted === "object" && redacted !== null && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : {};
}
