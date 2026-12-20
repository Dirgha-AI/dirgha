import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { __resetEscapeLayersForTests } from "../../../app/escapeLayer";
import { initI18n } from "../../../app/i18n";
import { __resetDialogsForTests } from "../../../components/dialogStack";
import { NotificationInboxPage } from "./NotificationInboxPage";
import { entry, FakeClient, installWidth } from "./inboxTestSupport";

beforeAll(() => {
  initI18n();
});

beforeEach(() => {
  installWidth(1440);
});

afterEach(() => {
  cleanup();
  __resetEscapeLayersForTests();
  __resetDialogsForTests();
  Reflect.deleteProperty(window, "matchMedia");
});

describe("notification inbox widths", () => {
  it.each([
    [320, "compact"],
    [768, "medium"],
    [1440, "wide"],
  ])("renders the %ipx layout as %s with the same list", async (width, layout) => {
    installWidth(width as number);
    const client = new FakeClient([
      entry("a", { createdAt: 300 }),
      entry("b", { category: "runFinished", read: true, createdAt: 200 }),
    ]);
    const { container } = render(<NotificationInboxPage client={client} />);
    await screen.findByText("Approval needed: a");
    expect(
      container.querySelector(`[data-testid="notification-inbox-page"][data-layout="${layout}"]`),
    ).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });
});

describe("notification inbox list", () => {
  it("shows title, preview, kind, timestamp, read state and unread badge", async () => {
    const client = new FakeClient([
      entry("a", { createdAt: 300, body: "Deploy check is waiting." }),
      entry("b", { category: "runFinished", read: true, createdAt: 200 }),
      entry("c", { category: "error", body: "Connection refused.", createdAt: 100 }),
    ]);
    render(<NotificationInboxPage client={client} />);
    await screen.findByText("Approval needed: a");
    expect(screen.getByTestId("inbox-unread-badge").textContent).toBe("2");
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0].getAttribute("data-unread")).not.toBeNull();
    expect(rows[1].getAttribute("data-unread")).toBeNull();
    expect(within(rows[0]).getByText("Approval")).toBeTruthy();
    expect(within(rows[0]).getByText("Deploy check is waiting.")).toBeTruthy();
    expect(within(rows[0]).getByText("Approval needed: a")).toBeTruthy();
    expect(rows[0].querySelector("time")?.getAttribute("dateTime")).toBe(
      new Date(300).toISOString(),
    );
    expect(within(rows[1]).getByText("Run finished")).toBeTruthy();
    expect(within(rows[2]).getByText("Error")).toBeTruthy();
  });

  it("filters by unread and kind, searches, and states no matches honestly", async () => {
    const client = new FakeClient([
      entry("a", { title: "Approval needed: bash", body: "Deploy check", createdAt: 300 }),
      entry("b", {
        category: "runFinished",
        title: "Run finished",
        body: "Tests passed",
        read: true,
        createdAt: 200,
      }),
      entry("c", {
        category: "error",
        title: "Connection failed",
        body: "The deploy server refused",
        createdAt: 100,
      }),
    ]);
    render(<NotificationInboxPage client={client} />);
    await screen.findByText("Approval needed: bash");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "Unread" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Run finished" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("Tests passed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Errors" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("Connection failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approvals" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    const search = screen.getByRole("searchbox", { name: "Search notifications" });
    fireEvent.change(search, { target: { value: "DEPLOY" } });
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    fireEvent.change(search, { target: { value: "nothing-matches" } });
    expect(screen.getByText("No notifications match")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect((search as HTMLInputElement).value).toBe("");
  });

  it("marks read, unread and all read through the client contract", async () => {
    const client = new FakeClient([
      entry("a", { createdAt: 200 }),
      entry("b", { createdAt: 100, read: true }),
    ]);
    render(<NotificationInboxPage client={client} />);
    await screen.findByText("Approval needed: a");

    fireEvent.click(screen.getByRole("button", { name: "Mark as read: Approval needed: a" }));
    await waitFor(() => expect(screen.getByTestId("inbox-unread-badge").textContent).toBe("0"));
    expect(client.dispatch).toHaveBeenCalledWith({ type: "mark-read", id: "a" });
    const rows = screen.getAllByRole("listitem");
    expect(rows[0].getAttribute("data-unread")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Mark as unread: Approval needed: a" }));
    await waitFor(() => expect(screen.getByTestId("inbox-unread-badge").textContent).toBe("1"));
    expect(client.dispatch).toHaveBeenCalledWith({ type: "mark-unread", id: "a" });

    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(screen.getByTestId("inbox-unread-badge").textContent).toBe("0"));
    expect(client.dispatch).toHaveBeenCalledWith({ type: "mark-all-read" });
  });

  it("dismisses one and clears all only after confirmation", async () => {
    const client = new FakeClient([entry("a", { createdAt: 200 }), entry("b", { createdAt: 100 })]);
    render(<NotificationInboxPage client={client} />);
    await screen.findByText("Approval needed: a");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss Approval needed: a" }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    expect(client.dispatch).toHaveBeenCalledWith({ type: "dismiss", id: "a" });

    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    let dialog = await screen.findByRole("alertdialog", {
      name: "Clear all notifications?",
    });
    expect(within(dialog).getByText(/Dismiss all 1 notifications/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(client.dispatch).not.toHaveBeenCalledWith({ type: "clear" });

    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    dialog = await screen.findByRole("alertdialog", {
      name: "Clear all notifications?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear all" }));
    await screen.findByText("No notifications yet");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(client.dispatch).toHaveBeenCalledWith({ type: "clear" });
  });

  it("shows an empty state without inventing notifications", async () => {
    const client = new FakeClient([]);
    render(<NotificationInboxPage client={client} />);
    await screen.findByText("No notifications yet");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    expect(screen.getByTestId("inbox-unread-badge").textContent).toBe("0");
  });
});
