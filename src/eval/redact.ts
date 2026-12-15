// Licensed under the Apache License, Version 2.0.
/**
 * Secret redaction for eval artifacts, trajectories and reports.
 *
 * Every pattern runs against plain text; `redactValue` applies the same
 * text redaction to string leaves of arrays and plain objects.
 */

export interface RedactionOptions {
  patterns?: RegExp[];
  replacement?: string;
  maxDepth?: number;
}

const DEFAULT_REPLACEMENT = '[REDACTED]';
const DEFAULT_MAX_DEPTH = 8;
const DEPTH_LIMIT = '[DEPTH_LIMIT]';

/** `sk-` style API keys (OpenAI, Anthropic, project-scoped variants). */
const API_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
/** `Bearer <token>` authorization headers. */
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
/** AWS access key ids. */
const AWS_ACCESS_KEY_PATTERN = /\bAKIA[0-9A-Z]{16}\b/g;
/** PEM private key blocks (RSA, EC, OPENSSH, PKCS#8, encrypted). */
const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
/** `KEY|TOKEN|SECRET|PASSWORD` assignments, quoted or bare. */
const ASSIGNMENT_PATTERN =
  /(["']?)([A-Za-z0-9_.-]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Za-z0-9_.-]*)\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi;

type Replacer = (substring: string, ...args: string[]) => string;

interface DefaultRule {
  pattern: RegExp;
  replacer: (replacement: string) => Replacer;
}

const plainReplacer = (replacement: string): Replacer => () => replacement;

const DEFAULT_RULES: readonly DefaultRule[] = [
  { pattern: PEM_PRIVATE_KEY_PATTERN, replacer: plainReplacer },
  { pattern: API_KEY_PATTERN, replacer: plainReplacer },
  {
    pattern: BEARER_PATTERN,
    replacer: (replacement) => (_match: string, scheme: string) => `${scheme}${replacement}`,
  },
  { pattern: AWS_ACCESS_KEY_PATTERN, replacer: plainReplacer },
  {
    pattern: ASSIGNMENT_PATTERN,
    replacer: (replacement) => (_match: string, quote: string, name: string, separator: string) =>
      `${quote}${name}${quote}${separator}${replacement}`,
  },
];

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
  return DEFAULT_RULES.reduce(
    (result, rule) => applyPattern(result, rule.pattern, rule.replacer(replacement)),
    text,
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
 * Redact every string leaf of an array/plain-object tree. Containers beyond
 * `maxDepth` (default 8) collapse to `[DEPTH_LIMIT]`; numbers, booleans, null
 * and non-plain objects are preserved as-is.
 */
export function redactValue(value: unknown, opts: RedactionOptions = {}): unknown {
  return walkValue(value, 0, resolveMaxDepth(opts.maxDepth), opts);
}

function walkValue(value: unknown, depth: number, maxDepth: number, opts: RedactionOptions): unknown {
  if (typeof value === 'string') return redactText(value, opts);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= maxDepth) return DEPTH_LIMIT;
  if (Array.isArray(value)) {
    return value.map((item) => walkValue(item, depth + 1, maxDepth, opts));
  }
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      result[key] = walkValue(child, depth + 1, maxDepth, opts);
    }
    return result;
  }
  return value;
}
