/**
 * Import side of the handoff contract: read one JSON document, prove it is the
 * version this Desktop knows, and rebuild only the supported fields.
 *
 * Every failure is a named `HandoffError`; nothing is applied partially and no
 * unknown version is interpreted with today's rules.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import type { ThreadMode } from "../../generated/app-server";
import {
  HANDOFF_FORMAT,
  HANDOFF_MAX_BYTES,
  HANDOFF_MAX_MESSAGES,
  HANDOFF_SCHEMA_VERSION,
  HandoffError,
  ROLES,
  THREAD_MODES,
  type HandoffMessage,
  type HandoffRole,
  type HandoffSession,
  type HandoffValidation,
  type HandoffWorkspace,
  type SessionHandoffBundle,
} from "./handoffSchema";
import { findSecret } from "./handoffSecrets";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isDateString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Number.isFinite(Date.parse(value))
  );
}

const BUNDLE_KEYS = [
  "format",
  "schemaVersion",
  "createdAt",
  "workspace",
  "session",
  "messages",
  "truncated",
  "redactions",
] as const;
const WORKSPACE_KEYS = [
  "projectId",
  "displayName",
  "path",
  "worktreePath",
] as const;
const SESSION_KEYS = [
  "threadId",
  "title",
  "mode",
  "status",
  "model",
  "connectionId",
  "reasoningEffort",
  "contextWindow",
  "accessPresetOverride",
  "createdAt",
  "updatedAt",
  "archivedAt",
] as const;
const MESSAGE_KEYS = [
  "role",
  "text",
  "at",
  "status",
  "turnId",
  "itemId",
  "skillIds",
] as const;

function unexpectedKeys(value: JsonRecord, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

function shapeError(errors: readonly string[]): HandoffError {
  return new HandoffError(
    "invalid_shape",
    `This is not a valid ${HANDOFF_FORMAT}/${HANDOFF_SCHEMA_VERSION} handoff: ${errors
      .slice(0, 4)
      .join("; ")}.`,
  );
}

function parseWorkspace(value: unknown, errors: string[]): HandoffWorkspace {
  if (!isRecord(value)) {
    errors.push("workspace must be an object");
    return { projectId: null, displayName: "", path: "", worktreePath: null };
  }
  for (const key of unexpectedKeys(value, WORKSPACE_KEYS)) {
    errors.push(`workspace.${key} is not a supported field`);
  }
  if (!isStringOrNull(value.projectId)) errors.push("workspace.projectId");
  if (typeof value.displayName !== "string") errors.push("workspace.displayName");
  if (typeof value.path !== "string" || !value.path) {
    errors.push("workspace.path must be a non-empty string");
  }
  if (!isStringOrNull(value.worktreePath)) errors.push("workspace.worktreePath");
  return {
    projectId: (value.projectId as string | null) ?? null,
    displayName: String(value.displayName ?? ""),
    path: String(value.path ?? ""),
    worktreePath: (value.worktreePath as string | null) ?? null,
  };
}

function parseSession(value: unknown, errors: string[]): HandoffSession {
  const fallback: HandoffSession = {
    threadId: "",
    title: "",
    mode: "code",
    status: "idle",
    model: null,
    connectionId: null,
    reasoningEffort: null,
    contextWindow: null,
    accessPresetOverride: null,
    createdAt: "",
    updatedAt: "",
    archivedAt: null,
  };
  if (!isRecord(value)) {
    errors.push("session must be an object");
    return fallback;
  }
  for (const key of unexpectedKeys(value, SESSION_KEYS)) {
    errors.push(`session.${key} is not a supported field`);
  }
  if (typeof value.threadId !== "string" || !value.threadId) {
    errors.push("session.threadId must be a non-empty string");
  }
  if (typeof value.title !== "string") errors.push("session.title");
  if (!THREAD_MODES.includes(value.mode as ThreadMode)) {
    errors.push(`session.mode must be one of ${THREAD_MODES.join(", ")}`);
  }
  if (typeof value.status !== "string") errors.push("session.status");
  for (const key of [
    "model",
    "connectionId",
    "reasoningEffort",
    "accessPresetOverride",
    "archivedAt",
  ] as const) {
    if (!isStringOrNull(value[key])) errors.push(`session.${key}`);
  }
  if (
    value.contextWindow !== null &&
    !(Number.isInteger(value.contextWindow) && (value.contextWindow as number) > 0)
  ) {
    errors.push("session.contextWindow must be a positive integer or null");
  }
  if (!isDateString(value.createdAt)) errors.push("session.createdAt");
  if (!isDateString(value.updatedAt)) errors.push("session.updatedAt");
  return {
    threadId: String(value.threadId ?? ""),
    title: String(value.title ?? ""),
    mode: (value.mode as ThreadMode) ?? "code",
    status: String(value.status ?? ""),
    model: (value.model as string | null) ?? null,
    connectionId: (value.connectionId as string | null) ?? null,
    reasoningEffort: (value.reasoningEffort as string | null) ?? null,
    contextWindow: (value.contextWindow as number | null) ?? null,
    accessPresetOverride: (value.accessPresetOverride as string | null) ?? null,
    createdAt: String(value.createdAt ?? ""),
    updatedAt: String(value.updatedAt ?? ""),
    archivedAt: (value.archivedAt as string | null) ?? null,
  };
}

function parseMessage(
  value: unknown,
  index: number,
  errors: string[],
): HandoffMessage {
  const fallback: HandoffMessage = {
    role: "system",
    text: "",
    at: null,
    status: null,
    turnId: null,
    itemId: null,
    skillIds: [],
  };
  const label = `messages[${index}]`;
  if (!isRecord(value)) {
    errors.push(`${label} must be an object`);
    return fallback;
  }
  for (const key of unexpectedKeys(value, MESSAGE_KEYS)) {
    errors.push(`${label}.${key} is not a supported field`);
  }
  if (!ROLES.includes(value.role as HandoffRole)) {
    errors.push(`${label}.role must be one of ${ROLES.join(", ")}`);
  }
  if (typeof value.text !== "string" || !value.text.trim()) {
    errors.push(`${label}.text must be a non-empty string`);
  }
  if (value.at !== null && !isDateString(value.at)) errors.push(`${label}.at`);
  if (!isStringOrNull(value.status)) errors.push(`${label}.status`);
  if (!isStringOrNull(value.turnId)) errors.push(`${label}.turnId`);
  if (!isStringOrNull(value.itemId)) errors.push(`${label}.itemId`);
  const skillIds = value.skillIds;
  if (
    !Array.isArray(skillIds) ||
    skillIds.length > 8 ||
    skillIds.some((id) => typeof id !== "string")
  ) {
    errors.push(`${label}.skillIds must be a list of up to 8 strings`);
  }
  return {
    role: (value.role as HandoffRole) ?? "system",
    text: String(value.text ?? ""),
    at: (value.at as string | null) ?? null,
    status: (value.status as string | null) ?? null,
    turnId: (value.turnId as string | null) ?? null,
    itemId: (value.itemId as string | null) ?? null,
    skillIds: Array.isArray(skillIds)
      ? skillIds.filter((id): id is string => typeof id === "string")
      : [],
  };
}

/** Validate a parsed document and rebuild only the supported fields. */
function parseDocument(value: unknown): SessionHandoffBundle {
  if (!isRecord(value)) throw shapeError(["the document is not an object"]);
  // Format and version come before field checks: a newer bundle must fail
  // closed on its version, not on fields this Desktop has never seen.
  if (value.format !== HANDOFF_FORMAT) {
    throw new HandoffError(
      "unsupported_format",
      `This file is not a Dirgha session handoff: expected format "${HANDOFF_FORMAT}".`,
    );
  }
  if (value.schemaVersion !== HANDOFF_SCHEMA_VERSION) {
    const version =
      typeof value.schemaVersion === "number"
        ? String(value.schemaVersion)
        : "missing";
    throw new HandoffError(
      "unknown_version",
      `Unsupported handoff version ${version}. This Desktop reads ${HANDOFF_FORMAT}/${HANDOFF_SCHEMA_VERSION}; import it with a newer Dirgha.`,
    );
  }
  for (const key of unexpectedKeys(value, BUNDLE_KEYS)) {
    throw shapeError([`${key} is not a supported field`]);
  }
  const errors: string[] = [];
  if (!isDateString(value.createdAt)) errors.push("createdAt");
  const workspace = parseWorkspace(value.workspace, errors);
  const session = parseSession(value.session, errors);
  const rawMessages = value.messages;
  if (!Array.isArray(rawMessages)) errors.push("messages must be an array");
  const messages = (Array.isArray(rawMessages) ? rawMessages : []).map(
    (message, index) => parseMessage(message, index, errors),
  );
  for (const key of ["truncated", "redactions"] as const) {
    const count = value[key];
    if (!(Number.isInteger(count) && (count as number) >= 0)) {
      errors.push(`${key} must be a non-negative integer`);
    }
  }
  if (errors.length > 0) throw shapeError(errors);
  return {
    format: HANDOFF_FORMAT,
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    createdAt: value.createdAt as string,
    workspace,
    session,
    messages,
    truncated: value.truncated as number,
    redactions: value.redactions as number,
  };
}

/** Validate a bundle document; the result carries a ready-to-use bundle. */
export function validateSessionHandoff(text: string): HandoffValidation {
  try {
    return { ok: true, bundle: parseSessionHandoff(text) };
  } catch (error) {
    if (error instanceof HandoffError) {
      return { ok: false, code: error.code, message: error.message };
    }
    return {
      ok: false,
      code: "malformed_json",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Parse and validate a handoff; throws `HandoffError` on any failure. */
export function parseSessionHandoff(text: string): SessionHandoffBundle {
  if (!text.trim()) {
    throw new HandoffError("empty", "The handoff is empty.");
  }
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > HANDOFF_MAX_BYTES) {
    throw new HandoffError(
      "too_large",
      `The handoff is ${Math.ceil(bytes / 1024)} KiB; the limit is ${HANDOFF_MAX_BYTES / 1024} KiB.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new HandoffError(
      "malformed_json",
      `The handoff is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
  // Too many messages is refused before the per-message walk.
  if (
    isRecord(parsed) &&
    Array.isArray(parsed.messages) &&
    parsed.messages.length > HANDOFF_MAX_MESSAGES &&
    parsed.format === HANDOFF_FORMAT &&
    parsed.schemaVersion === HANDOFF_SCHEMA_VERSION
  ) {
    throw new HandoffError(
      "too_many_messages",
      `This handoff carries ${parsed.messages.length} messages; the limit is ${HANDOFF_MAX_MESSAGES}.`,
    );
  }
  const bundle = parseDocument(parsed);
  const secret = findSecret(JSON.stringify(bundle));
  if (secret) {
    throw new HandoffError(
      "contains_secret",
      `This handoff carries ${secret}. Handoff files must not contain credentials; revoke it and export again without secrets.`,
    );
  }
  return bundle;
}
