// Licensed under the Apache License, Version 2.0.

/**
 * Memory write policy: opt-in writes with secret and PII redaction.
 *
 * Before this module every memory write path (`/memory add`, `dirgha memory
 * add`, keyed store saves) wrote straight to `~/.dirgha/memory` with no gate
 * and no scrubbing. Writes are now off unless explicitly enabled with
 * `memory.writes: true` in config or `DIRGHA_MEMORY_WRITES=1`; when enabled,
 * values pass through secret redaction plus PII patterns before touching disk.
 * `DIRGHA_MEMORY_REDACT=0` or `memory.redact: false` disables scrubbing for
 * callers that explicitly opt out.
 */

import { redactText } from '../eval/redact.js';

export interface MemoryPolicyConfig {
  writes?: boolean;
  redact?: boolean;
}

export interface MemoryPolicy {
  /** Whether memory writes (upsert/save/delete/remove) are allowed. */
  writes: boolean;
  /** Whether secret/PII scrubbing runs on write. Defaults to true. */
  redact: boolean;
}

export const DEFAULT_MEMORY_POLICY: Readonly<MemoryPolicy> = Object.freeze({
  writes: false,
  redact: true,
});

export const MEMORY_WRITES_ENV = 'DIRGHA_MEMORY_WRITES';
export const MEMORY_REDACT_ENV = 'DIRGHA_MEMORY_REDACT';
export const MEMORY_REDACTION = '[REDACTED]';

/** Named error raised when a write is attempted while writes are disabled. */
export class MemoryWriteBlockedError extends Error {
  constructor(
    message = `memory writes are disabled; opt in with memory.writes=true or ${MEMORY_WRITES_ENV}=1`,
  ) {
    super(message);
    this.name = 'MemoryWriteBlockedError';
  }
}

/** PII patterns applied after secret redaction. Order matters: longer ids first. */
export const MEMORY_PII_PATTERNS: readonly RegExp[] = [
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, // email
  /\b\d{3}-\d{2}-\d{4}\b/g, // SSN
  /\b(?:\d[ -]?){13,19}\b/g, // payment card number
  /\b\d{4}[\s-]\d{4}[\s-]\d{4}\b/g, // 12-digit national id (grouped)
  /(?<!\w)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?!\w)/g, // phone
];

function parseFlag(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

/**
 * Resolve the effective memory policy. Precedence: environment variable,
 * then config (`memory.writes` / `memory.redact`), then defaults (writes off,
 * redaction on).
 */
export function resolveMemoryPolicy(input: {
  config?: { memory?: MemoryPolicyConfig };
  env?: Record<string, string | undefined>;
} = {}): MemoryPolicy {
  const env = input.env ?? process.env;
  const config = input.config?.memory;
  const envWrites = parseFlag(env[MEMORY_WRITES_ENV]);
  const envRedact = parseFlag(env[MEMORY_REDACT_ENV]);
  return {
    writes: envWrites ?? config?.writes === true,
    redact: envRedact ?? config?.redact !== false,
  };
}

/** Throw {@link MemoryWriteBlockedError} unless writes are enabled. */
export function assertMemoryWritesAllowed(policy: MemoryPolicy): void {
  if (!policy.writes) throw new MemoryWriteBlockedError();
}

/**
 * Scrub secrets and PII from memory text. Secrets use the shared eval
 * redactor; PII patterns cover email, SSN, card-like numbers, grouped
 * national ids and phone numbers.
 */
export function redactMemoryText(text: string, replacement = MEMORY_REDACTION): string {
  let result = redactText(text, { replacement });
  for (const pattern of MEMORY_PII_PATTERNS) {
    const global = new RegExp(pattern.source, pattern.flags);
    result = result.replace(global, replacement);
  }
  return result;
}
