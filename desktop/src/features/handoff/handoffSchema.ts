/**
 * The `dirgha.session-handoff/1` contract: format name, limits, the bundle
 * shape and the named failure modes every reader and writer shares.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import type { ThreadMode } from "../../generated/app-server";

export const HANDOFF_FORMAT = "dirgha.session-handoff";
export const HANDOFF_SCHEMA_VERSION = 1;
/** 512 KiB, comfortably inside a clipboard and a small file share. */
export const HANDOFF_MAX_BYTES = 512 * 1024;
export const HANDOFF_MAX_MESSAGES = 2000;
/** Longest single message the bundle will carry. */
export const HANDOFF_MAX_TEXT = 64 * 1024;

export const THREAD_MODES: readonly ThreadMode[] = [
  "brief",
  "code",
  "goal",
  "paper",
  "review",
];

export const ROLES = ["user", "assistant", "tool", "system"] as const;

export type HandoffRole = (typeof ROLES)[number];

export type HandoffErrorCode =
  | "empty"
  | "too_large"
  | "malformed_json"
  | "unsupported_format"
  | "unknown_version"
  | "invalid_shape"
  | "too_many_messages"
  | "contains_secret";

export class HandoffError extends Error {
  readonly code: HandoffErrorCode;

  constructor(code: HandoffErrorCode, message: string) {
    super(message);
    this.name = "HandoffError";
    this.code = code;
  }
}

export interface HandoffMessage {
  role: HandoffRole;
  text: string;
  at: string | null;
  status: string | null;
  turnId: string | null;
  itemId: string | null;
  skillIds: string[];
}

export interface HandoffWorkspace {
  projectId: string | null;
  displayName: string;
  path: string;
  worktreePath: string | null;
}

export interface HandoffSession {
  threadId: string;
  title: string;
  mode: ThreadMode;
  status: string;
  model: string | null;
  connectionId: string | null;
  reasoningEffort: string | null;
  contextWindow: number | null;
  accessPresetOverride: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface SessionHandoffBundle {
  format: typeof HANDOFF_FORMAT;
  schemaVersion: typeof HANDOFF_SCHEMA_VERSION;
  createdAt: string;
  workspace: HandoffWorkspace;
  session: HandoffSession;
  messages: HandoffMessage[];
  /** Messages dropped because the bundle hit the message cap. */
  truncated: number;
  /** Secret-looking values replaced while building the bundle. */
  redactions: number;
}

export type HandoffValidation =
  | { ok: true; bundle: SessionHandoffBundle }
  | { ok: false; code: HandoffErrorCode; message: string };
