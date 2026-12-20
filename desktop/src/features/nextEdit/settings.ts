/**
 * Shared editor-assist preference for next-edit suggestions.
 *
 * The toggle is the same `editor.inlineCompletions.enabled` flag that opts
 * inline ghost text in/out, so one setting covers both editor assist modes.
 * It is read defensively from the settings snapshot and never from
 * localStorage.
 */

import type { JsonObject } from "../../generated/app-server";
import type { NextEditSettings } from "./types";

const MIN_BUDGET_MS = 100;
const MAX_BUDGET_MS = 5_000;

export const DEFAULT_NEXT_EDIT_SETTINGS: NextEditSettings = {
  enabled: false,
  latencyBudgetMs: 800,
};

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function boundedNumber(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

export function readNextEditSettings(
  settings: unknown,
): NextEditSettings {
  const editor = record(record(settings).editor);
  const inline = record(editor.inlineCompletions);
  return {
    enabled: inline.enabled === true,
    latencyBudgetMs: boundedNumber(
      inline.latencyBudgetMs,
      DEFAULT_NEXT_EDIT_SETTINGS.latencyBudgetMs,
      MIN_BUDGET_MS,
      MAX_BUDGET_MS,
    ),
  };
}

/** Patch shape shared with the ghost-text opt-in toggle. */
export function nextEditPreferencePatch(enabled: boolean): JsonObject {
  return { editor: { inlineCompletions: { enabled } } };
}
