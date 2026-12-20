import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DESKTOP_SETTINGS_KEY } from "../../../app/settings/store";
import {
  DEFAULT_NOTIFICATION_PREFS,
  loadNotificationPrefs,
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
  it("renders the four preferences from the desktop settings schema", () => {
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Approval requests/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/Task completion/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/Errors/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/Sound/)).toHaveProperty("checked", false);
  });

  it("persists a toggle and reads it back on remount", () => {
    const { unmount } = render(<NotificationsSection />);
    fireEvent.click(screen.getByLabelText(/Approval requests/));
    expect(loadNotificationPrefs(window.localStorage).approvals).toBe(false);
    // One envelope for every desktop preference, not one key per feature.
    expect(window.localStorage.getItem(DESKTOP_SETTINGS_KEY)).toContain(
      '"notifications.approvals":false',
    );
    unmount();
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Approval requests/)).toHaveProperty("checked", false);
  });

  it("falls back to defaults when the stored envelope is corrupt", () => {
    window.localStorage.setItem(DESKTOP_SETTINGS_KEY, "{not json");
    expect(loadNotificationPrefs(window.localStorage)).toEqual(
      DEFAULT_NOTIFICATION_PREFS,
    );
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Approval requests/)).toHaveProperty("checked", true);
  });

  it("keeps known fields when stored JSON is partial", () => {
    window.localStorage.setItem(
      "dirgha.notificationPrefs.v1",
      JSON.stringify({ sound: true }),
    );
    const prefs = loadNotificationPrefs(window.localStorage);
    expect(prefs.sound).toBe(true);
    expect(prefs.approvals).toBe(true);
  });
});
