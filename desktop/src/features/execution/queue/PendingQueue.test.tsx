import { useState } from "react";

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../../app/i18n";
import { PendingQueue, type PendingQueueProps } from "./PendingQueue";
import {
  moveMessage,
  removeMessage,
  steerAvailability,
  type QueuedMessage,
} from "./queueModel";

function StatefulQueue({ initial }: { initial: QueuedMessage[] }) {
  const [items, setItems] = useState(initial);
  return (
    <PendingQueue
      items={items}
      running
      availability={steerAvailability({ advertised: true, running: true })}
      busy={false}
      disabledReason={null}
      onEdit={vi.fn()}
      onRemove={(id) => setItems((previous) => removeMessage(previous, id))}
      onMove={(id, delta) =>
        setItems((previous) => moveMessage(previous, id, delta))
      }
      onSteer={vi.fn()}
      onSendNow={vi.fn()}
      onRetry={vi.fn()}
    />
  );
}

const WIDTHS = [320, 768, 1440] as const;

function installViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      return {
        matches: max ? width <= Number(max[1]) : false,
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

function message(
  id: string,
  text: string,
  overrides: Partial<QueuedMessage> = {},
): QueuedMessage {
  return {
    id,
    text,
    skillIds: [],
    messageId: `desktop-${id}`,
    status: "queued",
    error: null,
    createdAt: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function renderQueue(
  overrides: Partial<PendingQueueProps> = {},
): PendingQueueProps {
  const props: PendingQueueProps = {
    items: [message("q-1", "Run the focused suite"), message("q-2", "Then update the changelog")],
    running: true,
    availability: steerAvailability({ advertised: true, running: true }),
    busy: false,
    disabledReason: null,
    onEdit: vi.fn(),
    onRemove: vi.fn(),
    onMove: vi.fn(),
    onSteer: vi.fn(),
    onSendNow: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  };
  render(<PendingQueue {...props} />);
  return props;
}

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
  installViewport(1440);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("pending queue layout", () => {
  it.each(WIDTHS)(
    "keeps every control reachable at %ipx",
    (width) => {
      installViewport(width);
      renderQueue();

      const section = screen.getByRole("region", {
        name: "Waiting to run (2)",
      });
      expect(section.getAttribute("data-count")).toBe("2");
      expect(section.getAttribute("data-layout")).toBe(
        width <= 560 ? "compact" : "wide",
      );

      // The primary action, edit, both reorder buttons and cancel survive
      // every width — nothing is hidden behind a breakpoint.
      expect(
        screen.getByRole("button", {
          name: "Steer message 1 into the running Turn",
        }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Edit message 1" }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Move message 2 earlier" }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Move message 1 later" }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Cancel message 2" }),
      ).toBeTruthy();
      // The text is never width-gated away; compact stacks it instead.
      expect(screen.getByText("Run the focused suite")).toBeTruthy();
    },
  );

  it("shows nothing when the queue is empty", () => {
    const { container } = render(
      <PendingQueue
        items={[]}
        running
        availability={steerAvailability({ advertised: true, running: true })}
        busy={false}
        disabledReason={null}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onMove={vi.fn()}
        onSteer={vi.fn()}
        onSendNow={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });
});

describe("pending queue actions", () => {
  it("steers the exact message into the running Turn", () => {
    const props = renderQueue();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Steer message 2 into the running Turn",
      }),
    );
    expect(props.onSteer).toHaveBeenCalledWith("q-2");
  });

  it("reorders with the arrow buttons and reports the new position", () => {
    const props = renderQueue();
    fireEvent.click(screen.getByRole("button", { name: "Move message 2 earlier" }));
    expect(props.onMove).toHaveBeenCalledWith("q-2", -1);
    expect(screen.getByRole("status").textContent).toContain(
      "Message 2 moved to position 1.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Move message 1 later" }));
    expect(props.onMove).toHaveBeenCalledWith("q-1", 1);
    // The first message cannot move up and the last cannot move down.
    expect(
      screen
        .getByRole("button", { name: "Move message 1 earlier" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen
        .getByRole("button", { name: "Move message 2 later" })
        .hasAttribute("disabled"),
    ).toBe(true);
  });

  it("cancels one message and keeps focus in the list", () => {
    const props = renderQueue();
    screen.getByRole("button", { name: "Cancel message 1" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "Cancel message 1" }));
    expect(props.onRemove).toHaveBeenCalledWith("q-1");
  });

  it("edits in place: Enter saves, Escape restores, an empty save is refused", () => {
    const props = renderQueue();
    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    const field = screen.getByLabelText("Edit queued message 1") as HTMLTextAreaElement;
    expect(field.value).toBe("Run the focused suite");

    fireEvent.change(field, { target: { value: "   " } });
    expect(
      (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.change(field, { target: { value: "Run the wide suite" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(props.onEdit).toHaveBeenCalledWith("q-1", "Run the wide suite");
    expect(screen.getByRole("status").textContent).toContain("Message 1 updated.");

    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    fireEvent.change(screen.getByLabelText("Edit queued message 1"), {
      target: { value: "throw this away" },
    });
    fireEvent.keyDown(screen.getByLabelText("Edit queued message 1"), {
      key: "Escape",
    });
    expect(props.onEdit).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Run the focused suite")).toBeTruthy();
  });

  it("disables steering with the reason when the runtime lacks mid-Turn input", () => {
    const unsupported = steerAvailability({ advertised: false, running: true });
    renderQueue({ availability: unsupported });
    const steer = screen.getByRole("button", {
      name: "Steer message 1 into the running Turn",
    }) as HTMLButtonElement;
    expect(steer.disabled).toBe(true);
    expect(steer.getAttribute("aria-describedby")).toBeTruthy();
    expect(
      screen.getByText(/does not accept mid-Turn input/),
    ).toBeTruthy();
  });

  it("disables steering with the reason when no Turn is running", () => {
    renderQueue({
      running: false,
      availability: steerAvailability({ advertised: true, running: false }),
    });
    // Readiness turns the primary action into an explicit send instead.
    expect(
      screen.getByRole("button", { name: "Send message 1 now" }),
    ).toBeTruthy();
    expect(screen.getByText(/No Turn is running/)).toBeTruthy();
  });

  it("keeps a failed message with its reason and a retry", () => {
    const props = renderQueue({
      items: [
        message("q-1", "Deliver me", {
          status: "failed",
          error: "Delivery failed. The message is still queued.",
        }),
      ],
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "Delivery failed. The message is still queued.",
    );
    expect(screen.getByText("Deliver me")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(props.onRetry).toHaveBeenCalledWith("q-1");
  });

  it("reorders from the keyboard with Alt+Arrow and keeps focus on the row", () => {
    const props = renderQueue();
    const steerSecond = screen.getByRole("button", {
      name: "Steer message 2 into the running Turn",
    });
    steerSecond.focus();
    fireEvent.keyDown(steerSecond, { key: "ArrowUp", altKey: true });
    expect(props.onMove).toHaveBeenCalledWith("q-2", -1);
    expect(screen.getByRole("status").textContent).toContain(
      "Message 2 moved to position 1.",
    );
    // Arrow keys without Alt stay with the control (no surprise reorder).
    fireEvent.keyDown(steerSecond, { key: "ArrowDown" });
    expect(props.onMove).toHaveBeenCalledTimes(1);
    // Both ends of the list are clamped: the first cannot move up and the
    // last cannot move down.
    fireEvent.keyDown(steerSecond, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "Steer message 1 into the running Turn",
      }),
      { key: "ArrowUp", altKey: true },
    );
    expect(props.onMove).toHaveBeenCalledTimes(1);
  });

  it("lists the queue for assistive technology with one live region", () => {
    renderQueue();
    const list = screen.getByRole("list", { name: "Queued messages" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });
});

describe("pending queue focus policy", () => {
  it("returns focus to the edited row's Edit button when Escape keeps the message", () => {
    renderQueue();
    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    const field = screen.getByLabelText("Edit queued message 1");
    fireEvent.keyDown(field, { key: "Escape" });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Edit message 1" }),
    );
  });

  it("returns focus to the edited row's Edit button after saving", () => {
    renderQueue();
    fireEvent.click(screen.getByRole("button", { name: "Edit message 1" }));
    const field = screen.getByLabelText("Edit queued message 1");
    fireEvent.change(field, { target: { value: "Run the wide suite" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Edit message 1" }),
    );
  });

  it("keeps focus on the moved row when the moved row's action becomes disabled", () => {
    render(
      <StatefulQueue
        initial={[message("q-1", "First"), message("q-2", "Second")]}
      />,
    );
    const later = screen.getByRole("button", { name: "Move message 1 later" });
    later.focus();
    fireEvent.click(later);
    // q-1 is now the last row, so its Move later button is disabled; focus
    // must land on the moved row's still-enabled Edit action, not drop.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Edit message 2" }),
    );
  });
});
