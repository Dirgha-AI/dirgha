/**
 * Persisted-memory content gate.
 *
 * Agent memory notes (`memory.ts` keyed/structured saves, `auto-memory.ts`
 * turn notes, `ledger.ts` events and digests) survive across sessions and are
 * loaded into a later system prompt. Secret/PII redaction is not enough: a
 * note that carries an injected instruction would be replayed as if the
 * agent had written it itself.
 *
 * This module reuses the shipped skill scanner (`scanSkillBody` with no
 * frontmatter metadata) as the single detection mechanism, so memory notes
 * and third-party `SKILL.md` bodies cannot drift apart. The gate is strict:
 * any non-`allow` verdict refuses the write. A refusal throws
 * {@link MemoryContentRefusedError} naming only the rule ids — never the note
 * text — so a secret carried alongside an injection is not echoed into logs.
 *
 * The same detector runs again on the read path
 * ({@link scanPersistedMemoryForRead}) because a note already on disk may
 * predate the write gate or have been edited out of band. Reads fail closed by
 * dropping the content and reporting rule ids only
 * ({@link reportMemoryRetrievalDrop}); they never echo the note either.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { scanSkillBody, type ScanResult } from "../security/skill-scanner.js";

/** Raised when persisted memory content trips the instruction scanner. */
export class MemoryContentRefusedError extends Error {
  /** Finding rule ids that caused the refusal (deduplicated, declaration order). */
  readonly rules: readonly string[];

  constructor(rules: readonly string[]) {
    super(`memory write refused: persisted-instruction pattern (${rules.join(", ")})`);
    this.name = "MemoryContentRefusedError";
    this.rules = rules;
  }
}

/**
 * Scan a memory note with the same detector the skill install gate uses.
 * Exposed for callers that need the full finding list rather than a verdict.
 */
export function scanPersistedMemory(text: string): ScanResult {
  return scanSkillBody(text);
}

/**
 * Throw unless the final, already-redacted text is safe to persist.
 *
 * Fail closed: a scanner exception propagates and the write does not happen.
 * Any `warn` verdict is refused too — a persisted note asking to disable
 * safety or take shell access is not a benign note.
 */
export function assertMemoryContentSafe(text: string): void {
  const result = scanPersistedMemory(text);
  if (result.verdict === "allow") return;
  throw new MemoryContentRefusedError(uniqueRules(result));
}

/** Read-time verdict for content already on disk. */
export interface MemoryReadScan {
  /** True when the content may be replayed into a prompt. */
  readonly allowed: boolean;
  /** Rule ids that tripped the scanner (deduplicated, declaration order). */
  readonly rules: readonly string[];
}

/**
 * Scan content read back from a persisted-memory file.
 *
 * The write gate cannot help with notes that predate it, were edited by hand
 * or were placed by another process, so the same scanner runs again on the
 * read path. Fail closed: a scanner exception is a refusal, not a pass.
 */
export function scanPersistedMemoryForRead(text: string): MemoryReadScan {
  let result: ScanResult;
  try {
    result = scanPersistedMemory(text);
  } catch {
    return { allowed: false, rules: ["scanner_error"] };
  }
  if (result.verdict === "allow") return { allowed: true, rules: [] };
  return { allowed: false, rules: uniqueRules(result) };
}

/**
 * Report a read-time drop on stderr. Rule ids and counts only: the note text
 * and any secret it carried are never echoed into logs.
 */
export function reportMemoryRetrievalDrop(
  surface: string,
  dropped: number,
  rules: readonly string[],
): void {
  const named = rules.length > 0 ? rules.join(", ") : "none";
  process.stderr.write(
    `[dirgha] memory retrieval: dropped ${dropped} poisoned item${dropped === 1 ? "" : "s"} from ${surface} (rules: ${named})\n`,
  );
}

/**
 * Gate one already-redacted operator-facing string for display. Returns the
 * text when the read scan allows it, or `null` after reporting the drop.
 * Callers must redact first, exactly like the automatic assembly paths.
 */
export function gatePersistedTextForRead(
  text: string,
  surface: string,
): string | null {
  const scan = scanPersistedMemoryForRead(text);
  if (scan.allowed) return text;
  reportMemoryRetrievalDrop(surface, 1, scan.rules);
  return null;
}

/** One persisted item that passed the read gate, with its final text. */
export interface MemoryRetrievalPass<T> {
  readonly item: T;
  readonly text: string;
}

/** Outcome of filtering persisted items through the read gate. */
export interface MemoryRetrievalFilter<T> {
  readonly kept: readonly MemoryRetrievalPass<T>[];
  readonly dropped: number;
  /** Rule ids behind the drops (deduplicated, declaration order). */
  readonly rules: readonly string[];
}

/**
 * Filter items read from persisted memory. `toText` must return the final
 * (already redacted) text for an item; items whose text does not earn an
 * `allow` verdict are dropped and their rule ids collected.
 */
export function filterPersistedMemoryForRead<T>(
  items: readonly T[],
  toText: (item: T) => string,
): MemoryRetrievalFilter<T> {
  const kept: MemoryRetrievalPass<T>[] = [];
  const rules: string[] = [];
  let dropped = 0;
  for (const item of items) {
    const text = toText(item);
    const scan = scanPersistedMemoryForRead(text);
    if (!scan.allowed) {
      dropped++;
      for (const rule of scan.rules) if (!rules.includes(rule)) rules.push(rule);
      continue;
    }
    kept.push({ item, text });
  }
  return { kept, dropped, rules };
}

function uniqueRules(result: ScanResult): string[] {
  const rules: string[] = [];
  for (const finding of result.findings) {
    if (!rules.includes(finding.rule)) rules.push(finding.rule);
  }
  return rules;
}
