import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { ComputerUsePanel, computerLayout } from "./ComputerUsePanel";
import { FakeDesktopSavvyClient } from "./fakeSavvyClient";

initI18n();

const FIXTURE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

beforeEach(() => {
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1024,
  });
});

function setWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
}

describe("ComputerUsePanel", () => {
  it("maps viewport widths onto three layouts", () => {
    expect(computerLayout(420)).toBe("narrow");
    expect(computerLayout(800)).toBe("medium");
    expect(computerLayout(1400)).toBe("wide");
  });

  it.each([
    [420, "narrow"],
    [800, "medium"],
    [1400, "wide"],
  ])("renders the computer-use state at %ipx (%s)", async (width, layout) => {
    setWidth(width);
    const fake = new FakeDesktopSavvyClient();
    const { container } = render(<ComputerUsePanel client={fake} />);
    await waitFor(() =>
      expect(screen.getByText("Dirgha Computer Use engine available")).toBeTruthy(),
    );
    const root = container.querySelector("[data-layout]");
    expect(root?.getAttribute("data-layout")).toBe(layout);
    expect(root?.getAttribute("data-engine-available")).toBe("true");
    expect(screen.getByLabelText("Task intent")).toBeTruthy();
    expect(screen.getByText("No events yet.")).toBeTruthy();
    expect(screen.getByText("No screenshots captured yet.")).toBeTruthy();
  });

  it("starts a desktop task, shows agent control, and stops it", async () => {
    const fake = new FakeDesktopSavvyClient();
    render(<ComputerUsePanel client={fake} />);
    await waitFor(() =>
      expect(screen.getByText("Dirgha Computer Use engine available")).toBeTruthy(),
    );
    fireEvent.change(screen.getByLabelText("Task intent"), {
      target: { value: "File the invoice" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start task" }));
    await waitFor(() => expect(screen.getByText("Agent is driving")).toBeTruthy());
    expect(fake.calls).toContain("startTask");
    expect(screen.getByText("desktop-task-1 · desktop")).toBeTruthy();
    expect(screen.getByText("started desktop task")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Take over" }));
    await waitFor(() => expect(screen.getByText("Agent paused — you have control")).toBeTruthy());
    expect(fake.calls).toContain("pause");

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.getByText("Task stopped")).toBeTruthy());
    expect(fake.calls).toContain("stop");
  });

  it("lists pending approvals and sends approve/deny decisions", async () => {
    const fake = new FakeDesktopSavvyClient();
    render(<ComputerUsePanel client={fake} />);
    await waitFor(() =>
      expect(screen.getByText("Dirgha Computer Use engine available")).toBeTruthy(),
    );
    fireEvent.change(screen.getByLabelText("Task intent"), {
      target: { value: "Submit the form" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start task" }));
    await waitFor(() => expect(screen.getByText("Agent is driving")).toBeTruthy());

    fake.emitApprovalRequest("desktop-task-1", {
      id: "approval-1",
      action: "submit payment",
      risk: "spend",
      summary: "Submit a payment of $40",
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(screen.getByText("Pending approvals")).toBeTruthy(),
    );
    expect(screen.getByText("submit payment")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => expect(fake.calls).toContain("respond"));
    await waitFor(() =>
      expect(screen.queryByText("submit payment")).toBeNull(),
    );
  });

  it("approves a destructive request and records the decision", async () => {
    const fake = new FakeDesktopSavvyClient();
    render(<ComputerUsePanel client={fake} />);
    await waitFor(() =>
      expect(screen.getByText("Dirgha Computer Use engine available")).toBeTruthy(),
    );
    fireEvent.change(screen.getByLabelText("Task intent"), {
      target: { value: "Clean up" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start task" }));
    await waitFor(() => expect(screen.getByText("Agent is driving")).toBeTruthy());
    fake.emitApprovalRequest("desktop-task-1", {
      id: "approval-2",
      action: "delete draft",
      risk: "destructive",
      summary: "Delete the draft document",
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.getByText("delete draft")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByText("approved approval-2")).toBeTruthy());
  });

  it("turns screenshots into artifacts and redacts secrets in the log", async () => {
    const fake = new FakeDesktopSavvyClient();
    render(<ComputerUsePanel client={fake} />);
    await waitFor(() =>
      expect(screen.getByText("Dirgha Computer Use engine available")).toBeTruthy(),
    );
    fireEvent.change(screen.getByLabelText("Task intent"), {
      target: { value: "Open report" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start task" }));
    await waitFor(() => expect(screen.getByText("Agent is driving")).toBeTruthy());

    fake.emitEvent("desktop-task-1", "log", "typed password=hunter2secret");
    fake.addScreenshot("desktop-task-1", {
      id: "shot-1",
      mediaType: "image/png",
      data: FIXTURE_PNG,
      width: 320,
      height: 200,
      capturedAt: "2026-12-20T00:00:00Z",
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh screenshots" }));
    await waitFor(() => expect(screen.getByText("shot-1")).toBeTruthy());
    expect(screen.getByText(/320×200/)).toBeTruthy();
    const image = screen.getByAltText("Computer-use screenshot shot-1");
    expect(image.getAttribute("src")).toBe("data:image/png;base64,iVBORw==");
    expect(document.body.textContent).not.toContain("hunter2secret");
    expect(document.body.textContent).toContain("[REDACTED]");
  });

  it("shows an honest offline state when no bridge is attached", async () => {
    const { container } = render(<ComputerUsePanel client={null} />);
    await waitFor(() =>
      expect(screen.getByText("Dirgha Computer Use engine unavailable")).toBeTruthy(),
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "No Dirgha Computer Use bridge is attached to the desktop",
    );
    expect(
      container.querySelector("[data-engine-available]")?.getAttribute("data-engine-available"),
    ).toBe("false");
    expect(
      (screen.getByRole("button", { name: "Start task" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("shows the engine reason when the client reports unavailable", async () => {
    const fake = new FakeDesktopSavvyClient({
      health: { available: false, reason: "Savvy executable not found" },
    });
    render(<ComputerUsePanel client={fake} />);
    await waitFor(() =>
      expect(screen.getByText("Dirgha Computer Use engine unavailable")).toBeTruthy(),
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "Savvy executable not found",
    );
  });

  it("points an unavailable engine at Settings and the install command", async () => {
    const onOpenSettings = vi.fn();
    render(<ComputerUsePanel client={null} onOpenSettings={onOpenSettings} />);
    await waitFor(() =>
      expect(screen.getByText("Dirgha Computer Use engine unavailable")).toBeTruthy(),
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Settings → General → Computer use");
    expect(alert.textContent).toContain("pip install dirgha-savvy");
    fireEvent.click(
      screen.getByRole("button", { name: "Open Computer use settings" }),
    );
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(
      (screen.getByLabelText("Task intent") as HTMLInputElement).disabled,
    ).toBe(true);
  });
});
