/**
 * Redaction helpers for mobile telemetry.
 *
 * Every payload that leaves the device passes through `redactValue` first:
 * object keys that name a credential or a personal identifier are replaced
 * wholesale, and string values are scrubbed for e-mail addresses, phone
 * numbers, bearer/API tokens, JWTs and home-directory paths. Output is bounded
 * in depth, item count and string length so a hostile or accidental payload
 * cannot balloon a crash event.
 *
 * Dependency-free and transport-agnostic; the app injects the actual sink.
 */

export type Redacted =
  | string
  | number
  | boolean
  | null
  | Redacted[]
  | { [key: string]: Redacted };

export interface RedactionOptions {
  /** Maximum object/array nesting kept; deeper values become "[Truncated]". */
  maxDepth?: number;
  /** Maximum characters kept per string. */
  maxStringLength?: number;
  /** Maximum array items (and object keys) kept per level. */
  maxItems?: number;
}

const DEFAULTS: Required<RedactionOptions> = {
  maxDepth: 5,
  maxStringLength: 512,
  maxItems: 20,
};

const SENSITIVE_KEY =
  /(password|passwd|passphrase|secret|token|api[-_]?key|authorization|auth[-_]?header|cookie|credential|private[-_]?key|email|e[-_]?mail|phone|contact|address|ssn|social[-_]?security|credit[-_]?card|card[-_]?number|iban|session[-_]?id|device[-_]?id|user[-_]?id)/i;

const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const API_KEY = /\b(?:sk|pk|rk|phc|ghp|gho|ghs|xox[abps]|AKIA)[-_][A-Za-z0-9_-]{8,}\b/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_CANDIDATE = /(?<!\d)\+?\d(?:[\s().-]*\d){9,14}(?!\d)/g;
const HOME_PATH = /(?:\/Users|\/home|\/root|[A-Za-z]:\\Users)[\\/][^\s"'\\/]+/g;
const LONG_TOKEN = /[A-Za-z0-9_-]{40,}/g;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;
const VERSION = /^\d+(\.\d+)+$/;

function redactPhones(input: string): string {
  return input.replace(PHONE_CANDIDATE, (match) => {
    const digits = match.replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) return match;
    // A date, timestamp or dotted version is not a phone number.
    if (ISO_DATE.test(match.trim()) || VERSION.test(match.trim())) return match;
    return "[REDACTED]";
  });
}

/** Scrub one string and bound its length. */
export function redactString(
  input: string,
  options: RedactionOptions = {},
): string {
  const max = options.maxStringLength ?? DEFAULTS.maxStringLength;
  // Bound the regex work before matching: never scan an unbounded payload.
  let out = input.slice(0, Math.max(max * 8, 2_048));
  out = out.replace(BEARER, "Bearer [REDACTED]");
  out = out.replace(JWT, "[REDACTED]");
  out = out.replace(API_KEY, "[REDACTED]");
  out = out.replace(EMAIL, "[REDACTED]");
  out = redactPhones(out);
  out = out.replace(HOME_PATH, "[REDACTED_PATH]");
  out = out.replace(LONG_TOKEN, "[REDACTED]");
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/** True when a key names something that must never be serialised. */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

function cloneJson(value: Redacted): Redacted {
  return JSON.parse(JSON.stringify(value)) as Redacted;
}

/**
 * Recursively redact a value into a JSON-safe tree. Cycles, depth and size are
 * all bounded; unsupported values are dropped rather than stringified.
 */
export function redactValue(
  value: unknown,
  options: RedactionOptions = {},
): Redacted {
  const opts: Required<RedactionOptions> = { ...DEFAULTS, ...options };
  const seen = new WeakSet<object>();

  const walk = (input: unknown, depth: number): Redacted | undefined => {
    if (input === null) return null;
    if (typeof input === "string") return redactString(input, opts);
    if (typeof input === "number") {
      return Number.isFinite(input) ? input : String(input);
    }
    if (typeof input === "boolean") return input;
    if (typeof input === "bigint") return `${input}n`;
    if (
      input === undefined ||
      typeof input === "function" ||
      typeof input === "symbol"
    ) {
      return undefined;
    }

    if (input instanceof Error) {
      const stack = (input.stack ?? "").split("\n").slice(1);
      return {
        name: redactString(input.name, opts),
        message: redactString(input.message, opts),
        ...(stack.length > 0
          ? {
              stack: stack
                .slice(0, 8)
                .map((frame) => redactString(frame.trim(), opts)),
            }
          : {}),
      };
    }

    if (typeof input === "object") {
      if (seen.has(input)) return "[Circular]";
      if (depth >= opts.maxDepth) return "[Truncated]";
      seen.add(input);

      if (Array.isArray(input)) {
        return input
          .slice(0, opts.maxItems)
          .map((item) => walk(item, depth + 1) ?? null);
      }

      const out: { [key: string]: Redacted } = {};
      const entries = Object.entries(input as Record<string, unknown>).slice(
        0,
        opts.maxItems,
      );
      for (const [key, item] of entries) {
        const safeKey = redactString(key, { maxStringLength: 64 });
        if (isSensitiveKey(key)) {
          out[safeKey] = "[REDACTED]";
          continue;
        }
        const redacted = walk(item, depth + 1);
        if (redacted !== undefined) out[safeKey] = redacted;
      }
      return out;
    }

    return "[Unsupported]";
  };

  return cloneJson(walk(value, 0) ?? "[Unsupported]");
}
