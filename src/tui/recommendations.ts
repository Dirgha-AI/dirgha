/**
 * Next-step recommendation cards.
 *
 * After a turn ends the TUI offers a short list of likely follow-ups
 * ("run tests", "review the diff", "commit"). The list is computed by a
 * pure function over the turn's transcript — never by a live model call —
 * so it is deterministic, offline, cheap, and fully testable.
 *
 * `deriveTurnFacts` reduces a list of kernel `Message`s to the handful of
 * facts the rules need; `recommendNextSteps` turns those facts into cards.
 * Both are pure: same input, same output, no clock, no randomness.
 */

import type { Message, ContentPart } from "../kernel/types.js";

export interface TurnToolCall {
  name: string;
  isError: boolean;
}

export interface TurnFacts {
  toolCalls: TurnToolCall[];
  /** Files written/edited during the turn (tool input paths). */
  filesTouched: string[];
  testsRun: boolean;
  testsFailed: boolean;
  committed: boolean;
  assistantText: string;
}

export interface Recommendation {
  /** Stable id: deterministic across runs and safe as a React key. */
  id: string;
  label: string;
  /** Prompt placed in the input box when the card is selected. */
  prompt: string;
  /** Why this card was suggested (shown dimmed). */
  reason: string;
}

const TEST_COMMAND_RE = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test|\bvitest\b|\bjest\b|\bpytest\b|\bcargo\s+test\b|\bgo\s+test\b|\btsc\b/;
const COMMIT_COMMAND_RE = /\bgit\s+commit\b/;
const WRITE_TOOLS = new Set(["fs_write", "fs_edit", "transactional_write"]);

function pathOf(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;
  for (const key of ["file_path", "path", "file"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function commandOf(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const command = (input as Record<string, unknown>)["command"];
  return typeof command === "string" ? command : null;
}

/**
 * Reduce one turn's messages (user prompt, assistant tool calls, tool
 * results) to the facts the recommendation rules read.
 */
export function deriveTurnFacts(messages: readonly Message[]): TurnFacts {
  const callsById = new Map<string, string>();
  const toolCalls: TurnToolCall[] = [];
  const files = new Set<string>();
  let testsRun = false;
  let testsFailed = false;
  let committed = false;
  const assistantChunks: string[] = [];

  for (const message of messages) {
    const parts: readonly ContentPart[] =
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : message.content;

    if (message.role === "assistant") {
      for (const part of parts) {
        if (part.type === "text") assistantChunks.push(part.text);
        if (part.type !== "tool_use") continue;
        callsById.set(part.id, part.name);
        const command = commandOf(part.input);
        if (part.name === "shell" && command !== null && TEST_COMMAND_RE.test(command)) {
          testsRun = true;
        }
        if (part.name === "git" && command !== null && COMMIT_COMMAND_RE.test(command)) {
          committed = true;
        }
        const path = pathOf(part.input);
        if (path !== null && WRITE_TOOLS.has(part.name)) files.add(path);
      }
      continue;
    }

    if (message.role === "tool" || message.role === "user") {
      for (const part of parts) {
        if (part.type !== "tool_result") continue;
        const name = callsById.get(part.toolUseId) ?? "unknown";
        const isError = part.isError === true;
        toolCalls.push({ name, isError });
        if (isError) {
          // A failed shell call during a test run is a failed test run.
          if (name === "shell" && testsRun) testsFailed = true;
        } else if (name === "shell" && TEST_COMMAND_RE.test(part.content)) {
          testsRun = true;
        }
      }
    }
  }

  return {
    toolCalls,
    filesTouched: [...files],
    testsRun,
    testsFailed,
    committed,
    assistantText: assistantChunks.join("\n").trim(),
  };
}

const MAX_RECOMMENDATIONS = 3;

/**
 * Deterministic rules, highest priority first, capped at three cards.
 * Every branch depends only on `facts`.
 */
export function recommendNextSteps(facts: TurnFacts): Recommendation[] {
  const out: Recommendation[] = [];
  const add = (rec: Recommendation): void => {
    if (out.length >= MAX_RECOMMENDATIONS) return;
    if (out.some((r) => r.id === rec.id)) return;
    out.push(rec);
  };

  const failedTool = [...facts.toolCalls].reverse().find((c) => c.isError);
  const changed = facts.filesTouched.length > 0;

  if (facts.testsFailed) {
    add({
      id: "fix-tests",
      label: "Fix the failing tests",
      prompt: "The tests are failing. Diagnose the failures and fix them.",
      reason: "a test command failed this turn",
    });
  } else if (facts.testsRun && changed && !facts.committed) {
    add({
      id: "commit",
      label: "Commit the changes",
      prompt: "Commit the changes with a clear message.",
      reason: "tests pass and files changed",
    });
  }

  if (failedTool) {
    add({
      id: "inspect-error",
      label: `Inspect the ${failedTool.name} error`,
      prompt: `The last ${failedTool.name} call failed. Explain why and propose a fix.`,
      reason: "a tool call returned an error",
    });
  }

  if (changed && !facts.testsRun) {
    add({
      id: "run-tests",
      label: "Run the tests",
      prompt: "Run the test suite and fix any failures.",
      reason: "files changed without a test run",
    });
  }

  if (changed && !facts.committed) {
    add({
      id: "review-diff",
      label: "Review the diff",
      prompt: "Review the current diff for bugs, edge cases and style issues.",
      reason: "uncommitted edits in this turn",
    });
  }

  if (facts.committed) {
    add({
      id: "summarize",
      label: "Summarize the changes",
      prompt: "Summarize what changed and why.",
      reason: "a commit was created",
    });
  }

  if (out.length === 0 && facts.assistantText.length > 0) {
    add({
      id: "continue",
      label: "Continue",
      prompt: "Continue with the next step.",
      reason: "the turn produced a response",
    });
  }

  return out;
}

/** Plain-text lines for the card list (also used by tests and docs). */
export function formatRecommendationLines(
  recs: readonly Recommendation[],
  selectedIndex = 0,
): string[] {
  return recs.map((rec, i) => {
    const marker = i === selectedIndex ? "▸" : " ";
    return `${marker} ${i + 1}. ${rec.label} — ${rec.reason}`;
  });
}
