/**
 * Pure tray model: the background-sessions indicator and the tray menu as
 * plain data. Nothing here touches a host or a window manager, so the exact
 * menu state can be asserted in a unit test and mirrored verbatim by any
 * native tray implementation.
 */

export type BackgroundRunState =
  | "running"
  | "queued"
  | "waiting-approval"
  | "idle"
  | "finished"
  | "failed";

export interface BackgroundSession {
  id: string;
  title?: string;
  state: BackgroundRunState;
}

export interface BackgroundSummary {
  total: number;
  /** running + queued + waiting-approval */
  active: number;
  running: number;
  queued: number;
  waitingApproval: number;
  idle: number;
  finished: number;
  failed: number;
  hasActive: boolean;
  needsAttention: boolean;
}

export function summarizeBackgroundSessions(
  sessions: readonly BackgroundSession[],
): BackgroundSummary {
  const summary: BackgroundSummary = {
    total: sessions.length,
    active: 0,
    running: 0,
    queued: 0,
    waitingApproval: 0,
    idle: 0,
    finished: 0,
    failed: 0,
    hasActive: false,
    needsAttention: false,
  };
  for (const session of sessions) {
    switch (session.state) {
      case "running":
        summary.running += 1;
        break;
      case "queued":
        summary.queued += 1;
        break;
      case "waiting-approval":
        summary.waitingApproval += 1;
        break;
      case "idle":
        summary.idle += 1;
        break;
      case "finished":
        summary.finished += 1;
        break;
      case "failed":
        summary.failed += 1;
        break;
    }
  }
  summary.active = summary.running + summary.queued + summary.waitingApproval;
  summary.hasActive = summary.active > 0;
  summary.needsAttention = summary.waitingApproval > 0;
  return summary;
}

export type TrayCommand =
  | { type: "show-window" }
  | { type: "new-session" }
  | { type: "open-notifications"; unread: number }
  | { type: "quit"; activeSessions: number };

export type TrayCommandType = TrayCommand["type"];

/** A non-interactive status line (background sessions) plus action items. */
export type TrayMenuItem =
  | {
      kind: "status";
      id: "background-status";
      label: string;
      enabled: false;
      command: null;
    }
  | {
      kind: "action";
      id: TrayCommandType;
      label: string;
      enabled: boolean;
      command: TrayCommand;
    };

export interface TrayIndicator {
  /** True only when a tray host exists to draw it. */
  visible: boolean;
  /** The window is hidden while sessions may still be running. */
  background: boolean;
  activeSessions: number;
  running: number;
  queued: number;
  waitingApproval: number;
  unread: number;
  badge: number;
  tone: "idle" | "working" | "attention";
  tooltip: string;
  label: string;
}

export type TrayUnavailableReason = "no-tray-host" | "host-unsupported" | "apply-failed";

export interface TraySnapshot {
  status: "ready" | "unavailable";
  unavailableReason: TrayUnavailableReason | null;
  messageKey: string | null;
  defaultMessage: string | null;
  indicator: TrayIndicator;
  menu: TrayMenuItem[];
  summary: BackgroundSummary;
}

export interface TrayModelInput {
  windowVisible: boolean;
  sessions: readonly BackgroundSession[];
  unread: number;
  canCreateSession: boolean;
  trayHostPresent: boolean;
}

function normalizeUnread(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function statusLabel(summary: BackgroundSummary): string {
  const noun = summary.active === 1 ? "session" : "sessions";
  const waiting =
    summary.waitingApproval > 0
      ? `, ${summary.waitingApproval} waiting for approval`
      : "";
  return `${summary.active} ${noun} running in background${waiting}`;
}

export function trayTooltip(summary: BackgroundSummary, unread: number): string {
  const parts: string[] = [];
  if (summary.running > 0) parts.push(`${summary.running} running`);
  if (summary.queued > 0) parts.push(`${summary.queued} queued`);
  if (summary.waitingApproval > 0) {
    parts.push(`${summary.waitingApproval} waiting for approval`);
  }
  if (unread > 0) parts.push(`${unread} unread`);
  return parts.length > 0 ? `Dirgha · ${parts.join(" · ")}` : "Dirgha";
}

export function trayLabel(summary: BackgroundSummary, unread: number): string {
  const state = summary.hasActive
    ? `${summary.active} active${summary.needsAttention ? `, ${summary.waitingApproval} waiting for approval` : ""}`
    : "idle";
  return `Dirgha tray: ${state}${unread > 0 ? `, ${unread} unread` : ""}`;
}

export function buildTrayMenu(
  input: Pick<TrayModelInput, "windowVisible" | "canCreateSession">,
  summary: BackgroundSummary,
  rawUnread: number,
): TrayMenuItem[] {
  const unread = normalizeUnread(rawUnread);
  const items: TrayMenuItem[] = [];
  if (summary.hasActive) {
    items.push({
      kind: "status",
      id: "background-status",
      label: statusLabel(summary),
      enabled: false,
      command: null,
    });
  }
  items.push(
    {
      kind: "action",
      id: "show-window",
      label: "Show Dirgha",
      // Nothing to bring forward while the window is already visible.
      enabled: !input.windowVisible,
      command: { type: "show-window" },
    },
    {
      kind: "action",
      id: "open-notifications",
      label:
        unread > 0 ? `Open Notifications (${unread} unread)` : "Open Notifications",
      enabled: true,
      command: { type: "open-notifications", unread },
    },
    {
      kind: "action",
      id: "new-session",
      label: "New Session",
      enabled: input.canCreateSession,
      command: { type: "new-session" },
    },
    {
      kind: "action",
      id: "quit",
      label:
        summary.active > 0
          ? `Quit Dirgha (${summary.active} running)`
          : "Quit Dirgha",
      enabled: true,
      command: { type: "quit", activeSessions: summary.active },
    },
  );
  return items;
}

export function buildTraySnapshot(input: TrayModelInput): TraySnapshot {
  const summary = summarizeBackgroundSessions(input.sessions);
  const unread = normalizeUnread(input.unread);
  const tone: TrayIndicator["tone"] = summary.needsAttention
    ? "attention"
    : summary.hasActive
      ? "working"
      : "idle";
  const indicator: TrayIndicator = {
    visible: input.trayHostPresent,
    background: !input.windowVisible,
    activeSessions: summary.active,
    running: summary.running,
    queued: summary.queued,
    waitingApproval: summary.waitingApproval,
    unread,
    badge: unread,
    tone,
    tooltip: trayTooltip(summary, unread),
    label: trayLabel(summary, unread),
  };
  const menu = buildTrayMenu(input, summary, unread);
  if (!input.trayHostPresent) {
    return {
      status: "unavailable",
      unavailableReason: "no-tray-host",
      messageKey: "notifications.tray.unavailable",
      defaultMessage:
        "This host has no system tray. Dirgha keeps running while its window is open.",
      indicator,
      menu,
      summary,
    };
  }
  return {
    status: "ready",
    unavailableReason: null,
    messageKey: null,
    defaultMessage: null,
    indicator,
    menu,
    summary,
  };
}

/** Turn a ready snapshot into an honest unavailable one after a host refusal. */
export function markTrayUnavailable(
  snapshot: TraySnapshot,
  reason: Exclude<TrayUnavailableReason, "no-tray-host">,
): TraySnapshot {
  return {
    ...snapshot,
    status: "unavailable",
    unavailableReason: reason,
    messageKey:
      reason === "host-unsupported"
        ? "notifications.tray.unsupported"
        : "notifications.tray.failed",
    defaultMessage:
      reason === "host-unsupported"
        ? "This tray host does not accept Dirgha's tray model."
        : "The tray could not be updated. Dirgha stays reachable from its window.",
    indicator: { ...snapshot.indicator, visible: false },
  };
}
