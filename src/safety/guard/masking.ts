/**
 * Guard masking pipeline.
 *
 * Two recursive, cycle-safe, non-mutating layers:
 *   1. Key-name masking: credential-shaped keys become "[MASKED]".
 *   2. Value masking: surviving strings have secrets, emails, phones,
 *      Luhn-valid cards, national identifiers and OTP assignments replaced
 *      with labelled tokens.
 *
 * Masking is idempotent and reports counts only — never raw values.
 */

export interface GuardMaskOptions {
  /** Extra key names or patterns whose values are replaced with "[MASKED]". */
  maskKeys?: Array<string | RegExp>;
  /** Cap for any surviving string. Default 512. */
  maxStringLength?: number;
  /** Recursion depth cap. Default 12. */
  maxDepth?: number;
  /** Max array/object items kept. Default 200. */
  maxItems?: number;
}

export interface MaskedValue {
  value: unknown;
  redactions: number;
  applied: boolean;
}

export interface MaskedString {
  value: string;
  redactions: number;
}

const DEFAULT_MAX_STRING = 512;
const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_ITEMS = 200;

const SENSITIVE_KEY_NAMES =
  "(?:api[_-]?key|access[_-]?key|secret(?:[_-]?key)?|token|password|passwd|authorization|bearer|private[_-]?key|client[_-]?secret|session[_-]?token|credential|credentials|cookie|set-cookie)";

const SENSITIVE_KEY_PARTS = [
  "apikey",
  "accesskey",
  "secret",
  "token",
  "password",
  "passwd",
  "authorization",
  "bearer",
  "privatekey",
  "credential",
  "cookie",
];

const OTP_KEY_PARTS = ["otp", "passcode", "verificationcode", "onetimecode", "onetimepassword"];

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function matchesExtraKey(key: string, extra: Array<string | RegExp> | undefined): boolean {
  if (!extra || extra.length === 0) return false;
  const norm = normalizeKey(key);
  const lower = key.toLowerCase();
  for (const pattern of extra) {
    if (typeof pattern === "string") {
      const p = normalizeKey(pattern);
      if (p.length > 0 && norm.includes(p)) return true;
    } else {
      pattern.lastIndex = 0;
      if (pattern.test(key) || pattern.test(lower)) return true;
    }
  }
  return false;
}

export function isSensitiveKey(
  key: string,
  extra?: Array<string | RegExp>,
): boolean {
  if (matchesExtraKey(key, extra)) return true;
  const norm = normalizeKey(key);
  return SENSITIVE_KEY_PARTS.some((part) => norm.includes(part));
}

function isOtpKey(key: string): boolean {
  const norm = normalizeKey(key);
  return OTP_KEY_PARTS.some((part) => norm.includes(part));
}

function luhnValid(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function looksLikeDate(candidate: string): boolean {
  return (
    /^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(candidate) ||
    /^\d{1,2}[-/]\d{1,2}[-/]\d{4}/.test(candidate) ||
    /^\d{4}-\d{2}-\d{2}[ T]/.test(candidate)
  );
}

/**
 * Mask a single string. Returns the masked string and replacement count.
 * Idempotent: re-running over an already-masked string makes no changes.
 */
export function maskGuardString(
  input: string,
  opts: GuardMaskOptions = {},
): MaskedString {
  const maxLen = opts.maxStringLength ?? DEFAULT_MAX_STRING;
  let s = typeof input === "string" ? input : String(input ?? "");
  let redactions = 0;
  const sub = (pattern: RegExp, replacer: (match: string, ...args: string[]) => string): void => {
    s = s.replace(pattern, (match: string, ...args: string[]) => {
      const next = replacer(match, ...args);
      if (next !== match) redactions++;
      return next;
    });
  };

  // 1. Authorization bearer tokens.
  sub(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, (_m, scheme) => `${scheme} [MASKED]`);

  // 2. Inline secret assignments (api_key=..., token: ..., password=...).
  sub(
    new RegExp(`\\b(${SENSITIVE_KEY_NAMES})\\b\\s*[:=]\\s*["']?([^\\s"'&;,\\[\\]]+)`, "gi"),
    (match, key, value) =>
      key.toLowerCase() === "authorization" && String(value).toLowerCase() === "bearer"
        ? match
        : `${key}=[MASKED]`,
  );

  // 3. Environment-style secret assignments (MY_API_KEY=...).
  sub(
    /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*)=([^\s"'&;,\[\]]+)/g,
    (_m, key) => `${key}=[MASKED]`,
  );

  // 4. Credential token shapes.
  sub(/\bsk-[A-Za-z0-9_-]{8,}\b/g, () => "[SECRET]");
  sub(/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, () => "[SECRET]");
  sub(/\bAKIA[0-9A-Z]{16}\b/g, () => "[SECRET]");
  sub(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, () => "[SECRET]");
  sub(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, () => "[SECRET]");

  // 5. URL userinfo (https://user:pass@host).
  sub(/(\/\/[^/\s:@]+:)[^@\s/\[\]]+@/g, (_m, prefix) => `${prefix}[MASKED]@`);

  // 6. Email addresses.
  sub(
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    () => "[EMAIL]",
  );

  // 7. PAN.
  sub(/\b[A-Z]{5}\d{4}[A-Z]\b/g, () => "[PAN]");

  // 8. Luhn-valid payment cards (13-19 digits, optional separators) before
  //    Aadhaar so a spaced 16-digit card is not partially matched as 12 digits.
  sub(/\b(?:\d[ -]?){12,18}\d\b/g, (match) => {
    const digits = match.replace(/[^0-9]/g, "");
    return luhnValid(digits) ? "[CARD]" : match;
  });

  // 9. Aadhaar (12 digits, optional 4-4-4 grouping).
  sub(/\b\d{4}[ -]?\d{4}[ -]?\d{4}\b/g, () => "[AADHAAR]");

  // 9. Phone numbers: contiguous 10-15 digits, or formatted groups whose
  //    digit count is 10-15 and which are not date-shaped.
  sub(/\b\d{10,15}\b/g, (match) => {
    if (looksLikeDate(match)) return match;
    const digits = match.replace(/[^0-9]/g, "");
    return digits.length >= 10 && digits.length <= 15 ? "[PHONE]" : match;
  });
  sub(
    /(?<![\d+])(\+?\d[\d().\- ]{7,}\d)(?!\d)/g,
    (match) => {
      if (looksLikeDate(match.trim())) return match;
      const digits = match.replace(/[^0-9]/g, "");
      if (digits.length < 10 || digits.length > 15) return match;
      if (!/[()+\- ]/.test(match)) return match;
      return "[PHONE]";
    },
  );

  // 10. OTP / verification-code assignments.
  sub(
    /\b(otp|one[_-]?time[_-]?(?:code|password)?|passcode|verification[_-]?code)\b\s*[:=]\s*\d{4,8}\b/gi,
    (_m, key) => `${key}=[OTP]`,
  );

  if (s.length > maxLen) {
    s = `${s.slice(0, Math.max(0, maxLen - 1))}…`;
  }
  return { value: s, redactions };
}

function maskRecursive(
  value: unknown,
  opts: GuardMaskOptions,
  depth: number,
  seen: WeakSet<object>,
  counter: { redactions: number },
  keyHint?: string,
): unknown {
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxItems = opts.maxItems ?? DEFAULT_MAX_ITEMS;

  if (value === null || value === undefined) return value ?? null;
  const t = typeof value;
  if (t === "string") {
    const s = value as string;
    if (keyHint && isOtpKey(keyHint) && /^\d{4,8}$/.test(s.trim())) {
      counter.redactions++;
      return "[OTP]";
    }
    const masked = maskGuardString(s, opts);
    counter.redactions += masked.redactions;
    return masked.value;
  }
  if (t === "number" || t === "boolean") {
    if (keyHint && isOtpKey(keyHint) && t === "number" && Number.isInteger(value)) {
      const s = String(value);
      if (/^\d{4,8}$/.test(s)) {
        counter.redactions++;
        return "[OTP]";
      }
    }
    return value;
  }
  if (t !== "object") return String(value);
  if (depth >= maxDepth) return "[MAX_DEPTH]";

  const obj = value as object;
  if (seen.has(obj)) return "[CIRCULAR]";
  seen.add(obj);
  try {
    if (Array.isArray(value)) {
      const items = value.slice(0, maxItems).map((item) =>
        maskRecursive(item, opts, depth + 1, seen, counter),
      );
      if (value.length > maxItems) items.push("[TRUNCATED]");
      return items;
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    const out: Record<string, unknown> = {};
    let kept = 0;
    for (const key of keys) {
      if (kept >= maxItems) {
        out.__truncated__ = "[TRUNCATED]";
        break;
      }
      kept++;
      if (isSensitiveKey(key, opts.maskKeys)) {
        const existing = rec[key];
        if (existing !== "[MASKED]") counter.redactions++;
        out[key] = "[MASKED]";
        continue;
      }
      out[key] = maskRecursive(rec[key], opts, depth + 1, seen, counter, key);
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

/** Recursively mask an arbitrary value without mutating the input. */
export function maskGuardValue(
  value: unknown,
  opts: GuardMaskOptions = {},
): MaskedValue {
  const counter = { redactions: 0 };
  const masked = maskRecursive(value, opts, 0, new WeakSet<object>(), counter);
  return {
    value: masked,
    redactions: counter.redactions,
    applied: counter.redactions > 0,
  };
}

/** Mask a plain record and return the record plus counts. */
export function maskGuardRecord(
  record: Record<string, unknown>,
  opts: GuardMaskOptions = {},
): { value: Record<string, unknown>; redactions: number; applied: boolean } {
  const result = maskGuardValue(record, opts);
  return {
    value:
      typeof result.value === "object" && result.value !== null && !Array.isArray(result.value)
        ? (result.value as Record<string, unknown>)
        : {},
    redactions: result.redactions,
    applied: result.applied,
  };
}
