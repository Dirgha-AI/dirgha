/**
 * 409 conflict surface: a view model plus a dependency-free DOM card.
 *
 * A conflict means the server changed (or already resolved) the thing the
 * queued request was based on. Nothing is applied silently: the user sees the
 * local intent next to the server state and chooses keep, retry or discard.
 */

import type { OutboxItem } from "./types";

export type ConflictActionId = "keep" | "retry" | "discard";

export interface ConflictAction {
  id: ConflictActionId;
  label: string;
  description: string;
  destructive?: boolean;
}

export const CONFLICT_ACTIONS: readonly ConflictAction[] = [
  {
    id: "keep",
    label: "Keep mine",
    description: "Re-apply your version on top of the server's current version.",
  },
  {
    id: "retry",
    label: "Retry as-is",
    description: "Send the original request again as a fresh attempt.",
  },
  {
    id: "discard",
    label: "Discard",
    description: "Drop the queued request. Nothing is sent.",
    destructive: true,
  },
];

export interface ConflictSide {
  summary: string;
  payload: unknown;
  version?: string | number;
  requestHash?: string;
}

export interface ConflictView {
  itemId: string;
  kind: string;
  title: string;
  local: ConflictSide;
  server: ConflictSide;
  actions: readonly ConflictAction[];
  expiresAt: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Unwraps common envelopes so the card shows the resource, not transport noise. */
export function serverPayload(response: unknown): unknown {
  const record = asRecord(response);
  if (!record) return response;
  for (const key of ["current", "server", "resource", "data"]) {
    if (key in record) return record[key];
  }
  return response;
}

/** Best-effort version the server reports for the current resource. */
export function extractServerVersion(response: unknown): string | number | undefined {
  const visit = (value: unknown, depth: number): string | number | undefined => {
    if (depth > 3) return undefined;
    const record = asRecord(value);
    if (!record) return undefined;
    for (const key of ["version", "baseVersion", "currentVersion"]) {
      const candidate = record[key];
      if (typeof candidate === "string" || typeof candidate === "number") return candidate;
    }
    const payload = serverPayload(record);
    return payload === record ? undefined : visit(payload, depth + 1);
  };
  return visit(response, 0);
}

function truncate(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 1))}…` : text;
}

/** One-line human summary of an arbitrary payload. */
export function summarizePayload(payload: unknown, maxLength = 160): string {
  if (payload === undefined) return "(no payload)";
  if (typeof payload === "string") return truncate(payload, maxLength);
  try {
    const text = JSON.stringify(payload);
    if (text === undefined) return truncate(String(payload), maxLength);
    return truncate(text, maxLength);
  } catch {
    return truncate(String(payload), maxLength);
  }
}

function titleForKind(kind: string): string {
  if (kind === "approval") return "Approval changed on the server";
  if (kind === "prompt") return "Queued message needs review";
  return "Queued request needs review";
}

/** Builds the conflict card model, or `null` when the item is not a conflict. */
export function buildConflictView(item: OutboxItem): ConflictView | null {
  if (item.state !== "conflict") return null;
  const payload = serverPayload(item.serverResponse);
  return {
    itemId: item.id,
    kind: item.kind,
    title: titleForKind(item.kind),
    local: {
      summary: summarizePayload(item.body ?? { method: item.method, url: item.url }),
      payload: item.body,
      version: item.baseVersion,
      requestHash: item.requestHash,
    },
    server: {
      summary: summarizePayload(payload),
      payload,
      version: extractServerVersion(item.serverResponse),
    },
    actions: CONFLICT_ACTIONS,
    expiresAt: item.expiresAt,
  };
}

let cardCounter = 0;

function sideElement(doc: Document, label: string, side: ConflictSide, variant: string): HTMLElement {
  const section = doc.createElement("section");
  section.className = `conflict-side conflict-side--${variant}`;
  const heading = doc.createElement("h3");
  heading.textContent = label;
  section.append(heading);

  const list = doc.createElement("dl");
  const summaryTerm = doc.createElement("dt");
  summaryTerm.textContent = "Summary";
  const summaryValue = doc.createElement("dd");
  summaryValue.textContent = side.summary;
  list.append(summaryTerm, summaryValue);

  if (side.version !== undefined) {
    const term = doc.createElement("dt");
    term.textContent = "Version";
    const value = doc.createElement("dd");
    value.textContent = String(side.version);
    list.append(term, value);
  }
  if (side.requestHash !== undefined) {
    const term = doc.createElement("dt");
    term.textContent = "Request hash";
    const value = doc.createElement("dd");
    value.textContent = side.requestHash;
    list.append(term, value);
  }
  section.append(list);
  return section;
}

/**
 * Renders an accessible conflict card. Text is always assigned through
 * `textContent`, never parsed as HTML.
 */
export function renderConflictCard(
  doc: Document,
  view: ConflictView,
  onAction: (action: ConflictActionId) => void,
): HTMLElement {
  cardCounter += 1;
  const titleId = `conflict-title-${cardCounter}`;
  const hintId = `conflict-hint-${cardCounter}`;

  const card = doc.createElement("section");
  card.className = "conflict-card";
  card.dataset.itemId = view.itemId;
  card.setAttribute("role", "group");
  card.setAttribute("aria-labelledby", titleId);

  const title = doc.createElement("h2");
  title.id = titleId;
  title.textContent = view.title;

  const hint = doc.createElement("p");
  hint.id = hintId;
  hint.className = "conflict-hint";
  hint.textContent =
    "Your queued request conflicts with a newer server version (409). Nothing was applied. Choose what to do with your version.";

  const sides = doc.createElement("div");
  sides.className = "conflict-sides";
  sides.append(
    sideElement(doc, "Your version", view.local, "local"),
    sideElement(doc, "Server version", view.server, "server"),
  );

  const actions = doc.createElement("div");
  actions.className = "conflict-actions";
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", "Conflict resolution");
  for (const action of view.actions) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = `conflict-action conflict-action--${action.id}`;
    button.dataset.action = action.id;
    button.textContent = action.label;
    button.title = action.description;
    button.setAttribute("aria-describedby", hintId);
    if (action.destructive) button.dataset.destructive = "true";
    button.addEventListener("click", () => onAction(action.id));
    actions.append(button);
  }

  const expiry = doc.createElement("p");
  expiry.className = "conflict-expiry";
  const time = doc.createElement("time");
  time.dateTime = new Date(view.expiresAt).toISOString();
  time.textContent = time.dateTime;
  expiry.append("Expires at ", time);

  card.append(title, hint, sides, actions, expiry);
  return card;
}
