import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadNotificationPrefs,
  NOTIFICATION_PREFS_KEY,
  NotificationsSection,
} from "./NotificationsSection";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("NotificationsSection", () => {
  it("renders the four preferences with their defaults", () => {
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Approval requests/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/Task completion/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/Errors/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/Sound/)).toHaveProperty("checked", false);
  });

  it("persists a toggle and reads it back on remount", () => {
    const { unmount } = render(<NotificationsSection />);
    fireEvent.click(screen.getByLabelText(/Approval requests/));
    const stored = JSON.parse(window.localStorage.getItem(NOTIFICATION_PREFS_KEY) ?? "{}") as Record<
      string,
      unknown
    >;
    expect(stored.approvals).toBe(false);
    unmount();
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Approval requests/)).toHaveProperty("checked", false);
  });

  it("falls back to defaults when stored JSON is corrupt", () => {
    window.localStorage.setItem(NOTIFICATION_PREFS_KEY, "{not json");
    expect(loadNotificationPrefs(window.localStorage)).toEqual({
      approvals: true,
      taskComplete: true,
      errors: true,
      sound: false,
    });
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Approval requests/)).toHaveProperty("checked", true);
  });

  it("keeps known fields when stored JSON is partial", () => {
    window.localStorage.setItem(NOTIFICATION_PREFS_KEY, JSON.stringify({ sound: true }));
    const prefs = loadNotificationPrefs(window.localStorage);
    expect(prefs.sound).toBe(true);
    expect(prefs.approvals).toBe(true);
  });
});
