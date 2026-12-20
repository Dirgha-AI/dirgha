/**
 * Shared helper for CLI evidence suites.
 *
 * Every evidence test writes a reviewable artifact under
 * docs/validation/evidence/cli/ so a reviewer can inspect the captured
 * frames/measurements without a terminal. The path is resolved from this
 * file, not the process cwd, so the artifact lands in the repo no matter
 * where vitest was invoked from.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..", "..", "..");
export const EVIDENCE_DIR = resolve(REPO_ROOT, "docs", "validation", "evidence", "cli");

export function writeEvidence(name: string, data: unknown): string {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const path = resolve(EVIDENCE_DIR, name);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return path;
}

export function writeEvidenceText(name: string, text: string): string {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const path = resolve(EVIDENCE_DIR, name);
  writeFileSync(path, text.endsWith("\n") ? text : `${text}\n`, "utf8");
  return path;
}

/** Deterministic clock: every read returns the current value; advance() moves it. */
export function createFakeClock(start = 0): {
  now(): number;
  advance(ms: number): number;
  set(ms: number): void;
} {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
      return current;
    },
    set(ms) {
      current = ms;
    },
  };
}
