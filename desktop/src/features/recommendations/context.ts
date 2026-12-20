/**
 * What a finished Turn leaves behind, read from the transcript the desktop
 * already holds. Pure functions only: no model calls, no file reads, no clock.
 */

import type { Item, Turn } from "../../generated/app-server";
import { isWarning } from "../execution/itemPresentation";
import { itemActivity } from "../thread/conversationModel";
import type { RecommendationContext } from "./types";

const TERMINAL_STATUSES = new Set<Turn["status"]>([
  "completed",
  "failed",
  "interrupted",
]);

/** Paths longer than this are not file paths a person wrote. */
const MAX_PATH_LENGTH = 400;
/** Enough to describe a Turn's scope; more does not fit on cards. */
const MAX_CHANGED_FILES = 6;
/** Enough of the instruction to recognize it, not enough to copy a document. */
const MAX_INSTRUCTION_LENGTH = 400;

function pathValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return null;
  if (trimmed.includes("\n")) return null;
  return trimmed;
}

function stringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * The last Turn in a Thread, if it finished. Cards belong to the newest
 * answer: an older Turn's follow-ups would be answering a question the reader
 * has moved past.
 */
export function latestFinishedTurn(turns: readonly Turn[]): Turn | null {
  let latest: Turn | null = null;
  for (const turn of turns) {
    if (!latest || turn.ordinal > latest.ordinal) latest = turn;
  }
  if (!latest || !TERMINAL_STATUSES.has(latest.status)) return null;
  return latest;
}

/** Whether any Turn in a Thread is still at work. */
export function hasActiveTurn(turns: readonly Turn[]): boolean {
  return turns.some(
    (turn) =>
      turn.status === "queued" ||
      turn.status === "running" ||
      turn.status === "waiting_approval",
  );
}

/**
 * Paths an item names, if any. Tool items carry the argument summary as their
 * activity subject (`describe_tool_activity` in the app server), and change
 * items carry the same shape.
 */
function changedPath(item: Item): string | null {
  const activity = itemActivity(item);
  const isChange = item.kind === "file_change" || item.kind === "diff";
  if (isChange) {
    return (
      pathValue(item.payload.path) ??
      pathValue(item.payload.filePath) ??
      pathValue(activity?.subject)
    );
  }
  if (activity?.kind === "edit") return pathValue(activity.subject);
  return pathValue(item.payload.path) ?? pathValue(item.payload.filePath);
}

function commandOf(item: Item): string | null {
  return (
    stringValue(itemActivity(item)?.subject) ??
    stringValue(item.payload.detail) ??
    stringValue(item.payload.command)
  );
}

function testOutcomeOf(item: Item): "passed" | "failed" | null {
  if (item.kind !== "test_result") return null;
  if (item.status === "failed" || item.status === "declined") return "failed";
  if (item.status === "completed") return "passed";
  return null;
}

/** The context of one finished Turn, from that Turn's own items. */
export function buildRecommendationContext(
  turn: Turn,
  items: readonly Item[],
): RecommendationContext {
  const own = items
    .filter((item) => item.turnId === turn.id)
    .sort((left, right) => left.ordinal - right.ordinal);

  const changedFiles: string[] = [];
  let hasDiff = false;
  let lastCommand: string | null = null;
  let testOutcome: "passed" | "failed" | null = null;
  let failed = turn.status === "failed";

  for (const item of own) {
    if (item.kind === "diff") hasDiff = true;
    if (item.kind === "command_execution") {
      lastCommand = commandOf(item) ?? lastCommand;
    }
    if (item.kind === "error" && !isWarning(item)) failed = true;
    testOutcome = testOutcomeOf(item) ?? testOutcome;
    const path = changedPath(item);
    if (path && !changedFiles.includes(path)) changedFiles.push(path);
  }

  return {
    turnId: turn.id,
    status:
      turn.status === "failed"
        ? "failed"
        : turn.status === "interrupted"
          ? "interrupted"
          : "completed",
    instruction: turn.prompt.trim().slice(0, MAX_INSTRUCTION_LENGTH),
    changedFiles: changedFiles.slice(0, MAX_CHANGED_FILES),
    hasDiff,
    lastCommand,
    testOutcome,
    failed,
  };
}

/** A stable identity for a context, so equal transcripts generate once. */
export function recommendationContextKey(
  context: RecommendationContext | null,
): string | null {
  return context ? JSON.stringify(context) : null;
}
