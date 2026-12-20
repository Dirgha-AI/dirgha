/**
 * Local session handoff — "Continue on another device".
 *
 * A handoff is one self-contained JSON document: the open Session's
 * conversation, the model/execution choices that shaped it, and the workspace
 * metadata needed to recognise where it came from. It travels as a file or on
 * the clipboard between Dirgha surfaces; nothing is uploaded and no runtime is
 * contacted on either side.
 *
 * The format is versioned (`dirgha.session-handoff/1`). Import fails closed:
 * an unknown format or version, a malformed or oversized document, an
 * unexpected field, or a credential-looking value is rejected with a named
 * error instead of being partially applied.
 *
 * Credentials are removed on export (secret-looking values are replaced with
 * `[redacted]` and counted), and re-checked on import as a second line of
 * defence. Only supported fields are carried; thinking summaries and raw tool
 * payloads never leave the machine.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import type { Item, Project, Thread, Turn } from "../../generated/app-server";
import {
  HANDOFF_FORMAT,
  HANDOFF_MAX_BYTES,
  HANDOFF_MAX_MESSAGES,
  HANDOFF_MAX_TEXT,
  HANDOFF_SCHEMA_VERSION,
  HandoffError,
  type HandoffMessage,
  type HandoffRole,
  type SessionHandoffBundle,
} from "./handoffSchema";
import { findSecret, redactSecrets } from "./handoffSecrets";

export * from "./handoffSchema";
export { findSecret, redactSecrets } from "./handoffSecrets";
export { parseSessionHandoff, validateSessionHandoff } from "./handoffValidate";

export interface HandoffSource {
  project: Project | null;
  thread: Thread;
  turns: readonly Turn[];
  items: readonly Item[];
  /** Injected in tests so exports are deterministic. */
  now?: Date;
}

const TOOL_KINDS = new Set<Item["kind"]>([
  "command_execution",
  "tool_call",
  "file_change",
  "diff",
  "test_result",
]);

function isoOrNull(value: string | null | undefined): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? value
    : null;
}

function itemText(item: Item): string {
  const text = item.payload.text;
  if (typeof text === "string" && text.trim()) return text;
  return item.summary.trim();
}

function messageForItem(item: Item): HandoffMessage | null {
  let role: HandoffRole;
  let text: string;
  if (item.kind === "user_message") {
    role = "user";
    text = itemText(item);
  } else if (item.kind === "assistant_message") {
    role = "assistant";
    text = itemText(item);
  } else if (item.kind === "error") {
    role = "system";
    text = item.summary.trim();
  } else if (TOOL_KINDS.has(item.kind)) {
    role = "tool";
    // Never carry raw tool payloads: commands, diffs and outputs can hold
    // environment values. The summary is what the transcript showed.
    text = item.summary.trim();
  } else {
    return null;
  }
  if (!text) return null;
  const skillIds = Array.isArray(item.payload.skillIds)
    ? item.payload.skillIds.filter((id): id is string => typeof id === "string")
    : [];
  return {
    role,
    text: text.slice(0, HANDOFF_MAX_TEXT),
    at: isoOrNull(item.updatedAt),
    status: item.status ?? null,
    turnId: item.turnId || null,
    itemId: item.id || null,
    skillIds,
  };
}

/** Build the bundle for the open Session; no I/O and no runtime calls. */
export function buildSessionHandoff(source: HandoffSource): SessionHandoffBundle {
  const { project, thread, turns, items } = source;
  const orderedTurns = turns
    .filter((turn) => turn.threadId === thread.id)
    .sort((left, right) => left.ordinal - right.ordinal);
  const orderedItems = items
    .filter((item) => item.threadId === thread.id)
    .sort((left, right) => left.ordinal - right.ordinal);
  const messages: HandoffMessage[] = [];
  for (const turn of orderedTurns) {
    const turnItems = orderedItems.filter((item) => item.turnId === turn.id);
    const hasUser = turnItems.some((item) => item.kind === "user_message");
    if (!hasUser && turn.prompt.trim()) {
      messages.push({
        role: "user",
        text: turn.prompt.slice(0, HANDOFF_MAX_TEXT),
        at: isoOrNull(turn.startedAt),
        status: null,
        turnId: turn.id,
        itemId: null,
        skillIds: (turn.skillIds ?? []).filter(
          (id): id is string => typeof id === "string",
        ),
      });
    }
    for (const item of turnItems) {
      const message = messageForItem(item);
      if (message) messages.push(message);
    }
  }
  // A fresh Session legitimately carries no messages.
  const truncated = Math.max(0, messages.length - HANDOFF_MAX_MESSAGES);
  if (truncated > 0) messages.splice(0, truncated);

  let redactions = 0;
  const redact = (value: string): string => {
    const result = redactSecrets(value);
    redactions += result.count;
    return result.text;
  };

  const title = redact(thread.title);
  const displayName = redact(project?.displayName ?? thread.title);
  const path = redact(thread.workspacePath);
  const worktreePath = thread.worktreePath ? redact(thread.worktreePath) : null;
  const redactedMessages = messages.map((message) => ({
    ...message,
    // Skill ids are identifiers, not prose; they are carried as written.
    text: redact(message.text),
  }));

  return {
    format: HANDOFF_FORMAT,
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    createdAt: (source.now ?? new Date()).toISOString(),
    workspace: {
      projectId: project?.id ?? null,
      displayName,
      path,
      worktreePath,
    },
    session: {
      threadId: thread.id,
      title,
      mode: thread.mode,
      status: thread.status,
      model: thread.model,
      connectionId: thread.connectionId,
      reasoningEffort: thread.reasoningEffort,
      contextWindow: thread.contextWindow,
      accessPresetOverride: thread.accessPresetOverride,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      archivedAt: thread.archivedAt,
    },
    messages: redactedMessages,
    truncated,
    redactions,
  };
}

export function handoffFilename(bundle: SessionHandoffBundle): string {
  const slug = bundle.session.title
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 48);
  const day = bundle.createdAt.slice(0, 10).replaceAll("-", "");
  return `dirgha-handoff-${slug || "session"}-${day || "today"}.json`;
}

export function serializeSessionHandoff(bundle: SessionHandoffBundle): string {
  const text = `${JSON.stringify(bundle, null, 2)}\n`;
  const secret = findSecret(text);
  if (secret) {
    throw new HandoffError(
      "contains_secret",
      `The handoff still contains ${secret}; remove it before exporting.`,
    );
  }
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > HANDOFF_MAX_BYTES) {
    throw new HandoffError(
      "too_large",
      `The handoff is ${Math.ceil(bytes / 1024)} KiB; the limit is ${HANDOFF_MAX_BYTES / 1024} KiB. Start a new Session or shorten it.`,
    );
  }
  return text;
}
