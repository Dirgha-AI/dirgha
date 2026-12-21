import { describe, expect, it, vi } from "vitest";

import {
  activeSessionCount,
  createFakeTrayHost,
  createTrayController,
  EMPTY_TRAY_STATE,
  resolveTrayHost,
  shouldKeepRunning,
  trayMenu,
  trayTooltip,
  type BackgroundSession,
  type TrayState,
} from "./tray";

function state(patch: Partial<TrayState> = {}): TrayState {
  return { ...EMPTY_TRAY_STATE, ...patch };
}

function session(id: string, run: BackgroundSession["state"]): BackgroundSession {
  return { id, state: run };
}

describe("tray menu model", () => {
  it("offers show only while the window is hidden", () => {
    expect(trayMenu(state({ windowVisible: true })).find((item) => item.action === "show")?.enabled).toBe(false);
    expect(trayMenu(state({ windowVisible: false })).find((item) => item.action === "show")?.enabled).toBe(true);
  });

  it("gates a new Session on the workspace being able to create one", () => {
    expect(trayMenu(state()).find((item) => item.action === "new-session")?.enabled).toBe(false);
    expect(
      trayMenu(state({ canCreateSession: true })).find((item) => item.action === "new-session")?.enabled,
    ).toBe(true);
  });

  it("always offers quit and counts running work in the tooltip", () => {
    expect(trayMenu(state()).find((item) => item.action === "quit")?.enabled).toBe(true);
    expect(trayTooltip(state({ windowVisible: true }))).toBe("Dirgha");
    expect(
      trayTooltip(state({ windowVisible: false, activeSessions: 2, unread: 3 })),
    ).toBe("Dirgha · 2 sessions running · 3 unread");
    expect(trayTooltip(state({ windowVisible: false, activeSessions: 1 }))).toContain(
      "1 session running",
    );
  });
});

describe("tray controller against a fake tray", () => {
  it("mirrors state into the host and dispatches menu actions", () => {
    const host = createFakeTrayHost();
    const handlers = { showWindow: vi.fn(), newSession: vi.fn(), quit: vi.fn() };
    const controller = createTrayController(host, handlers);

    controller.sync(state({ windowVisible: false, unread: 4, canCreateSession: true }));
    expect(host.badge).toBe(4);
    expect(host.tooltip).toContain("4 unread");
    expect(host.menu.find((item) => item.action === "show")?.enabled).toBe(true);

    host.press("show");
    host.press("new-session");
    host.press("quit");
    expect(handlers.showWindow).toHaveBeenCalledTimes(1);
    expect(handlers.newSession).toHaveBeenCalledTimes(1);
    expect(handlers.quit).toHaveBeenCalledTimes(1);
    expect(host.quitCalls).toBe(1);
    controller.dispose();
    expect(host.actionListeners).toBe(0);
  });

  it("does not start a Session from a disabled menu item", () => {
    const host = createFakeTrayHost();
    const handlers = { showWindow: vi.fn(), newSession: vi.fn(), quit: vi.fn() };
    const controller = createTrayController(host, handlers);
    controller.sync(state({ canCreateSession: false }));
    host.press("new-session");
    expect(handlers.newSession).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("resolves to a no-op host when the shell injects no tray", () => {
    const host = resolveTrayHost({});
    expect(() => {
      host.setMenu([]);
      host.setBadge(1);
      host.setTooltip("x");
      const stop = host.onAction(() => undefined);
      stop();
    }).not.toThrow();
  });

  it("adapts the injected OS tray host ({apply,onAction}) without throwing", () => {
    const applied: unknown[] = [];
    const emitter: { fn: ((command: { type: string }) => void) | null } = {
      fn: null,
    };
    const scope = {
      __DIRGHA_DESKTOP__: {
        tray: {
          apply: (snapshot: unknown) => {
            applied.push(snapshot);
            return { ok: true };
          },
          onAction: (listener: (command: { type: string }) => void) => {
            emitter.fn = listener;
            return () => undefined;
          },
        },
      },
    };
    const host = resolveTrayHost(scope);
    const handlers = { showWindow: vi.fn(), newSession: vi.fn(), quit: vi.fn() };
    const controller = createTrayController(host, handlers);
    expect(() =>
      controller.sync(
        state({ windowVisible: false, unread: 2, canCreateSession: true }),
      ),
    ).not.toThrow();
    expect(applied.length).toBeGreaterThan(0);
    emitter.fn?.({ type: "show-window" });
    emitter.fn?.({ type: "new-session" });
    emitter.fn?.({ type: "quit" });
    expect(handlers.showWindow).toHaveBeenCalledTimes(1);
    expect(handlers.newSession).toHaveBeenCalledTimes(1);
    expect(handlers.quit).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
});

describe("background sessions", () => {
  const running = session("s1", "running");
  const waiting = session("s2", "waiting-approval");
  const idle = session("s3", "idle");

  it("counts only live runs", () => {
    expect(activeSessionCount([running, waiting, idle])).toBe(2);
    expect(activeSessionCount([idle])).toBe(0);
  });

  it("keeps a run alive when the window is hidden", () => {
    expect(shouldKeepRunning(running, { windowVisible: false, quitting: false })).toBe(true);
    expect(shouldKeepRunning(waiting, { windowVisible: false, quitting: false })).toBe(true);
    expect(shouldKeepRunning(idle, { windowVisible: false, quitting: false })).toBe(false);
  });

  it("ends nothing on visibility, and everything on quit", () => {
    expect(shouldKeepRunning(running, { windowVisible: true, quitting: false })).toBe(true);
    expect(shouldKeepRunning(running, { windowVisible: false, quitting: true })).toBe(false);
  });
});
