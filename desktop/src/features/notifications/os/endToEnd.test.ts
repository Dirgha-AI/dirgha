import { describe, expect, it, vi } from "vitest";

import { applyDeepLink, resolveDeepLink } from "../deepLink";
import type { OsNotificationRequest } from "../types";
import {
  createDesktopOsCoordinator,
  resolveDesktopOsHosts,
} from "./coordinator";
import {
  createDeepLinkPayload,
  encodeDeepLinkUri,
  parseDeepLinkUri,
  toNotificationTarget,
  type DeepLinkPayload,
} from "./deepLink";
import { createFakeDesktopHost } from "./fakeHost";
import type {
  OsClickResolution,
  OsDeliveryResult,
} from "./types";

const TARGET = {
  threadId: "thread-a",
  approvalId: "apr-1",
  turnId: "turn-1",
  itemId: "item-1",
};

const REQUEST: OsNotificationRequest = {
  id: "approval:apr-1",
  category: "approval",
  title: "Approval needed: bash",
  body: "Deploy check is waiting.",
  target: TARGET,
};

describe("delivery and click deep link against a fake host", () => {
  it("shows an alert, records it, and lands a click on the exact approval", async () => {
    const fake = createFakeDesktopHost();
    const records: { request: OsNotificationRequest; result: OsDeliveryResult }[] = [];
    const coordinator = createDesktopOsCoordinator(resolveDesktopOsHosts(fake.scope), {
      onRecord: (request, result) => records.push({ request, result }),
    });
    expect(coordinator.available).toEqual({ notifications: true, tray: true });

    const deepLinks: { payload: DeepLinkPayload; id: string }[] = [];
    coordinator.onDeepLink((payload, id) => deepLinks.push({ payload, id }));

    const result = await coordinator.notify(REQUEST);
    expect(result).toMatchObject({
      id: REQUEST.id,
      outcome: "shown",
      permission: "granted",
      inAppFallback: false,
    });
    expect(records).toHaveLength(1);
    expect(records[0]?.request).toBe(REQUEST);
    expect(records[0]?.result.outcome).toBe("shown");
    expect(fake.delivered).toHaveLength(1);
    expect(fake.delivered[0]?.deepLink).toEqual(createDeepLinkPayload(TARGET));

    expect(fake.click(REQUEST.id)).toBe(true);
    expect(deepLinks).toHaveLength(1);
    expect(deepLinks[0]?.id).toBe(REQUEST.id);
    const link = deepLinks[0]!.payload;

    // The payload survives the URI round trip a native shell might perform.
    const parsed = parseDeepLinkUri(encodeDeepLinkUri(link));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("unreachable");
    expect(parsed.payload).toEqual(link);

    // Existing deep-link resolver/apply turn the click into a focus + approval open.
    const plan = resolveDeepLink(toNotificationTarget(parsed.payload), {
      threads: [{ id: "thread-a" }, { id: "thread-other" }],
      selectedThreadId: "thread-other",
      destination: "threads",
    });
    expect(plan).toEqual({
      kind: "focus-thread",
      threadId: "thread-a",
      approvalId: "apr-1",
      turnId: "turn-1",
      itemId: "item-1",
      needsDestinationChange: false,
      alreadySelected: false,
    });
    const focused: string[] = [];
    const approvals: string[] = [];
    const outcome = await applyDeepLink(plan, {
      navigateToThreads: () => true,
      focusThread: (threadId) => {
        focused.push(threadId);
      },
      openApproval: (approvalId) => {
        approvals.push(approvalId);
      },
    });
    expect(outcome).toBe("focused");
    expect(focused).toEqual(["thread-a"]);
    expect(approvals).toEqual(["apr-1"]);
    coordinator.dispose();
  });

  it("keeps the in-app record when permission is denied and still updates the tray", async () => {
    const fake = createFakeDesktopHost({ permission: "denied" });
    const records: OsDeliveryResult[] = [];
    const trayResults: string[] = [];
    const coordinator = createDesktopOsCoordinator(resolveDesktopOsHosts(fake.scope), {
      onRecord: (_request, result) => records.push(result),
      onTraySync: (result) => trayResults.push(result.status),
    });
    const onDeepLink = vi.fn();
    coordinator.onDeepLink(onDeepLink);

    const result = await coordinator.notify(REQUEST);
    expect(result).toMatchObject({
      id: REQUEST.id,
      outcome: "denied",
      permission: "denied",
      inAppFallback: true,
      reason: "permission-denied",
    });
    expect(result.deepLink).toEqual(createDeepLinkPayload(TARGET));
    expect(records).toEqual([result]);
    expect(fake.showCalls).toHaveLength(0);
    expect(fake.delivered).toHaveLength(0);

    const sync = await coordinator.syncTray({
      windowVisible: true,
      sessions: [],
      unread: 1,
      canCreateSession: false,
    });
    expect(sync.status).toBe("applied");
    expect(trayResults).toEqual(["applied"]);
    const snapshot = coordinator.tray();
    expect(snapshot.status).toBe("ready");
    expect(snapshot.indicator).toMatchObject({ unread: 1, badge: 1, tone: "idle" });
    const openItem = snapshot.menu.find((item) => item.id === "open-notifications");
    expect(openItem).toMatchObject({
      kind: "action",
      label: "Open Notifications (1 unread)",
      enabled: true,
      command: { type: "open-notifications", unread: 1 },
    });

    expect(fake.click(REQUEST.id)).toBe(false);
    expect(onDeepLink).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it("renders honest unavailable states when the scope injects no native host", async () => {
    const coordinator = createDesktopOsCoordinator(resolveDesktopOsHosts({}));
    expect(coordinator.available).toEqual({ notifications: false, tray: false });
    expect(coordinator.tray()).toMatchObject({
      status: "unavailable",
      unavailableReason: "no-tray-host",
      messageKey: "notifications.tray.unavailable",
    });

    const records: OsDeliveryResult[] = [];
    const coordinatorWithRecord = createDesktopOsCoordinator(
      resolveDesktopOsHosts({ __DIRGHA_DESKTOP__: { notifications: {}, tray: {} } }),
      { onRecord: (_request, result) => records.push(result) },
    );
    expect(coordinatorWithRecord.available).toEqual({
      notifications: false,
      tray: false,
    });
    const result = await coordinatorWithRecord.notify(REQUEST);
    expect(result).toMatchObject({
      id: REQUEST.id,
      outcome: "unsupported",
      permission: "unsupported",
      inAppFallback: true,
      reason: "no-native-host",
    });
    expect(result.deepLink).toEqual(createDeepLinkPayload(TARGET));
    expect(records).toEqual([result]);

    const syncResults: string[] = [];
    const withSync = createDesktopOsCoordinator(resolveDesktopOsHosts({}), {
      onTraySync: (sync) => syncResults.push(sync.status),
    });
    const sync = await withSync.syncTray({
      windowVisible: false,
      sessions: [{ id: "s1", state: "running" }],
      unread: 2,
      canCreateSession: true,
    });
    expect(sync.status).toBe("unsupported");
    expect(sync.reason).toBe("no-tray-host");
    expect(sync.snapshot).toMatchObject({
      status: "unavailable",
      unavailableReason: "no-tray-host",
      messageKey: "notifications.tray.unavailable",
    });
    // Even without a tray, the desired toggle state is still data we can render.
    const show = sync.snapshot.menu.find((item) => item.id === "show-window");
    expect(show).toMatchObject({ kind: "action", enabled: true });
    expect(withSync.tray().status).toBe("unavailable");
    expect(syncResults).toEqual(["unsupported"]);

    const onDeepLink = vi.fn();
    const offLink = withSync.onDeepLink(onDeepLink);
    const offClick = withSync.onClick(() => undefined);
    const offTray = withSync.onTrayCommand(() => undefined);
    expect(() => {
      offLink();
      offClick();
      offTray();
      withSync.dispose();
      coordinator.dispose();
    }).not.toThrow();
    expect(onDeepLink).not.toHaveBeenCalled();
  });

  it("drives the background-session tray indicator and dispatches pure menu commands", async () => {
    const fake = createFakeDesktopHost();
    const coordinator = createDesktopOsCoordinator(resolveDesktopOsHosts(fake.scope));
    const commands: unknown[] = [];
    coordinator.onTrayCommand((command) => commands.push(command));

    const sync = await coordinator.syncTray({
      windowVisible: false,
      sessions: [
        { id: "s1", state: "running" },
        { id: "s2", state: "queued" },
        { id: "s3", state: "waiting-approval" },
        { id: "s4", state: "finished" },
      ],
      unread: 2,
      canCreateSession: true,
    });
    expect(sync.status).toBe("applied");
    const snapshot = fake.traySnapshot!;
    expect(snapshot).toMatchObject({
      status: "ready",
      unavailableReason: null,
      messageKey: null,
    });
    expect(snapshot.indicator).toMatchObject({
      visible: true,
      background: true,
      activeSessions: 3,
      running: 1,
      queued: 1,
      waitingApproval: 1,
      unread: 2,
      badge: 2,
      tone: "attention",
      tooltip: "Dirgha · 1 running · 1 queued · 1 waiting for approval · 2 unread",
      label: "Dirgha tray: 3 active, 1 waiting for approval, 2 unread",
    });
    expect(snapshot.menu[0]).toEqual({
      kind: "status",
      id: "background-status",
      label: "3 sessions running in background, 1 waiting for approval",
      enabled: false,
      command: null,
    });

    expect(fake.pressTray("show-window")).toBe(true);
    expect(fake.pressTray({ type: "quit", activeSessions: 3 })).toBe(true);
    expect(fake.pressTray("new-session")).toBe(true);
    expect(fake.pressTray("open-notifications")).toBe(true);
    expect(commands).toEqual([
      { type: "show-window" },
      { type: "quit", activeSessions: 3 },
      { type: "new-session" },
      { type: "open-notifications", unread: 2 },
    ]);

    const next = await coordinator.syncTray({
      windowVisible: true,
      sessions: [],
      unread: 0,
      canCreateSession: false,
    });
    expect(next.status).toBe("applied");
    expect(next.snapshot.indicator).toMatchObject({
      background: false,
      activeSessions: 0,
      tone: "idle",
      tooltip: "Dirgha",
      badge: 0,
    });
    expect(next.snapshot.menu.some((item) => item.id === "background-status")).toBe(false);
    expect(fake.pressTray("show-window")).toBe(false);
    expect(fake.pressTray("new-session")).toBe(false);
    expect(fake.trayUnhandled).toEqual(["show-window", "new-session"]);
    expect(commands).toHaveLength(4);

    // A raw host event still reaches listeners as pure data, even if disabled.
    fake.emitTrayCommand({ type: "new-session" });
    expect(commands.at(-1)).toEqual({ type: "new-session" });

    coordinator.dispose();
    expect(fake.trayActionListeners).toBe(0);
  });

  it("reports stale clicks after dismiss as unknown and strips the stored link", async () => {
    const fake = createFakeDesktopHost();
    const coordinator = createDesktopOsCoordinator(resolveDesktopOsHosts(fake.scope));
    const resolutions: OsClickResolution[] = [];
    const deepLinks: DeepLinkPayload[] = [];
    coordinator.onClick((resolution) => resolutions.push(resolution));
    coordinator.onDeepLink((payload) => deepLinks.push(payload));

    await coordinator.notify(REQUEST);
    const replacement: OsNotificationRequest = {
      ...REQUEST,
      body: "Updated",
      target: { threadId: "thread-b", approvalId: "apr-2" },
    };
    await coordinator.notify(replacement);
    expect(fake.delivered).toHaveLength(1);
    expect(fake.delivered[0]?.body).toBe("Updated");

    fake.click(REQUEST.id);
    expect(deepLinks).toEqual([createDeepLinkPayload(replacement.target)]);

    expect(await coordinator.dismiss(REQUEST.id)).toEqual({
      id: REQUEST.id,
      status: "dismissed",
    });
    expect(await coordinator.dismiss(REQUEST.id)).toMatchObject({ status: "absent" });
    expect(fake.delivered).toHaveLength(0);

    fake.forceClick(REQUEST.id);
    expect(resolutions.at(-1)).toEqual({
      kind: "unknown-notification",
      id: REQUEST.id,
    });
    expect(deepLinks).toHaveLength(1);
    coordinator.dispose();
  });

  it("flips from shown to denied when the OS permission changes between alerts", async () => {
    const fake = createFakeDesktopHost();
    const coordinator = createDesktopOsCoordinator(resolveDesktopOsHosts(fake.scope));
    expect((await coordinator.notify(REQUEST)).outcome).toBe("shown");

    fake.setPermission("denied");
    const second = await coordinator.notify({ ...REQUEST, id: "run:2" });
    expect(second).toMatchObject({
      outcome: "denied",
      inAppFallback: true,
      reason: "permission-denied",
    });
    expect(fake.delivered).toHaveLength(1);
    expect(fake.showCalls).toHaveLength(1);

    fake.setPermission("granted");
    const third = await coordinator.notify({ ...REQUEST, id: "run:3" });
    expect(third.outcome).toBe("shown");
    expect(fake.delivered).toHaveLength(2);
    coordinator.dispose();
  });
});
