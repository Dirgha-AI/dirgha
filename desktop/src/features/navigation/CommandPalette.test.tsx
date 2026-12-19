import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __resetEscapeLayersForTests } from "../../app/escapeLayer";
import { initI18n } from "../../app/i18n";
import { __resetDialogsForTests } from "../../components/dialogStack";
import {
  CommandPalette,
  isCommandPaletteShortcut,
  type CommandPaletteProps,
} from "./CommandPalette";

initI18n();

beforeAll(() => {
  if (!("ResizeObserver" in globalThis)) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver =
      ResizeObserverStub;
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  cleanup();
  __resetEscapeLayersForTests();
  __resetDialogsForTests();
});

function renderPalette(overrides: Partial<CommandPaletteProps> = {}) {
  const props: CommandPaletteProps = {
    open: true,
    onClose: vi.fn(),
    onNavigate: vi.fn(),
    onOpenSettings: vi.fn(),
    onCreateThread: vi.fn(),
    ...overrides,
  };
  const result = render(<CommandPalette {...props} />);
  return { ...result, props };
}

describe("CommandPalette", () => {
  it("matches Ctrl+K / Cmd+K and ignores unrelated keys", () => {
    expect(
      isCommandPaletteShortcut({ key: "k", ctrlKey: true, metaKey: false, altKey: false }),
    ).toBe(true);
    expect(
      isCommandPaletteShortcut({ key: "K", ctrlKey: false, metaKey: true, altKey: false }),
    ).toBe(true);
    expect(
      isCommandPaletteShortcut({ key: "k", ctrlKey: true, metaKey: false, altKey: true }),
    ).toBe(false);
    expect(
      isCommandPaletteShortcut({ key: "j", ctrlKey: true, metaKey: false, altKey: false }),
    ).toBe(false);
  });

  it("renders destinations, settings and actions with an accessible dialog", () => {
    renderPalette();
    const dialog = screen.getByRole("dialog", { name: "Command palette" });
    expect(dialog).toBeTruthy();
    expect(screen.getByPlaceholderText(/Jump to a destination/)).toBeTruthy();
    expect(screen.getByText("Navigate")).toBeTruthy();
    expect(screen.getByText("Agents")).toBeTruthy();
    expect(screen.getAllByText("Settings").length).toBeGreaterThan(0);
    expect(screen.getByText("New thread")).toBeTruthy();
  });

  it("filters and runs a destination command", async () => {
    const { props } = renderPalette();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "Agents" } });
    await waitFor(() => expect(screen.queryByText("Control Plane")).toBeNull());
    fireEvent.click(screen.getByText("Agents"));
    expect(props.onNavigate).toHaveBeenCalledWith("agents");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("opens a settings section and closes", async () => {
    const { props } = renderPalette();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "General" } });
    await waitFor(() => expect(screen.getByText("General")).toBeTruthy());
    fireEvent.click(screen.getByText("General"));
    expect(props.onOpenSettings).toHaveBeenCalledWith("general");
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("runs the new-thread action and closes", () => {
    const { props } = renderPalette();
    fireEvent.click(screen.getByText("New thread"));
    expect(props.onCreateThread).toHaveBeenCalledTimes(1);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape through the shared dialog Escape layer", () => {
    const { props } = renderPalette();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalled();
  });

  it("renders nothing while closed", () => {
    renderPalette({ open: false });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
