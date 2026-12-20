/**
 * Shared fixtures for the handoff suites. Nothing here runs in the app: the
 * module is imported only by tests, so it is not part of the shipped bundle.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import type { Item, Project, Thread, Turn } from "../../../generated/app-server";
import type { HandoffSource } from "../handoffBundle";
import {
  HANDOFF_FORMAT,
  HANDOFF_SCHEMA_VERSION,
  type SessionHandoffBundle,
} from "../handoffSchema";

export const project: Project = {
  id: "proj-1",
  canonicalPath: "/work/demo",
  displayName: "Demo",
  trustState: "trusted",
  settings: {},
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  lastOpenedAt: "2026-12-01T10:00:00.000Z",
};

export const thread: Thread = {
  id: "thread-1",
  projectId: "proj-1",
  parentThreadId: null,
  title: "Ship the auth fix",
  mode: "code",
  status: "idle",
  model: "claude-sonnet-4-5",
  connectionId: "conn-1",
  reasoningEffort: "high",
  contextWindow: 200_000,
  accessPresetOverride: "ask",
  workspacePath: "/work/demo",
  worktreePath: "/work/demo/.dirgha/worktrees/auth-fix",
  createdAt: "2026-12-01T10:01:00.000Z",
  updatedAt: "2026-12-02T09:30:00.000Z",
  archivedAt: null,
};

export const turns: Turn[] = [
  {
    id: "turn-1",
    threadId: thread.id,
    ordinal: 1,
    prompt: "Fix the login redirect",
    skillIds: ["debug"],
    status: "completed",
    stopReason: "completed",
    errorCode: null,
    errorMessage: null,
    startedAt: "2026-12-02T09:00:00.000Z",
    completedAt: "2026-12-02T09:05:00.000Z",
  },
  {
    id: "turn-2",
    threadId: thread.id,
    ordinal: 2,
    prompt: "Run the focused tests",
    status: "completed",
    stopReason: "completed",
    errorCode: null,
    errorMessage: null,
    startedAt: "2026-12-02T09:10:00.000Z",
    completedAt: "2026-12-02T09:20:00.000Z",
  },
];

export const items: Item[] = [
  {
    id: "item-user",
    threadId: thread.id,
    turnId: "turn-1",
    ordinal: 1,
    kind: "user_message",
    status: "completed",
    summary: "Fix the login redirect",
    payload: { text: "Fix the login redirect", skillIds: ["debug"] },
    createdAt: "2026-12-02T09:00:00.000Z",
    updatedAt: "2026-12-02T09:00:00.000Z",
  },
  {
    id: "item-thinking",
    threadId: thread.id,
    turnId: "turn-1",
    ordinal: 2,
    kind: "reasoning_summary",
    status: "completed",
    summary: "Private chain of thought",
    payload: { summary: "Secret thinking" },
    createdAt: "2026-12-02T09:00:10.000Z",
    updatedAt: "2026-12-02T09:00:10.000Z",
  },
  {
    id: "item-tool",
    threadId: thread.id,
    turnId: "turn-1",
    ordinal: 3,
    kind: "command_execution",
    status: "completed",
    summary: "Ran npm test",
    payload: { resultPreview: `TOKEN=${"live-token-value-123456"}` },
    createdAt: "2026-12-02T09:02:00.000Z",
    updatedAt: "2026-12-02T09:02:00.000Z",
  },
  {
    id: "item-assistant",
    threadId: thread.id,
    turnId: "turn-1",
    ordinal: 4,
    kind: "assistant_message",
    status: "completed",
    summary: "Done",
    payload: { text: "The redirect is fixed." },
    createdAt: "2026-12-02T09:05:00.000Z",
    updatedAt: "2026-12-02T09:05:00.000Z",
  },
  {
    id: "item-error",
    threadId: thread.id,
    turnId: "turn-2",
    ordinal: 5,
    kind: "error",
    status: "failed",
    summary: "pytest is not installed",
    payload: {},
    createdAt: "2026-12-02T09:20:00.000Z",
    updatedAt: "2026-12-02T09:20:00.000Z",
  },
];

export function source(
  overrides: Partial<HandoffSource> = {},
) {
  return {
    project,
    thread,
    turns,
    items,
    now: new Date("2026-12-02T12:00:00.000Z"),
    ...overrides,
  };
}

export function minimalBundle(
  overrides: Partial<SessionHandoffBundle> = {},
): SessionHandoffBundle {
  return {
    format: HANDOFF_FORMAT,
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    createdAt: "2026-12-02T12:00:00.000Z",
    workspace: {
      projectId: "proj-1",
      displayName: "Demo",
      path: "/work/demo",
      worktreePath: null,
    },
    session: {
      threadId: "thread-1",
      title: "Ship the auth fix",
      mode: "code",
      status: "idle",
      model: null,
      connectionId: null,
      reasoningEffort: null,
      contextWindow: null,
      accessPresetOverride: null,
      createdAt: "2026-12-01T10:01:00.000Z",
      updatedAt: "2026-12-02T09:30:00.000Z",
      archivedAt: null,
    },
    messages: [
      {
        role: "user",
        text: "Fix the login redirect",
        at: "2026-12-02T09:00:00.000Z",
        status: null,
        turnId: "turn-1",
        itemId: "item-user",
        skillIds: ["debug"],
      },
    ],
    truncated: 0,
    redactions: 0,
    ...overrides,
  };
}

export function message(overrides: Partial<SessionHandoffBundle["messages"][number]> = {}) {
  return { ...minimalBundle().messages[0]!, ...overrides };
}

/** Run a failing parse and return its error, or a plain Error when it passed. */
export function catchHandoffError(run: () => unknown): Error & { code?: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error as Error & { code?: string };
    return new Error(String(error));
  }
  return new Error("Expected the handoff to be rejected.");
}
