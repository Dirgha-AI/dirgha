/**
 * Secret redaction for computer-use event logs.
 *
 * Engine events carry free-form text (typed input, page titles, command
 * lines). Before any surface stores or renders them, credential-shaped
 * values are replaced with `[REDACTED]`. Patterns are deliberately narrow
 * so ordinary prose is not mangled, and redaction is idempotent so adapters
 * may redact at the boundary and surfaces may redact again defensively.
 */

import type { TaskEvent } from "./contract.js";

const REDACTED = "[REDACTED]";

const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // PEM private key blocks (span newlines, non-greedy).
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    `${REDACTED} PRIVATE KEY`,
  ],
  // URL userinfo: scheme://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
  // Bearer / Basic auth tokens.
  [/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`],
  // JSON Web Tokens (three base64url segments).
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED],
  // Common provider token prefixes.
  [/\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED],
  // key=value / key: value assignments for credential-named fields.
  [
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)\b(\s*[:=]\s*)(["']?)([^\s"',;]{4,})\3/gi,
    `$1$2$3${REDACTED}$3`,
  ],
];

export function redactText(input: string): string {
  let output = input;
  for (const [pattern, replacement] of PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

/** Return a copy of the event with message and approval text redacted. */
export function redactTaskEvent(event: TaskEvent): TaskEvent {
  const approval = event.approval
    ? {
        ...event.approval,
        action: redactText(event.approval.action),
        summary: redactText(event.approval.summary),
      }
    : null;
  return {
    ...event,
    message: redactText(event.message),
    approval,
  };
}

export function redactTaskEvents(events: readonly TaskEvent[]): TaskEvent[] {
  return events.map(redactTaskEvent);
}
