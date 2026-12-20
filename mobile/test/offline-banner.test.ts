import { afterEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "../www/i18n/i18n.js";
import { renderMobileShell } from "../www/ui/shell.js";

const T_RUNS = Date.parse("2026-12-19T10:00:00.000Z");
const T_APPROVALS = Date.parse("2026-12-19T10:05:00.000Z");

function mount(): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  return container;
}

afterEach(() => {
  document.body.innerHTML = "";
});

function i18n() {
  return createI18n({ locale: "en", onMissingKey: () => {} });
}

describe("offline fallback banner", () => {
  it("shows cached runs and approvals with an explicit saved-at banner", () => {
    const container = mount();
    const t = i18n();
    const onRefresh = vi.fn();
    const result = renderMobileShell(
      container,
      {
        i18n: t,
        theme: "system",
        runs: {
          status: "offline",
          savedAt: T_RUNS,
          items: [
            {
              id: "run-1",
              title: "Fix parser",
              status: "running",
              updatedAt: "2026-12-19T09:50:00.000Z",
            },
          ],
        },
        approvals: {
          status: "offline",
          savedAt: T_APPROVALS,
          items: [
            {
              id: "apr-1",
              action: "shell",
              target: "npm test",
              status: "pending",
              expiresAt: "2026-12-19T11:00:00.000Z",
            },
          ],
        },
      },
      { onRefresh },
    );

    const banner = container.querySelector(".m-banner");
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute("role")).toBe("status");
    expect(banner?.getAttribute("aria-live")).toBe("polite");
    expect(banner?.classList.contains("m-banner--offline")).toBe(true);
    const expectedTime = t.formatDateTime(T_RUNS);
    expect(banner?.querySelector(".m-banner-text")?.textContent).toBe(
      `Offline - showing saved data from ${expectedTime}`,
    );
    expect(result.banner.kind).toBe("offline");
    expect(result.banner.savedAt).toBe(T_RUNS);

    expect(container.querySelector(".m-run-title")?.textContent).toBe("Fix parser");
    expect(container.querySelector(".m-approval-action")?.textContent).toBe("shell");
    expect(container.querySelector(".m-approval-target")?.textContent).toBe("npm test");
    expect(container.querySelector(".m-runs-meta")?.textContent).toBe(
      `Saved ${t.formatDateTime(T_RUNS)}`,
    );
    expect(container.querySelector(".m-approvals-meta")?.textContent).toBe(
      `Saved ${t.formatDateTime(T_APPROVALS)}`,
    );

    const retry = container.querySelector(".m-refresh");
    expect(retry?.textContent).toBe("Retry");
    (retry as HTMLButtonElement).click();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("shows a live banner without a retry action when both lists are fresh", () => {
    const container = mount();
    const t = i18n();
    const onRefresh = vi.fn();
    renderMobileShell(
      container,
      {
        i18n: t,
        runs: { status: "live", savedAt: T_RUNS, items: [] },
        approvals: { status: "live", savedAt: T_RUNS, items: [] },
      },
      { onRefresh },
    );
    expect(container.querySelector(".m-banner--live")).not.toBeNull();
    expect(container.querySelector(".m-banner-text")?.textContent).toBe("Live - up to date");
    expect(container.querySelector(".m-refresh")).toBeNull();
    expect(container.querySelector(".m-runs-meta")?.textContent).toBe("");
    expect(container.querySelector(".m-section--runs")?.textContent ?? "").toContain("No runs yet.");
  });

  it("explains why no cached data is available when offline without a cache", () => {
    const container = mount();
    const t = i18n();
    renderMobileShell(container, {
      i18n: t,
      runs: { status: "unavailable", items: [], reason: "expired" },
      approvals: { status: "unavailable", items: [], reason: "version-mismatch" },
    });
    const banner = container.querySelector(".m-banner");
    expect(banner?.classList.contains("m-banner--unavailable")).toBe(true);
    expect(banner?.querySelector(".m-banner-text")?.textContent).toBe(
      "Offline - no saved data available",
    );
    expect(banner?.querySelector(".m-banner-reason")?.textContent).toBe(
      "Saved data expired.",
    );
    expect(container.textContent).toContain("Saved data expired.");
    expect(container.textContent).toContain("Saved data was cleared after an app update.");
    expect(container.querySelector(".m-run-row")).toBeNull();
  });

  it("keeps cached rows when one list is offline and the other has no cache", () => {
    const container = mount();
    const t = i18n();
    renderMobileShell(container, {
      i18n: t,
      runs: {
        status: "offline",
        savedAt: T_RUNS,
        items: [{ id: "r1", title: "Cached run", status: "succeeded" }],
      },
      approvals: { status: "unavailable", items: [], reason: "miss" },
    });
    expect(container.querySelector(".m-banner--offline")).not.toBeNull();
    expect(container.querySelector(".m-run-title")?.textContent).toBe("Cached run");
    expect(container.textContent).toContain("No saved data yet.");
  });

  it("triggers theme changes from the header toggle", () => {
    const container = mount();
    const onToggleTheme = vi.fn();
    renderMobileShell(
      container,
      {
        i18n: i18n(),
        theme: "dark",
        runs: { status: "live", savedAt: T_RUNS, items: [] },
        approvals: { status: "live", savedAt: T_RUNS, items: [] },
      },
      { onToggleTheme },
    );
    const toggle = container.querySelector(".m-theme-toggle") as HTMLButtonElement;
    expect(toggle.textContent).toBe("Theme: Dark");
    toggle.click();
    expect(onToggleTheme).toHaveBeenCalledTimes(1);
  });
});

describe("320px layout DOM", () => {
  it("renders a single-column shell with no inline widths or non-button controls", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 320 });
    const container = mount();
    const longTitle = "A very long run title that must wrap at three hundred and twenty pixels";
    const longTarget = "a-very-long-target-path/that/also/must/wrap/without/overflowing";
    renderMobileShell(
      container,
      {
        i18n: i18n(),
        runs: {
          status: "offline",
          savedAt: T_RUNS,
          items: [
            { id: "r1", title: longTitle, status: "running", branch: "feature/mobile-320px" },
            { id: "r2", title: "Second run", status: "queued" },
          ],
        },
        approvals: {
          status: "offline",
          savedAt: T_APPROVALS,
          items: [
            { id: "a1", action: "shell", target: longTarget, status: "pending" },
          ],
        },
      },
      { onRefresh: () => {} },
    );

    const app = container.querySelector(".m-app");
    expect(app).not.toBeNull();
    expect(app?.getAttribute("data-testid")).toBe("mobile-shell");
    expect(container.querySelectorAll(".m-section")).toHaveLength(2);
    expect(container.querySelectorAll(".m-run-row")).toHaveLength(2);
    expect(container.querySelectorAll(".m-approval-row")).toHaveLength(1);
    expect(container.querySelector(".m-run-title")?.textContent).toBe(longTitle);
    expect(container.querySelector(".m-approval-target")?.textContent).toBe(longTarget);
    expect(container.querySelectorAll("[style]")).toHaveLength(0);

    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.length).toBeGreaterThanOrEqual(5);
    for (const button of buttons) {
      expect(button.getAttribute("type")).toBe("button");
    }
  });
});
