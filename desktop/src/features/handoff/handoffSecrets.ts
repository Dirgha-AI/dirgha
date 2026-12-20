/**
 * Credential-shaped values are removed before a Session ever leaves the
 * machine, and the same scan is the last gate before a bundle is accepted.
 *
 * This is a recogniser, not a guarantee: it knows the shapes Dirgha's own
 * surfaces commonly see (provider keys, tokens, private keys, assignments) and
 * it fails closed on what it finds. Callers must still avoid putting secrets in
 * a Session; the handoff only refuses to carry them.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const REDACTED = "[redacted]";

interface SecretPattern {
  label: string;
  pattern: RegExp;
  /** Only the captured prefix is kept, so the field stays readable. */
  keepPrefix?: RegExp;
}

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    label: "a private key",
    pattern:
      /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  { label: "an API key", pattern: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{20,}\b/ },
  {
    label: "a GitHub token",
    pattern: /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/,
  },
  { label: "an access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "a Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: "a Google key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  {
    label: "a signed token",
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/,
  },
  {
    label: "a bearer token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i,
  },
  {
    label: "a credential in a URL",
    pattern: /\/\/[^/\s:@]+:[^/\s@]{6,}@/,
    keepPrefix: /^\/\/[^/\s:@]+:/,
  },
  {
    label: "a password or secret assignment",
    pattern:
      /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd)\b\s*[:=]\s*["']?[^\s"',;[\]]{8,}/i,
    keepPrefix:
      /^(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd)\b\s*[:=]\s*["']?/i,
  },
];

/** The kind of credential the text looks like, or null when it looks clean. */
export function findSecret(text: string): string | null {
  for (const candidate of SECRET_PATTERNS) {
    candidate.pattern.lastIndex = 0;
    if (candidate.pattern.test(text)) return candidate.label;
  }
  return null;
}

/** Replace credential-looking values with `[redacted]`; count the matches. */
export function redactSecrets(input: string): {
  text: string;
  count: number;
} {
  let text = input;
  let count = 0;
  for (const candidate of SECRET_PATTERNS) {
    const global = new RegExp(
      candidate.pattern.source,
      candidate.pattern.flags.includes("g")
        ? candidate.pattern.flags
        : `${candidate.pattern.flags}g`,
    );
    text = text.replace(global, (match) => {
      count += 1;
      const keep = candidate.keepPrefix?.exec(match)?.[0];
      return keep ? `${keep}${REDACTED}` : REDACTED;
    });
  }
  return { text, count };
}
