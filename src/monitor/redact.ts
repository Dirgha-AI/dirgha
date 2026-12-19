/**
 * Deterministic PII / secret redaction for monitor ingestion and artifacts.
 *
 * Every string that leaves the monitor pipeline passes through `redactText`
 * (directly or via `redactValue`). Redaction is placeholder-based so grouping
 * and fingerprinting still see stable structure (e.g. `user [REDACTED_EMAIL]
 * failed`) without retaining the original value.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { RedactionCounts } from "./types.js";

interface Rule {
  key: keyof RedactionCounts;
  pattern: RegExp;
  replacement: string | ((match: string, ...groups: string[]) => string);
}

const RULES: Rule[] = [
  {
    key: "authorization",
    // Authorization headers and query/form auth parameters. The header value
    // is replaced wholesale, scheme included, so no bearer/basic secret leaks.
    pattern:
      /\b(authorization"?\s*[:=]\s*)(["']?)(?:bearer\s+|basic\s+)?[^\s"',;]+/gi,
    replacement: (_match, ...groups: string[]) =>
      `${groups[0] ?? ""}${groups[1] ?? ""}[REDACTED_AUTHORIZATION]`,
  },
  {
    key: "bearer",
    pattern: /\b(bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi,
    replacement: "$1[REDACTED_TOKEN]",
  },
  {
    key: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  {
    key: "secret",
    // Well-known token prefixes and generic key/token/secret/password pairs.
    pattern:
      /\b(?:sk-(?:live-|test-|proj-)?[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{20,})\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    key: "secret",
    pattern:
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd)("?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    replacement: (_match, ...groups: string[]) => {
      const key = groups[0] ?? "";
      const sep = groups[1] ?? "";
      const raw = groups[2] ?? "";
      const quote = raw.startsWith('"') || raw.startsWith("'") ? raw[0] : "";
      return `${key}${sep}${quote}[REDACTED_SECRET]${quote}`;
    },
  },
  {
    key: "email",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: "[REDACTED_EMAIL]",
  },
  {
    key: "ssn",
    pattern: /\b\d{3}-\d{2}-\d{4}\b/g,
    replacement: "[REDACTED_ID]",
  },
  {
    key: "uuid",
    pattern:
      /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
    replacement: "[REDACTED_ID]",
  },
  {
    key: "ip",
    // IPv4 (with optional port) and bracketed/plain IPv6.
    pattern: /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g,
    replacement: "[REDACTED_IP]",
  },
  {
    key: "ip",
    // Full or compressed IPv6; requires >=3 colons (or "::") so HH:MM:SS
    // timestamps are not mistaken for addresses.
    pattern:
      /\b(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}\b|\b(?:[0-9a-fA-F]{1,4})?::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,6})?\b/g,
    replacement: "[REDACTED_IP]",
  },
  {
    key: "id",
    // Long numeric identifiers (account/order/trace ids, 9+ digits).
    pattern: /\b\d{9,}\b/g,
    replacement: "[REDACTED_ID]",
  },
];

export function emptyRedactionCounts(): RedactionCounts {
  return {};
}

function mergeCounts(into: RedactionCounts, from: RedactionCounts): void {
  for (const key of Object.keys(from) as Array<keyof RedactionCounts>) {
    const value = from[key];
    if (value) into[key] = (into[key] ?? 0) + value;
  }
}

export interface RedactResult {
  text: string;
  counts: RedactionCounts;
}

/**
 * Redact PII and secrets from a single string. Deterministic: same input and
 * rule ordering always yield the same placeholders.
 */
export function redactText(input: string): RedactResult {
  let text = input;
  const counts: RedactionCounts = {};
  for (const rule of RULES) {
    let hits = 0;
    if (typeof rule.replacement === "string") {
      const replacement = rule.replacement;
      text = text.replace(rule.pattern, (match, ...args) => {
        hits++;
        // Support $1/$2 backreferences in the replacement string.
        return replacement.replace(/\$(\d+)/g, (_m, n) => {
          const idx = Number.parseInt(String(n), 10) - 1;
          return String(args[idx] ?? "");
        });
      });
    } else {
      const fn = rule.replacement;
      text = text.replace(rule.pattern, (match, ...args) => {
        hits++;
        return fn(match, ...args.map((a) => String(a ?? "")));
      });
    }
    if (hits > 0) counts[rule.key] = (counts[rule.key] ?? 0) + hits;
  }
  return { text, counts };
}

const SENSITIVE_KEY =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|pwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|auth)$/i;

export interface RedactValueResult {
  value: unknown;
  counts: RedactionCounts;
}

/**
 * Recursively redact a JSON-like value. Keys are preserved (with sensitive
 * keys' values replaced wholesale) so structured fields stay debuggable.
 */
export function redactValue(input: unknown): RedactValueResult {
  const counts: RedactionCounts = {};
  const walk = (value: unknown, keyHint?: string): unknown => {
    if (typeof value === "string") {
      if (keyHint && SENSITIVE_KEY.test(keyHint)) {
        counts.authorization = (counts.authorization ?? 0) + 1;
        return "[REDACTED_SECRET]";
      }
      const res = redactText(value);
      mergeCounts(counts, res.counts);
      return res.text;
    }
    if (typeof value === "number" || typeof value === "boolean" || value === null) {
      if (typeof value === "number" && keyHint && SENSITIVE_KEY.test(keyHint)) {
        counts.authorization = (counts.authorization ?? 0) + 1;
        return "[REDACTED_SECRET]";
      }
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => walk(item, keyHint));
    }
    if (typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = walk(v, k);
      }
      return out;
    }
    return undefined;
  };
  const value = walk(input);
  return { value, counts };
}

export function truncate(text: string, max = 240): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Redacted, bounded sample for unparseable-line reporting. */
export function redactedSample(text: string, max = 160): string {
  const cleaned = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  return truncate(redactText(cleaned).text, max);
}
