import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DESKTOP_SETTINGS_KEY } from "../../../app/settings/store";
import styles from "../../management/ManagementWorkspace.module.css";
import {
  DEFAULT_NOTIFICATION_PREFS,
  DEFAULT_QUIET_HOURS,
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
  it("renders the preferences with their defaults", () => {
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Approval requests/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/Run finished/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/Errors/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/Sound/)).toHaveProperty("checked", false);
    expect(screen.getByLabelText(/Silence desktop alerts/)).toHaveProperty("checked", false);
    expect(screen.getByLabelText(/From/)).toHaveProperty("disabled", true);
    expect(screen.getByLabelText(/To/)).toHaveProperty("disabled", true);

    for (const name of [
      /Approval requests/,
      /Run finished/,
      /Errors/,
      /Sound/,
    ]) {
      expect(
        screen.getByLabelText(name).closest("label")?.classList.contains(
          styles.checkboxField,
        ),
      ).toBe(true);
    }
    const quietHoursLabel = screen
      .getByLabelText(/Silence desktop alerts/)
      .closest("label");
    expect(quietHoursLabel?.classList.contains(styles.checkboxField)).toBe(true);
    expect(quietHoursLabel?.classList.contains(styles.wideField)).toBe(true);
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

  it("persists quiet hours and their window through the same envelope", () => {
    const { unmount } = render(<NotificationsSection />);
    fireEvent.click(screen.getByLabelText(/Silence desktop alerts/));
    fireEvent.change(screen.getByLabelText(/From/), { target: { value: "21:15" } });
    fireEvent.change(screen.getByLabelText(/To/), { target: { value: "06:45" } });
    const stored = loadNotificationPrefs(window.localStorage);
    expect(stored.quietHours).toEqual({ enabled: true, start: "21:15", end: "06:45" });
    expect(window.localStorage.getItem(DESKTOP_SETTINGS_KEY)).toContain(
      '"notifications.quietHours.enabled":true',
    );
    unmount();
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Silence desktop alerts/)).toHaveProperty("checked", true);
    expect(screen.getByLabelText(/From/)).toHaveProperty("value", "21:15");
    expect(screen.getByLabelText(/To/)).toHaveProperty("value", "06:45");
    expect(screen.getByLabelText(/From/)).toHaveProperty("disabled", false);
  });

  it("falls back to defaults when the stored envelope is corrupt", () => {
    window.localStorage.setItem(DESKTOP_SETTINGS_KEY, "{not json");
    expect(loadNotificationPrefs(window.localStorage)).toEqual(
      DEFAULT_NOTIFICATION_PREFS,
    );
    render(<NotificationsSection />);
    expect(screen.getByLabelText(/Approval requests/)).toHaveProperty("checked", true);
  });

  it("keeps known fields when the legacy blob is partial", () => {
    window.localStorage.setItem(
      NOTIFICATION_PREFS_KEY,
      JSON.stringify({ sound: true }),
    );
    const prefs = loadNotificationPrefs(window.localStorage);
    expect(prefs.sound).toBe(true);
    expect(prefs.approvals).toBe(true);
    expect(prefs.quietHours).toEqual(DEFAULT_QUIET_HOURS);
  });
});