import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __resetEscapeLayersForTests } from "../../app/escapeLayer";
import { initI18n } from "../../app/i18n";
import { __resetDialogsForTests } from "../../components/dialogStack";
import { NotificationCenter, type NotificationCenterProps } from "./NotificationCenter";
import type { NotificationEntry } from "./notificationCenter.logic";

beforeAll(() => {
  initI18n();
});

afterEach(() => {
  cleanup();
  __resetEscapeLayersForTests();
  __resetDialogsForTests();
  Reflect.deleteProperty(window, "matchMedia");
});

/** Simulate a window width: the shell's two max-width queries answer it. */
function installWidth(width: number) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const limit = /max-width:\s*(\d+)px/.exec(query);
      return {
        matches: limit ? width <= Number(limit[1]) : false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

function entry(id: string, patch: Partial<NotificationEntry> = {}): NotificationEntry {
  return {
    id,
    category: "approval",
    title: `Approval needed: ${id}`,
    body: `Thread ${id} is waiting.`,
    target: { threadId: `thread-${id}`, approvalId: id },
    createdAt: new Date(2026, 11, 19, 12, 0).getTime(),
    read: false,
    ...patch,
  };
}

function props(patch: Partial<NotificationCenterProps> = {}): NotificationCenterProps {
  return {
    center: { entries: [entry("a"), entry("b", { category: "runFinished", read: true })] },
    permission: "granted",
    onMarkRead: vi.fn(),
    onMarkAllRead: vi.fn(),
    onDismiss: vi.fn(),
    onClear: vi.fn(),
    onOpen: vi.fn(),
    ...patch,
  };
}

function openCenter(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: /Notifications/ }));
  return screen.getByRole("dialog", { name: "Notifications" });
}

describe("NotificationCenter", () => {
  it.each([
    [600, "narrow"],
    [900, "medium"],
    [1400, "wide"],
  ])("renders every entry at %ipx (data-width=%s)", (width, expected) => {
    installWidth(width as number);
    const { container } = render(<NotificationCenter {...props()} />);
    const panel = openCenter();
    expect(container.querySelector(`[data-width="${expected}"]`)).toBeTruthy();
    const list = within(panel).getByRole("list", { name: "Notification list" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByText("Approval needed: a")).toBeTruthy();
    expect(within(list).getByText("Approval needed: b")).toBeTruthy();
  });

  it("announces the unread count on the trigger and caps the badge", () => {
    const entries = Array.from({ length: 12 }, (_, index) => entry(`e-${index}`));
    render(<NotificationCenter {...props({ center: { entries } })} />);
    const trigger = screen.getByRole("button", { name: "Notifications, 12 unread" });
    expect(trigger.querySelector("[data-unread]")?.textContent).toBe("9+");
  });

  it("marks an entry read and opens its target", () => {
    const onMarkRead = vi.fn();
    const onOpen = vi.fn();
    render(<NotificationCenter {...props({ onMarkRead, onOpen })} />);
    const panel = openCenter();
    fireEvent.click(within(panel).getByRole("button", { name: "Open Approval needed: a" }));
    expect(onMarkRead).toHaveBeenCalledWith("a");
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
  });

  it("marks all read, dismisses one and clears all", () => {
    const onMarkAllRead = vi.fn();
    const onDismiss = vi.fn();
    const onClear = vi.fn();
    render(
      <NotificationCenter {...props({ onMarkAllRead, onDismiss, onClear })} />,
    );
    const panel = openCenter();
    fireEvent.click(within(panel).getByRole("button", { name: "Mark all read" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Dismiss Approval needed: a" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Clear all" }));
    expect(onMarkAllRead).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledWith("a");
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("states a denied permission plainly while keeping the entries", () => {
    render(<NotificationCenter {...props({ permission: "denied" })} />);
    const panel = openCenter();
    expect(within(panel).getByRole("status").textContent).toContain(
      "Desktop alerts are blocked. Notifications stay in this list.",
    );
    expect(within(panel).getAllByRole("listitem")).toHaveLength(2);
  });

  it("states an unsupported host plainly", () => {
    render(<NotificationCenter {...props({ permission: "unsupported" })} />);
    expect(
      within(openCenter()).getByRole("status").textContent,
    ).toContain("This host has no desktop alerts.");
  });

  it("offers to ask for permission on a user gesture when it is still default", () => {
    const onRequestPermission = vi.fn();
    render(
      <NotificationCenter
        {...props({ permission: "default", onRequestPermission })}
      />,
    );
    const panel = openCenter();
    expect(within(panel).getByRole("status").textContent).toContain(
      "Desktop alerts are off until you allow them.",
    );
    fireEvent.click(within(panel).getByRole("button", { name: "Enable" }));
    expect(onRequestPermission).toHaveBeenCalledTimes(1);
  });

  it("shows an empty state and disables the bulk actions", () => {
    render(<NotificationCenter {...props({ center: { entries: [] } })} />);
    const panel = openCenter();
    expect(within(panel).getByText(/Nothing waiting/)).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Mark all read" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(within(panel).getByRole("button", { name: "Clear all" })).toHaveProperty(
      "disabled",
      true,
    );
  });
});
