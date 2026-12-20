import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetEscapeLayersForTests } from "../../../app/escapeLayer";
import { initI18n } from "../../../app/i18n";
import { __resetDialogsForTests } from "../../../components/dialogStack";
import { createLocalNotificationInboxClient, type InboxStorage } from "./inboxStore";
import { NotificationInboxPage } from "./NotificationInboxPage";
import { entry, FakeClient, installWidth, memoryStorage } from "./inboxTestSupport";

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

describe("notification inbox deep links", () => {
  it("opens the related session/file the payload carries and marks it read", async () => {
    const onOpen = vi.fn();
    const sessionEntry = entry("a", {
      title: "Approval needed: bash",
      target: { threadId: "thread-a", approvalId: "apr-1", filePath: "src/app.ts" },
    });
    const fileEntry = entry("f", {
      category: "error",
      title: "Log needs review",
      read: true,
      target: { filePath: "logs/run.txt" },
    });
    const plain = entry("p", {
      category: "runFinished",
      title: "Nightly summary",
      read: true,
      target: undefined,
    });
    const client = new FakeClient([sessionEntry, fileEntry, plain]);
    render(<NotificationInboxPage client={client} onOpen={onOpen} />);
    await screen.findByText("Approval needed: bash");

    const sessionRow = screen.getByText("Approval needed: bash").closest("li") as HTMLElement;
    expect(sessionRow.querySelector('[data-deep-link="session:thread-a"]')).toBeTruthy();
    fireEvent.click(within(sessionRow).getByRole("button", { name: "Open session: Approval needed: bash" }));
    expect(onOpen).toHaveBeenCalledWith(sessionEntry, {
      kind: "session",
      threadId: "thread-a",
      filePath: "src/app.ts",
      approvalId: "apr-1",
    });
    await waitFor(() =>
      expect(client.dispatch).toHaveBeenCalledWith({ type: "mark-read", id: "a" }),
    );

    const fileRow = screen.getByText("Log needs review").closest("li") as HTMLElement;
    expect(fileRow.querySelector('[data-deep-link="file:logs/run.txt"]')).toBeTruthy();
    fireEvent.click(within(fileRow).getByRole("button", { name: "Open file: Log needs review" }));
    expect(onOpen).toHaveBeenCalledWith(fileEntry, {
      kind: "file",
      filePath: "logs/run.txt",
    });

    const plainRow = screen.getByText("Nightly summary").closest("li") as HTMLElement;
    expect(plainRow.querySelector("[data-deep-link]")).toBeNull();
    fireEvent.click(within(plainRow).getByRole("button", { name: "Nightly summary" }));
    expect(onOpen).toHaveBeenCalledTimes(2);
  });
});

describe("notification inbox corrupt and failure states", () => {
  it("drops corrupt stored records and counts them without crashing", async () => {
    const storage = memoryStorage([
      entry("a", { title: "Recovered notification" }),
      { id: "bad", title: "Broken" },
      { ...entry("bad2"), category: "unknown" },
    ]);
    const client = createLocalNotificationInboxClient(storage);
    render(<NotificationInboxPage client={client} />);
    await screen.findByText("Recovered notification");
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(
      screen.getByText("2 corrupt notification records were dropped while reading the store."),
    ).toBeTruthy();
  });

  it("states an unreadable payload honestly as empty with one dropped record", async () => {
    const storage: InboxStorage = {
      getItem: () => "{not valid json",
      setItem: () => undefined,
    };
    const client = createLocalNotificationInboxClient(storage);
    render(<NotificationInboxPage client={client} />);
    await screen.findByText("No notifications yet");
    expect(
      screen.getByText("1 corrupt notification record was dropped while reading the store."),
    ).toBeTruthy();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("shows an offline state with no list and recovers on retry", async () => {
    const client = new FakeClient([]);
    client.loadResult = {
      kind: "offline",
      message: "The local notification store is unavailable.",
    };
    render(<NotificationInboxPage client={client} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Notifications are offline");
    expect(alert.textContent).toContain("The local notification store is unavailable.");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);

    client.loadResult = null;
    client.entries = [entry("a")];
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Approval needed: a");
    expect(alert.isConnected).toBe(false);
  });

  it("shows an error state with no fabricated entries", async () => {
    const client = new FakeClient([]);
    client.loadResult = { kind: "error", message: "Disk read failed." };
    render(<NotificationInboxPage client={client} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not read notifications");
    expect(alert.textContent).toContain("Disk read failed.");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });
});

describe("notification inbox keyboard flow", () => {
  it("moves with arrows/Home/End, opens on Enter and dismisses on Delete", async () => {
    const onOpen = vi.fn();
    const client = new FakeClient([
      entry("a", { createdAt: 300, title: "First" }),
      entry("b", { createdAt: 200, title: "Second" }),
      entry("c", { createdAt: 100, title: "Third" }),
    ]);
    render(<NotificationInboxPage client={client} onOpen={onOpen} />);
    await screen.findByText("First");

    const getMain = (title: string) =>
      screen
        .getByText(title)
        .closest("li")
        ?.querySelector("[data-inbox-row-main]") as HTMLButtonElement;
    const first = getMain("First");
    const second = getMain("Second");
    const third = getMain("Third");

    first.focus();
    fireEvent.focus(first);
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: "End" });
    expect(document.activeElement).toBe(third);
    fireEvent.keyDown(third, { key: "Home" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);

    fireEvent.keyDown(second, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ id: "b" }),
      expect.objectContaining({ kind: "session", threadId: "thread-b" }),
    );
    await waitFor(() =>
      expect(client.dispatch).toHaveBeenCalledWith({ type: "mark-read", id: "b" }),
    );

    fireEvent.keyDown(second, { key: "Delete" });
    await waitFor(() => expect(screen.queryByText("Second")).toBeNull());
    expect(client.dispatch).toHaveBeenCalledWith({ type: "dismiss", id: "b" });
    await waitFor(() => expect(document.activeElement).toBe(getMain("Third")));
  });
});
