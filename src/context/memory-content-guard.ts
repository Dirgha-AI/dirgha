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
  const rules: string[] = [];
  for (const finding of result.findings) {
    if (!rules.includes(finding.rule)) rules.push(finding.rule);
  }
  throw new MemoryContentRefusedError(rules);
}
