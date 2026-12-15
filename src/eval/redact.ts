// Licensed under the Apache License, Version 2.0.
/**
 * Secret redaction for eval artifacts, trajectories and reports.
 *
 * Every pattern runs against plain text; `redactValue` applies the same
 * text redaction to string leaves of arrays, plain objects and the common
 * non-plain carriers (Error, Buffer/TypedArray, Map, Set, class instances).
 * An own `toJSON` member is never copied through: its serialized result is
 * redacted instead, because `JSON.stringify` would invoke it after the walk
 * and could re-introduce a secret (SEC-05).
 */

export interface RedactionOptions {
  patterns?: RegExp[];
  replacement?: string;
  maxDepth?: number;
}

const DEFAULT_REPLACEMENT = '[REDACTED]';
const DEFAULT_MAX_DEPTH = 8;
const DEPTH_LIMIT = '[DEPTH_LIMIT]';

/** Keys that would mutate a prototype if copied verbatim (SEC-16). */
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** `sk-` style API keys (OpenAI, Anthropic, project-scoped variants). */
const API_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
/** GitHub classic (`ghp_`, ...) and fine-grained (`github_pat_`) tokens. */
const GITHUB_TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g;
/** GitLab personal access tokens. */
const GITLAB_TOKEN_PATTERN = /\bglpat-[A-Za-z0-9_-]{8,}\b/g;
/** Slack bot/app/user/refresh tokens. */
const SLACK_TOKEN_PATTERN = /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g;
/** Google API keys. */
const GOOGLE_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{10,}\b/g;
/** Stripe secret and restricted keys. */
const STRIPE_KEY_PATTERN = /\b[rs]k_(?:live|test)_[A-Za-z0-9]{8,}\b/g;
/** Hugging Face access tokens. */
const HUGGING_FACE_TOKEN_PATTERN = /\bhf_[A-Za-z0-9]{8,}\b/g;
/** JSON Web Tokens: base64url header.payload.signature. */
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
/** `Bearer <token>` authorization headers. */
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
/** `Basic <base64>` headers; the lookahead skips prose such as "Basic usage". */
const BASIC_AUTH_PATTERN = /\b(Basic\s+)(?=[A-Za-z0-9+/=]*[0-9+/=])[A-Za-z0-9+/=]{8,}/gi;
/** Credentials embedded in a URL: `scheme://user:password@host`. */
const URL_CREDENTIALS_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*:[^\s/?#@]+@/gi;
/** AWS access key ids. */
const AWS_ACCESS_KEY_PATTERN = /\bAKIA[0-9A-Z]{16}\b/g;
/** `Cookie:`/`Set-Cookie:` header values; the value runs to the end of the line. */
const COOKIE_HEADER_PATTERN = /\b((?:Set-)?Cookie[ \t]*:[ \t]*)[^\r\n]+/gi;
/** Quoted JSON cookie fields, e.g. `{"Set-Cookie": "session=..."}`. */
const COOKIE_JSON_PATTERN = /(["'])((?:Set-)?Cookie)\1(\s*:\s*)("[^"\r\n]*"|'[^'\r\n]*')/gi;
/** `KEY|TOKEN|SECRET|PASSWORD` assignments, quoted or bare. */
const ASSIGNMENT_PATTERN =
  /(["']?)([A-Za-z0-9_.-]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Za-z0-9_.-]*)\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi;

/** Assignment name segments that mark the value as a secret. */
const ASSIGNMENT_KEYWORDS: ReadonlySet<string> = new Set(['key', 'token', 'secret', 'password']);

/**
 * Split an assignment name into word segments: `API_KEY` -> `[api, key]`,
 * `apiKey` -> `[api, key]`, `monkey` -> `[monkey]`. A keyword only counts as a
 * whole segment, so `monkey: banana` is not redacted while `*_KEY`, `*_TOKEN`
 * and camelCase names still are.
 */
function assignmentNameSegments(name: string): string[] {
  return name
    .split(/[_.-]+/)
    .flatMap((part) => part.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.toLowerCase());
}

function isSecretAssignmentName(name: string): boolean {
  return assignmentNameSegments(name).some((segment) => ASSIGNMENT_KEYWORDS.has(segment));
}

/** PEM armor markers; the block body is scanned line by line, not by regex. */
const PEM_BEGIN_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_END_PATTERN = /-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

type Replacer = (substring: string, ...args: string[]) => string;

interface DefaultRule {
  pattern: RegExp;
  replacer: (replacement: string) => Replacer;
}

const plainReplacer = (replacement: string): Replacer => () => replacement;

const DEFAULT_RULES: readonly DefaultRule[] = [
  { pattern: GITHUB_TOKEN_PATTERN, replacer: plainReplacer },
  { pattern: GITLAB_TOKEN_PATTERN, replacer: plainReplacer },
  { pattern: SLACK_TOKEN_PATTERN, replacer: plainReplacer },
  { pattern: GOOGLE_API_KEY_PATTERN, replacer: plainReplacer },
  { pattern: STRIPE_KEY_PATTERN, replacer: plainReplacer },
  { pattern: HUGGING_FACE_TOKEN_PATTERN, replacer: plainReplacer },
  { pattern: JWT_PATTERN, replacer: plainReplacer },
  { pattern: API_KEY_PATTERN, replacer: plainReplacer },
  {
    pattern: BEARER_PATTERN,
    replacer: (replacement) => (_match: string, scheme: string) => `${scheme}${replacement}`,
  },
  {
    pattern: BASIC_AUTH_PATTERN,
    replacer: (replacement) => (_match: string, scheme: string) => `${scheme}${replacement}`,
  },
  {
    pattern: URL_CREDENTIALS_PATTERN,
    replacer: (replacement) => (_match: string, scheme: string) => `${scheme}${replacement}@`,
  },
  {
    pattern: COOKIE_JSON_PATTERN,
    replacer:
      (replacement) =>
      (_match: string, quote: string, name: string, separator: string) =>
        `${quote}${name}${quote}${separator}${replacement}`,
  },
  {
    pattern: COOKIE_HEADER_PATTERN,
    replacer: (replacement) => (_match: string, prefix: string) => `${prefix}${replacement}`,
  },
  { pattern: AWS_ACCESS_KEY_PATTERN, replacer: plainReplacer },
  {
    pattern: ASSIGNMENT_PATTERN,
    replacer:
      (replacement) =>
      (match: string, quote: string, name: string, separator: string) =>
        isSecretAssignmentName(name)
          ? `${quote}${name}${quote}${separator}${replacement}`
          : match,
  },
];

/**
 * Redact PEM private key blocks with a single forward scan (SEC-13): each
 * `BEGIN` searches for the next `END` and the cursor jumps past it, so every
 * character is visited a bounded number of times. A `BEGIN` without a matching
 * `END` redacts to the end of the text (truncated keys, SEC-04).
 */
function redactPemPrivateKeys(text: string, replacement: string): string {
  const begin = new RegExp(PEM_BEGIN_PATTERN.source, 'g');
  const end = new RegExp(PEM_END_PATTERN.source, 'g');
  let result = '';
  let cursor = 0;
  for (let match = begin.exec(text); match !== null; match = begin.exec(text)) {
    end.lastIndex = match.index + match[0].length;
    const endMatch = end.exec(text);
    result += text.slice(cursor, match.index) + replacement;
    if (endMatch === null) {
      cursor = text.length;
      break;
    }
    cursor = endMatch.index + endMatch[0].length;
    begin.lastIndex = cursor;
  }
  return result + text.slice(cursor);
}

function applyPattern(text: string, pattern: RegExp, replacer: Replacer): string {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const global = new RegExp(pattern.source, flags);
  return text.replace(global, replacer);
}

/**
 * Redact secrets from a string using the default patterns, or from
 * `opts.patterns` when supplied (which replaces the defaults entirely).
 */
export function redactText(text: string, opts: RedactionOptions = {}): string {
  const replacement = opts.replacement ?? DEFAULT_REPLACEMENT;
  if (opts.patterns !== undefined) {
    return opts.patterns.reduce(
      (result, pattern) => applyPattern(result, pattern, () => replacement),
      text,
    );
  }
  const withoutPem = redactPemPrivateKeys(text, replacement);
  return DEFAULT_RULES.reduce(
    (result, rule) => applyPattern(result, rule.pattern, rule.replacer(replacement)),
    withoutPem,
  );
}

function resolveMaxDepth(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_DEPTH;
  return Math.max(0, Math.floor(value));
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * True when `value` defines its own callable `toJSON` (enumerable or not):
 * `JSON.stringify` invokes it regardless of enumerability, so the raw object
 * cannot be walked safely (SEC-05).
 */
function hasOwnToJSON(value: object): boolean {
  return (
    Object.prototype.hasOwnProperty.call(value, 'toJSON') &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  );
}

function binaryToText(value: ArrayBufferView | ArrayBuffer): string {
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString('utf8');
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
}

function walkObject(
  value: object,
  depth: number,
  maxDepth: number,
  opts: RedactionOptions,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (UNSAFE_KEYS.has(key)) continue;
    // `JSON.stringify` would call this after the walk; never copy it through.
    if (key === 'toJSON' && typeof child === 'function') continue;
    result[key] = walkValue(child, depth + 1, maxDepth, opts);
  }
  return result;
}

/**
 * Redact what an own `toJSON` member would serialize instead of the raw
 * object (SEC-05). The serialized form is parsed back and walked so nested
 * secrets are redacted like any other value; if it cannot be serialized or
 * parsed, the own properties are walked with the `toJSON` member dropped.
 */
function walkToJSON(
  value: object,
  depth: number,
  maxDepth: number,
  opts: RedactionOptions,
): unknown {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return walkObject(value, depth, maxDepth, opts);
  }
  if (serialized === undefined) return undefined;
  try {
    return walkValue(JSON.parse(serialized), depth, maxDepth, opts);
  } catch {
    return redactText(serialized, opts);
  }
}

function walkError(
  error: Error,
  depth: number,
  maxDepth: number,
  opts: RedactionOptions,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    name: redactText(error.name, opts),
    message: redactText(error.message, opts),
  };
  if (typeof error.stack === 'string') result.stack = redactText(error.stack, opts);
  if (error.cause !== undefined) {
    result.cause = walkValue(error.cause, depth + 1, maxDepth, opts);
  }
  const aggregate = error as AggregateError;
  if (Array.isArray(aggregate.errors)) {
    result.errors = walkValue(aggregate.errors, depth + 1, maxDepth, opts);
  }
  for (const [key, child] of Object.entries(error)) {
    if (UNSAFE_KEYS.has(key)) continue;
    result[key] = walkValue(child, depth + 1, maxDepth, opts);
  }
  return result;
}

function walkValue(
  value: unknown,
  depth: number,
  maxDepth: number,
  opts: RedactionOptions,
): unknown {
  if (typeof value === 'string') return redactText(value, opts);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= maxDepth) return DEPTH_LIMIT;
  // Checked before arrays and carriers: an own toJSON overrides how the
  // value serializes, whatever its shape.
  if (hasOwnToJSON(value)) return walkToJSON(value, depth, maxDepth, opts);
  if (Array.isArray(value)) {
    return value.map((item) => walkValue(item, depth + 1, maxDepth, opts));
  }
  if (value instanceof Error) return walkError(value, depth, maxDepth, opts);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return redactText(binaryToText(value), opts);
  }
  if (value instanceof Map) {
    return Array.from(value, ([key, child]) => [
      walkValue(key, depth + 1, maxDepth, opts),
      walkValue(child, depth + 1, maxDepth, opts),
    ]);
  }
  if (value instanceof Set) {
    return Array.from(value, (item) => walkValue(item, depth + 1, maxDepth, opts));
  }
  if (value instanceof Date) return value;
  return walkObject(value, depth, maxDepth, opts);
}

/**
 * Redact every string leaf of an array/object tree, including `Error`
 * messages/stacks/causes, Buffer/TypedArray bytes, and Map/Set entries
 * (Map becomes an array of `[key, value]` pairs, Set an array). An object
 * with an own `toJSON` member is replaced by its redacted serialized form so
 * the member cannot leak at `JSON.stringify`. Containers beyond `maxDepth`
 * (default 8) collapse to `[DEPTH_LIMIT]`; numbers, booleans, null and Dates
 * are preserved. `__proto__`, `constructor` and `prototype` keys are dropped
 * rather than copied (SEC-16).
 */
export function redactValue(value: unknown, opts: RedactionOptions = {}): unknown {
  return walkValue(value, 0, resolveMaxDepth(opts.maxDepth), opts);
}
