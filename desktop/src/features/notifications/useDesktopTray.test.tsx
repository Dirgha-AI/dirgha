import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createFakeTrayHost } from "./tray";
import { useDesktopTray } from "./useDesktopTray";

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

describe("useDesktopTray", () => {
  it("mirrors unread and running work into the tray and forwards actions", () => {
    const host = createFakeTrayHost();
    const onShowWindow = vi.fn();
    const onNewSession = vi.fn();
    const onQuit = vi.fn();
    renderHook(() =>
      useDesktopTray({
        host,
        activeSessions: 2,
        unread: 3,
        canCreateSession: true,
        onShowWindow,
        onNewSession,
        onQuit,
      }),
    );
    expect(host.badge).toBe(3);
    expect(host.tooltip).toContain("2 sessions running");
    expect(host.menu.find((item) => item.action === "new-session")?.enabled).toBe(true);

    act(() => host.press("show"));
    act(() => host.press("new-session"));
    act(() => host.press("quit"));
    expect(onShowWindow).toHaveBeenCalledTimes(1);
    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(onQuit).toHaveBeenCalledTimes(1);
    expect(host.quitCalls).toBe(1);
  });

  it("marks itself backgrounded when the window is hidden, without stopping work", () => {
    const host = createFakeTrayHost();
    const { result } = renderHook(() =>
      useDesktopTray({
        host,
        activeSessions: 1,
        unread: 0,
        canCreateSession: true,
        onShowWindow: vi.fn(),
        onNewSession: vi.fn(),
        onQuit: vi.fn(),
      }),
    );
    expect(result.current.windowVisible).toBe(true);
    act(() => setVisibility("hidden"));
    expect(result.current.backgrounded).toBe(true);
    // The tray still offers the Session, and the run count is untouched.
    expect(host.menu.find((item) => item.action === "show")?.enabled).toBe(true);
    expect(host.tooltip).toContain("1 session running");
    act(() => setVisibility("visible"));
    expect(result.current.backgrounded).toBe(false);
  });
});
