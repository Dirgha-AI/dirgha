import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NextEditGhost } from "./NextEditGhost";
import type { NextEditSuggestion } from "./types";

const suggestion: NextEditSuggestion = {
  id: "src/date.ts:4:1:rename",
  path: "src/date.ts",
  line: 4,
  column: 1,
  score: 30,
  reason: "rename",
  edit: {
    startLine: 4,
    startColumn: 8,
    endLine: 4,
    endColumn: 15,
    oldText: "oldName",
    newText: "newName",
  },
};

afterEach(cleanup);

function installViewport(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  window.matchMedia = ((query: string) => ({
    matches: /max-width:\s*420px/.test(query) ? width <= 420 : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

describe("NextEditGhost", () => {
  it("renders the ghost diff, location hint and latency", () => {
    render(
      <NextEditGhost
        suggestion={suggestion}
        latencyMs={42}
        onAccept={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    const ghost = screen.getByRole("group", {
      name: "Next edit suggestion",
    });
    expect(ghost.getAttribute("data-next-edit-path")).toBe("src/date.ts");
    expect(ghost.getAttribute("data-next-edit-line")).toBe("4");
    expect(ghost.getAttribute("data-next-edit-reason")).toBe("rename");
    expect(ghost.querySelector('[data-next-edit-old="-oldName"]')).toBeTruthy();
    expect(ghost.querySelector('[data-next-edit-new="+newName"]')).toBeTruthy();
    expect(screen.getByText(/Tab to accept · Esc to dismiss/)).toBeTruthy();
    expect(screen.getByText(/42 ms/)).toBeTruthy();
  });

  it("only invokes accept when Accept is clicked, not Dismiss", () => {
    const onAccept = vi.fn();
    const onDismiss = vi.fn();
    render(
      <NextEditGhost
        suggestion={suggestion}
        onAccept={onAccept}
        onDismiss={onDismiss}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onAccept).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    expect(onAccept).toHaveBeenCalledTimes(1);
  });

  it("stays present and readable at 320, 768 and 1440 widths", () => {
    for (const width of [320, 768, 1440]) {
      installViewport(width);
      const { unmount } = render(
        <div style={{ width: `${width}px` }}>
          <NextEditGhost
            suggestion={suggestion}
            latencyMs={120}
            onAccept={vi.fn()}
            onDismiss={vi.fn()}
          />
        </div>,
      );
      const ghost = screen.getByRole("group", {
        name: "Next edit suggestion",
      });
      expect(ghost).toBeTruthy();
      expect(ghost.getAttribute("data-next-edit-line")).toBe("4");
      expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
      expect(screen.getByText(/Tab to accept/)).toBeTruthy();
      unmount();
    }
  });
});
