/**
 * POSIX semantic exit-code interpretation for the shell tool.
 *
 * Some POSIX utilities use exit status 1 to report a result rather than a
 * failure: grep/rg with no matches, find with inaccessible directories, diff
 * with differing files, and test/[ with a false condition. Treating those as
 * tool errors causes false failures and retry loops. Exit status >= 2 for
 * those commands stays an error, and every command outside the table —
 * package managers and test runners included — keeps non-zero as a failure so
 * real failures are never washed away.
 *
 * Only the final segment of a composite command decides the interpretation,
 * matching the shell's pipeline exit status. The splitter is quote- and
 * escape-aware and is a heuristic for interpretation only, never a security
 * boundary.
 */

import { constants as osConstants } from "node:os";

export interface ExitCodeInterpretation {
  isError: boolean;
  /** Human-readable meaning when the exit code is a semantic result. */
  message?: string;
}

const SEMANTIC_EXIT_CODES = new Map<string, { code: number; message: string }>([
  ["grep", { code: 1, message: "No matches found" }],
  ["rg", { code: 1, message: "No matches found" }],
  ["find", { code: 1, message: "Some directories were inaccessible" }],
  ["diff", { code: 1, message: "Files differ" }],
  ["test", { code: 1, message: "Condition is false" }],
  ["[", { code: 1, message: "Condition is false" }],
]);

const COMMAND_SEPARATORS = new Set([";", "|", "&", "\n"]);

/**
 * Split a composite command into segments on &&, ||, ;, | and newlines.
 * Quoted text and backslash escapes are kept intact, and redirection
 * operators consume their target so a filename is never read as a command.
 */
export function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;

  for (let i = 0; i < command.length; i++) {
    const char = command[i] as string;

    if (char === "\\") {
      const next = command[i + 1];
      current += next === undefined ? char : char + next;
      i += next === undefined ? 0 : 1;
      continue;
    }
    if (quote) {
      current += char;
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }

    if (char === ">" || char === "<") {
      i++;
      const operatorSuffix = command[i];
      if (operatorSuffix === ">" || operatorSuffix === "<" || operatorSuffix === "&") i++;
      while (i < command.length && (command[i] === " " || command[i] === "\t" || command[i] === "\r")) i++;
      const targetQuote = command[i];
      if (targetQuote === '"' || targetQuote === "'") {
        i++;
        while (i < command.length && command[i] !== targetQuote) i++;
      } else {
        while (i + 1 < command.length) {
          const next = command[i + 1] as string;
          if (COMMAND_SEPARATORS.has(next) || /\s/.test(next)) break;
          i++;
        }
      }
      continue;
    }

    if (COMMAND_SEPARATORS.has(char)) {
      segments.push(current);
      current = "";
      while (i + 1 < command.length && COMMAND_SEPARATORS.has(command[i + 1] as string)) i++;
      continue;
    }

    current += char;
  }

  segments.push(current);
  return segments.map((segment) => segment.trim()).filter((segment) => segment.length > 0);
}

/**
 * Interpret a shell exit code for a command. Exit 0 is always success. For
 * the semantic table, exit 1 is a result (not an error); exit >= 2 stays an
 * error. Commands outside the table keep every non-zero code as an error.
 */
export function interpretExitCode(command: string, exitCode: number): ExitCodeInterpretation {
  if (exitCode === 0) return { isError: false };
  const lastSegment = splitCommandSegments(command).at(-1);
  const baseCommand = lastSegment ? lastSegment.split(/\s+/)[0] : undefined;
  const semantic = baseCommand ? SEMANTIC_EXIT_CODES.get(baseCommand) : undefined;
  if (semantic && exitCode === semantic.code) {
    return { isError: false, message: semantic.message };
  }
  return { isError: true, message: `Command failed with exit code ${exitCode}` };
}

/**
 * Map a terminating signal to the shell convention (128 + signal number).
 * Returns undefined when the signal is unknown.
 */
export function exitCodeFromSignal(signal: NodeJS.Signals | null | undefined): number | undefined {
  if (!signal) return undefined;
  const number = (osConstants.signals as Record<string, number | undefined>)[signal];
  return typeof number === "number" ? 128 + number : undefined;
}
