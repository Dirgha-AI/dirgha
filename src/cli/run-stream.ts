/**
 * Headless `dirgha run` stream contract: versioned event types, a runtime
 * validator, and JSONL encode/parse helpers.
 *
 * Every `stream-json` line is one JSON object:
 *
 *   { "v": 1, "seq": 0, "ts": "<ISO-8601>", "type": "<event>", "data": { … } }
 *
 * `seq` is a monotonically increasing integer starting at 0. `type` is one
 * of the stable event names below. `data` is validated per event type; an
 * event that fails validation is never written (the writer throws instead,
 * so a malformed stream fails closed).
 */

import type { StopReason, UsageTotal } from "../kernel/types.js";

export const RUN_STREAM_VERSION = 1 as const;

export type RunStatus = "ok" | "error" | "max_turns" | "interrupted" | "hook_blocked";
export type RunStopReason = StopReason | "interrupted" | "timeout" | "hook_blocked";
export type RunOutputFormat = "text" | "json" | "stream-json";

export type RunStreamEventType =
  | "run_start"
  | "agent_start"
  | "turn_start"
  | "text_delta"
  | "text_end"
  | "thinking_delta"
  | "tool_start"
  | "tool_end"
  | "usage"
  | "turn_end"
  | "error"
  | "run_end";

export interface RunStreamEventMap {
  run_start: {
    sessionId: string;
    model: string;
    cwd: string;
    mode: string;
    maxTurns: number;
  };
  agent_start: { sessionId: string; model: string };
  turn_start: { turnId: string; turnIndex: number };
  text_delta: { delta: string };
  text_end: Record<string, never>;
  thinking_delta: { delta: string };
  tool_start: { id: string; name: string; input: unknown };
  tool_end: {
    id: string;
    output: string;
    isError: boolean;
    durationMs: number;
  };
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number };
  turn_end: { turnId: string; stopReason: StopReason };
  error: { message: string; reason?: string };
  run_end: {
    sessionId: string;
    model: string;
    status: RunStatus;
    stopReason: RunStopReason;
    turns: number;
    usage: UsageTotal;
    exitCode: number;
    text?: string;
  };
}

export type RunStreamEvent = {
  [K in RunStreamEventType]: {
    v: typeof RUN_STREAM_VERSION;
    seq: number;
    ts: string;
    type: K;
    data: RunStreamEventMap[K];
  };
}[RunStreamEventType];

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

const STOP_REASONS: ReadonlySet<string> = new Set([
  "end_turn",
  "tool_use",
  "max_turns",
  "max_tokens",
  "stop_sequence",
  "error",
  "aborted",
  "budget",
  "interrupted",
  "timeout",
  "hook_blocked",
  "loop",
]);
const RUN_STOP_REASONS: ReadonlySet<string> = new Set(STOP_REASONS);
const RUN_STATUSES: ReadonlySet<string> = new Set([
  "ok",
  "error",
  "max_turns",
  "interrupted",
  "hook_blocked",
]);
const EVENT_TYPES: ReadonlySet<string> = new Set<RunStreamEventType>([
  "run_start",
  "agent_start",
  "turn_start",
  "text_delta",
  "text_end",
  "thinking_delta",
  "tool_start",
  "tool_end",
  "usage",
  "turn_end",
  "error",
  "run_end",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function checkUsage(
  value: unknown,
  path: string,
  errors: string[],
): void {
  if (!isRecord(value)) {
    errors.push(`${path} must be an object`);
    return;
  }
  for (const key of ["inputTokens", "outputTokens", "cachedTokens", "costUsd"]) {
    if (!isNumber(value[key])) {
      errors.push(`${path}.${key} must be a finite number`);
    }
  }
}

function checkData(
  type: string,
  data: unknown,
  errors: string[],
): void {
  if (!isRecord(data)) {
    errors.push("data must be an object");
    return;
  }
  switch (type) {
    case "run_start":
      for (const key of ["sessionId", "model", "cwd", "mode"]) {
        if (!isString(data[key])) errors.push(`data.${key} must be a string`);
      }
      if (!isNonNegativeInt(data.maxTurns) || (data.maxTurns as number) < 1) {
        errors.push("data.maxTurns must be a positive integer");
      }
      break;
    case "agent_start":
      if (!isString(data.sessionId)) errors.push("data.sessionId must be a string");
      if (!isString(data.model)) errors.push("data.model must be a string");
      break;
    case "turn_start":
      if (!isString(data.turnId)) errors.push("data.turnId must be a string");
      if (!isNonNegativeInt(data.turnIndex)) {
        errors.push("data.turnIndex must be a non-negative integer");
      }
      break;
    case "text_delta":
      if (!isString(data.delta)) errors.push("data.delta must be a string");
      break;
    case "text_end":
      if (Object.keys(data).length > 0) {
        errors.push("data must be an empty object");
      }
      break;
    case "thinking_delta":
      if (!isString(data.delta)) errors.push("data.delta must be a string");
      break;
    case "tool_start":
      if (!isString(data.id)) errors.push("data.id must be a string");
      if (!isString(data.name)) errors.push("data.name must be a string");
      if (!("input" in data)) errors.push("data.input is required");
      break;
    case "tool_end":
      if (!isString(data.id)) errors.push("data.id must be a string");
      if (!isString(data.output)) errors.push("data.output must be a string");
      if (!isBoolean(data.isError)) errors.push("data.isError must be a boolean");
      if (!isNumber(data.durationMs) || (data.durationMs as number) < 0) {
        errors.push("data.durationMs must be a non-negative number");
      }
      break;
    case "usage":
      for (const key of ["inputTokens", "outputTokens", "cachedTokens"]) {
        if (!isNumber(data[key])) errors.push(`data.${key} must be a finite number`);
      }
      break;
    case "turn_end":
      if (!isString(data.turnId)) errors.push("data.turnId must be a string");
      if (!isString(data.stopReason) || !STOP_REASONS.has(data.stopReason)) {
        errors.push("data.stopReason must be a known stop reason");
      }
      break;
    case "error":
      if (!isString(data.message)) errors.push("data.message must be a string");
      if (data.reason !== undefined && !isString(data.reason)) {
        errors.push("data.reason must be a string when present");
      }
      break;
    case "run_end":
      if (!isString(data.sessionId)) errors.push("data.sessionId must be a string");
      if (!isString(data.model)) errors.push("data.model must be a string");
      if (!isString(data.status) || !RUN_STATUSES.has(data.status)) {
        errors.push("data.status must be ok|error|max_turns|interrupted|hook_blocked");
      }
      if (
        !isString(data.stopReason) ||
        !RUN_STOP_REASONS.has(data.stopReason)
      ) {
        errors.push("data.stopReason must be a known stop reason");
      }
      if (!isNonNegativeInt(data.turns)) {
        errors.push("data.turns must be a non-negative integer");
      }
      checkUsage(data.usage, "data.usage", errors);
      if (typeof data.exitCode !== "number" || !Number.isInteger(data.exitCode)) {
        errors.push("data.exitCode must be an integer");
      }
      if (data.text !== undefined && !isString(data.text)) {
        errors.push("data.text must be a string when present");
      }
      break;
    default:
      errors.push(`unknown event type "${type}"`);
  }
}

/** Validate an arbitrary value as a `RunStreamEvent`. */
export function validateRunStreamEvent(
  value: unknown,
): ValidationResult<RunStreamEvent> {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { ok: false, errors: ["event must be an object"] };
  }
  if (value.v !== RUN_STREAM_VERSION) {
    errors.push(`v must be ${RUN_STREAM_VERSION}`);
  }
  if (!isNonNegativeInt(value.seq)) {
    errors.push("seq must be a non-negative integer");
  }
  if (!isString(value.ts) || Number.isNaN(Date.parse(value.ts))) {
    errors.push("ts must be an ISO-8601 timestamp");
  }
  if (!isString(value.type) || !EVENT_TYPES.has(value.type)) {
    errors.push(`type must be one of ${[...EVENT_TYPES].join(", ")}`);
  } else {
    checkData(value.type, value.data, errors);
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: value as unknown as RunStreamEvent };
}

/** Validate + serialize one JSONL line. Throws on invalid event (fail closed). */
export function encodeRunStreamEvent(event: unknown): string {
  const checked = validateRunStreamEvent(event);
  if (!checked.ok) {
    throw new Error(`invalid run stream event: ${checked.errors.join("; ")}`);
  }
  return `${JSON.stringify(checked.value)}\n`;
}

/** Parse and validate one JSONL line from a `stream-json` consumer. */
export function parseRunStreamLine(line: string): ValidationResult<RunStreamEvent> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (e) {
    return {
      ok: false,
      errors: [`invalid JSON: ${e instanceof Error ? e.message : String(e)}`],
    };
  }
  return validateRunStreamEvent(parsed);
}

export interface RunResultError {
  code: string;
  message: string;
}

export interface RunResultDocument {
  v: typeof RUN_STREAM_VERSION;
  ok: boolean;
  sessionId: string;
  model: string;
  status: RunStatus;
  stopReason: RunStopReason;
  turns: number;
  usage: UsageTotal;
  text: string;
  error?: RunResultError;
}

/** Validate the single-document output of `--output-format json`. */
export function validateRunResultDocument(
  value: unknown,
): ValidationResult<RunResultDocument> {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { ok: false, errors: ["result must be an object"] };
  }
  if (value.v !== RUN_STREAM_VERSION) errors.push(`v must be ${RUN_STREAM_VERSION}`);
  if (!isBoolean(value.ok)) errors.push("ok must be a boolean");
  if (!isString(value.sessionId)) errors.push("sessionId must be a string");
  if (!isString(value.model)) errors.push("model must be a string");
  if (!isString(value.status) || !RUN_STATUSES.has(value.status)) {
    errors.push("status must be ok|error|max_turns|hook_blocked");
  }
  if (!isString(value.stopReason) || !RUN_STOP_REASONS.has(value.stopReason)) {
    errors.push("stopReason must be a known stop reason");
  }
  if (!isNonNegativeInt(value.turns)) {
    errors.push("turns must be a non-negative integer");
  }
  checkUsage(value.usage, "usage", errors);
  if (!isString(value.text)) errors.push("text must be a string");
  if (value.ok === false) {
    if (!isRecord(value.error)) {
      errors.push("error is required when ok is false");
    } else {
      if (!isString(value.error.code)) errors.push("error.code must be a string");
      if (!isString(value.error.message)) {
        errors.push("error.message must be a string");
      }
    }
  } else if (value.error !== undefined) {
    errors.push("error must be omitted when ok is true");
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: value as unknown as RunResultDocument };
}

/**
 * JSON Schema (draft 2020-12) for the JSONL event envelope. The runtime
 * validator above is authoritative; this document is exported for external
 * consumers and documentation.
 */
export const RUN_STREAM_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://dirgha.ai/schemas/run-stream-v1.json",
  title: "Dirgha run stream event v1",
  type: "object",
  additionalProperties: false,
  required: ["v", "seq", "ts", "type", "data"],
  properties: {
    v: { const: RUN_STREAM_VERSION },
    seq: { type: "integer", minimum: 0 },
    ts: { type: "string", format: "date-time" },
    type: { type: "string", enum: [...EVENT_TYPES] },
    data: { type: "object" },
  },
} as const;
