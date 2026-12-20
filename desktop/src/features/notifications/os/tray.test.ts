import { describe, expect, it, vi } from "vitest";

import { createFakeDesktopHost } from "./fakeHost";
import {
  createTrayAdapter,
  isTrayNativeHost,
  resolveTrayAdapter,
  type TrayNativeHost,
} from "./trayAdapter";
import {
  buildTrayMenu,
  buildTraySnapshot,
  markTrayUnavailable,
  summarizeBackgroundSessions,
  trayLabel,
  trayTooltip,
  type BackgroundSession,
  type TrayCommand,
  type TrayModelInput,
} from "./trayModel";

const LIVE_SESSIONS: BackgroundSession[] = [
  { id: "s1", state: "running" },
  { id: "s2", state: "waiting-approval" },
  { id: "s3", state: "idle" },
];

function input(patch: Partial<TrayModelInput> = {}): TrayModelInput {
  return {
    windowVisible: true,
    sessions: [],
    unread: 0,
    canCreateSession: false,
    trayHostPresent: true,
    ...patch,
  };
}

function actionItem(
  snapshot: ReturnType<typeof buildTraySnapshot>,
  id: string,
) {
  const item = snapshot.menu.find((entry) => entry.id === id);
  if (!item || item.kind !== "action") throw new Error(`missing action ${id}`);
  return item;
}

describe("background session summary", () => {
  it("counts every run state and flags live and attention-needing work", () => {
    const summary = summarizeBackgroundSessions([
      { id: "a", state: "running" },
      { id: "b", state: "queued" },
      { id: "c", state: "waiting-approval" },
      { id: "d", state: "idle" },
      { id: "e", state: "finished" },
      { id: "f", state: "failed" },
    ]);
    expect(summary).toEqual({
      total: 6,
      active: 3,
      running: 1,
      queued: 1,
      waitingApproval: 1,
      idle: 1,
      finished: 1,
      failed: 1,
      hasActive: true,
      needsAttention: true,
    });
  });

  it("treats idle, finished and failed work as not active", () => {
    const summary = summarizeBackgroundSessions([
      { id: "a", state: "idle" },
      { id: "b", state: "finished" },
      { id: "c", state: "failed" },
    ]);
    expect(summary.active).toBe(0);
    expect(summary.hasActive).toBe(false);
    expect(summary.needsAttention).toBe(false);
    expect(summarizeBackgroundSessions([]).total).toBe(0);
  });
});

describe("tray menu as pure data", () => {
  it("describes an idle, visible window with no unread or live sessions", () => {
    const snapshot = buildTraySnapshot(input());
    expect(snapshot.status).toBe("ready");
    expect(snapshot.unavailableReason).toBeNull();
    expect(snapshot.messageKey).toBeNull();
    expect(snapshot.indicator).toEqual({
      visible: true,
      background: false,
      activeSessions: 0,
      running: 0,
      queued: 0,
      waitingApproval: 0,
      unread: 0,
      badge: 0,
      tone: "idle",
      tooltip: "Dirgha",
      label: "Dirgha tray: idle",
    });
    expect(snapshot.menu.map((item) => item.id)).toEqual([
      "show-window",
      "open-notifications",
      "new-session",
      "quit",
    ]);
    expect(actionItem(snapshot, "show-window")).toEqual({
      kind: "action",
      id: "show-window",
      label: "Show Dirgha",
      enabled: false,
      command: { type: "show-window" },
    });
    expect(actionItem(snapshot, "open-notifications")).toEqual({
      kind: "action",
      id: "open-notifications",
      label: "Open Notifications",
      enabled: true,
      command: { type: "open-notifications", unread: 0 },
    });
    expect(actionItem(snapshot, "new-session")).toMatchObject({
      enabled: false,
      command: { type: "new-session" },
    });
    expect(actionItem(snapshot, "quit")).toEqual({
      kind: "action",
      id: "quit",
      label: "Quit Dirgha",
      enabled: true,
      command: { type: "quit", activeSessions: 0 },
    });
  });

  it("shows background sessions, waiting approval and unread counts while hidden", () => {
    const snapshot = buildTraySnapshot(
      input({
        windowVisible: false,
        sessions: LIVE_SESSIONS,
        unread: 3,
        canCreateSession: true,
      }),
    );
    expect(snapshot.indicator).toMatchObject({
      visible: true,
      background: true,
      activeSessions: 2,
      running: 1,
      queued: 0,
      waitingApproval: 1,
      unread: 3,
      badge: 3,
      tone: "attention",
      tooltip: "Dirgha · 1 running · 1 waiting for approval · 3 unread",
      label: "Dirgha tray: 2 active, 1 waiting for approval, 3 unread",
    });
    expect(snapshot.menu[0]).toEqual({
      kind: "status",
      id: "background-status",
      label: "2 sessions running in background, 1 waiting for approval",
      enabled: false,
      command: null,
    });
    expect(actionItem(snapshot, "show-window").enabled).toBe(true);
    expect(actionItem(snapshot, "open-notifications")).toMatchObject({
      label: "Open Notifications (3 unread)",
      command: { type: "open-notifications", unread: 3 },
    });
    expect(actionItem(snapshot, "new-session").enabled).toBe(true);
    expect(actionItem(snapshot, "quit")).toMatchObject({
      label: "Quit Dirgha (2 running)",
      command: { type: "quit", activeSessions: 2 },
    });
  });

  it("uses working tone without waiting approval and singular status labels", () => {
    const working = buildTraySnapshot(
      input({
        windowVisible: false,
        sessions: [
          { id: "s1", state: "running" },
          { id: "s2", state: "queued" },
        ],
      }),
    );
    expect(working.indicator.tone).toBe("working");
    expect(working.indicator.tooltip).toBe("Dirgha · 1 running · 1 queued");
    expect(working.menu[0]).toMatchObject({
      kind: "status",
      label: "2 sessions running in background",
    });

    const single = buildTraySnapshot(
      input({ sessions: [{ id: "s1", state: "running" }] }),
    );
    expect(single.menu[0]).toMatchObject({
      kind: "status",
      label: "1 session running in background",
    });
    expect(single.indicator.tooltip).toBe("Dirgha · 1 running");
  });

  it("normalizes unread counts and keeps tooltip/label helpers consistent", () => {
    const snapshot = buildTraySnapshot(input({ unread: -4 }));
    expect(snapshot.indicator.badge).toBe(0);
    expect(actionItem(snapshot, "open-notifications")).toMatchObject({
      label: "Open Notifications",
      command: { type: "open-notifications", unread: 0 },
    });
    const summary = summarizeBackgroundSessions(LIVE_SESSIONS);
    expect(trayTooltip(summary, 0)).toBe("Dirgha · 1 running · 1 waiting for approval");
    expect(trayLabel(summary, 0)).toBe(
      "Dirgha tray: 2 active, 1 waiting for approval",
    );
    expect(
      buildTrayMenu({ windowVisible: false, canCreateSession: false }, summary, 1),
    ).toHaveLength(5);
  });

  it("renders an honest unavailable state when no tray host exists", () => {
    const snapshot = buildTraySnapshot(
      input({
        trayHostPresent: false,
        windowVisible: false,
        sessions: LIVE_SESSIONS,
        unread: 2,
      }),
    );
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.unavailableReason).toBe("no-tray-host");
    expect(snapshot.messageKey).toBe("notifications.tray.unavailable");
    expect(snapshot.defaultMessage).toBeTruthy();
    expect(snapshot.indicator.visible).toBe(false);
    expect(snapshot.indicator.background).toBe(true);
    // The desired menu is still computed, just never claimed as applied.
    expect(actionItem(snapshot, "show-window").enabled).toBe(true);
    expect(snapshot.menu[0]?.id).toBe("background-status");
  });

  it("marks a ready snapshot unavailable after a host refusal", () => {
    const ready = buildTraySnapshot(input());
    const unsupported = markTrayUnavailable(ready, "host-unsupported");
    expect(unsupported).toMatchObject({
      status: "unavailable",
      unavailableReason: "host-unsupported",
      messageKey: "notifications.tray.unsupported",
    });
    expect(unsupported.indicator.visible).toBe(false);
    const failed = markTrayUnavailable(ready, "apply-failed");
    expect(failed).toMatchObject({
      status: "unavailable",
      unavailableReason: "apply-failed",
      messageKey: "notifications.tray.failed",
    });
    expect(failed.defaultMessage).toBeTruthy();
  });
});

describe("tray adapter", () => {
  it("reports unsupported without a host instead of pretending to apply", async () => {
    const adapter = createTrayAdapter(null);
    expect(adapter.hostPresent).toBe(false);
    expect(adapter.snapshot()).toMatchObject({
      status: "unavailable",
      unavailableReason: "no-tray-host",
    });
    const result = await adapter.sync({
      windowVisible: false,
      sessions: LIVE_SESSIONS,
      unread: 1,
      canCreateSession: true,
    });
    expect(result.status).toBe("unsupported");
    expect(result.reason).toBe("no-tray-host");
    expect(result.snapshot.status).toBe("unavailable");
    expect(result.snapshot.indicator.visible).toBe(false);
    expect(adapter.snapshot().unavailableReason).toBe("no-tray-host");
    const listener = vi.fn();
    const off = adapter.onAction(listener);
    expect(() => off()).not.toThrow();
    expect(listener).not.toHaveBeenCalled();
    expect(() => adapter.dispose()).not.toThrow();
  });

  it("treats a partial tray host as absent", () => {
    expect(isTrayNativeHost({ apply: () => ({ ok: true }) })).toBe(false);
    expect(isTrayNativeHost({ onAction: () => () => undefined })).toBe(false);
    const adapter = createTrayAdapter({
      apply: () => ({ ok: true, value: { applied: true as const } }),
    } as unknown as TrayNativeHost);
    expect(adapter.hostPresent).toBe(false);
    expect(resolveTrayAdapter({ __DIRGHA_DESKTOP__: { tray: {} } }).hostPresent).toBe(false);
    expect(resolveTrayAdapter({}).hostPresent).toBe(false);
  });

  it("syncs the snapshot to an injected host and forwards pure commands", async () => {
    const fake = createFakeDesktopHost();
    const adapter = resolveTrayAdapter(fake.scope);
    expect(adapter.hostPresent).toBe(true);
    const commands: TrayCommand[] = [];
    const off = adapter.onAction((command) => commands.push(command));
    expect(fake.trayActionListeners).toBe(1);

    const first = await adapter.sync({
      windowVisible: false,
      sessions: LIVE_SESSIONS,
      unread: 2,
      canCreateSession: true,
    });
    expect(first.status).toBe("applied");
    expect(fake.trayApplyCalls).toBe(1);
    expect(fake.traySnapshot).toEqual(first.snapshot);
    expect(adapter.snapshot()).toEqual(first.snapshot);

    expect(fake.pressTray("show-window")).toBe(true);
    expect(fake.pressTray("quit")).toBe(true);
    expect(fake.pressTray("open-notifications")).toBe(true);
    expect(fake.pressTray("new-session")).toBe(true);
    expect(commands).toEqual([
      { type: "show-window" },
      { type: "quit", activeSessions: 2 },
      { type: "open-notifications", unread: 2 },
      { type: "new-session" },
    ]);

    const second = await adapter.sync({
      windowVisible: true,
      sessions: [],
      unread: 0,
      canCreateSession: false,
    });
    expect(second.status).toBe("applied");
    expect(second.snapshot.menu.map((item) => item.id)).toEqual([
      "show-window",
      "open-notifications",
      "new-session",
      "quit",
    ]);
    // Disabled items are refused by the host and never dispatched.
    expect(fake.pressTray("show-window")).toBe(false);
    expect(fake.pressTray("new-session")).toBe(false);
    expect(fake.trayUnhandled).toEqual(["show-window", "new-session"]);
    expect(commands).toHaveLength(4);

    off();
    expect(fake.trayActionListeners).toBe(0);
    adapter.dispose();
  });

  it("turns host refusals and exceptions into honest failed snapshots", async () => {
    const fake = createFakeDesktopHost();
    const adapter = createTrayAdapter(fake.scope.__DIRGHA_DESKTOP__!.tray);
    const state = {
      windowVisible: false,
      sessions: LIVE_SESSIONS,
      unread: 1,
      canCreateSession: true,
    };

    fake.failNextTrayApply("unsupported", "tray disabled in this shell");
    const unsupported = await adapter.sync(state);
    expect(unsupported.status).toBe("unsupported");
    expect(unsupported.reason).toBe("tray disabled in this shell");
    expect(unsupported.snapshot).toMatchObject({
      status: "unavailable",
      unavailableReason: "host-unsupported",
      messageKey: "notifications.tray.unsupported",
    });
    expect(unsupported.snapshot.indicator.visible).toBe(false);
    expect(adapter.snapshot().status).toBe("unavailable");

    fake.failNextTrayApply();
    const failed = await adapter.sync(state);
    expect(failed.status).toBe("failed");
    expect(failed.snapshot).toMatchObject({
      status: "unavailable",
      unavailableReason: "apply-failed",
      messageKey: "notifications.tray.failed",
    });

    const throwing: TrayNativeHost = {
      apply: () => {
        throw new Error("tray process crashed");
      },
      onAction: () => () => undefined,
    };
    const throwingAdapter = createTrayAdapter(throwing);
    const thrown = await throwingAdapter.sync(state);
    expect(thrown.status).toBe("failed");
    expect(thrown.reason).toBe("tray process crashed");
    expect(thrown.snapshot.unavailableReason).toBe("apply-failed");
  });

  it("handles an async host subscription and cleans it up on dispose", async () => {
    let cleanup = vi.fn();
    const listeners: ((command: TrayCommand) => void)[] = [];
    const host: TrayNativeHost = {
      apply: async () => ({ ok: true, value: { applied: true } }),
      onAction: async (listener) => {
        listeners.push(listener);
        return cleanup;
      },
    };
    const adapter = createTrayAdapter(host);
    const commands: TrayCommand[] = [];
    const off = adapter.onAction((command) => commands.push(command));
    await Promise.resolve();
    await Promise.resolve();
    const applied = await adapter.sync({
      windowVisible: true,
      sessions: [],
      unread: 1,
      canCreateSession: false,
    });
    expect(applied.status).toBe("applied");
    listeners[0]?.({ type: "open-notifications", unread: 1 });
    expect(commands).toEqual([{ type: "open-notifications", unread: 1 }]);
    off();
    expect(cleanup).toHaveBeenCalledTimes(1);
    cleanup = vi.fn();
    const offAgain = adapter.onAction(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    adapter.dispose();
    expect(cleanup).toHaveBeenCalledTimes(1);
    offAgain();
  });
});
