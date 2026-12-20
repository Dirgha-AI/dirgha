import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { __resetEscapeLayersForTests } from "./escapeLayer";
import {
  FLOATING_REVIEW_MAX_WIDTH,
  MIN_SHELL_WIDTH,
  NARROW_MAX_WIDTH,
  shellLayoutAt,
} from "./layout";
import { useNavigationDrawer } from "./useNavigationDrawer";

/** The three widths the shell is checked at: the web floor (below the native
 * minimum), the native minimum, and a normal desktop window. */
const WIDTHS = [MIN_SHELL_WIDTH, 360, 1024] as const;

function installWindowWidth(width: number) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => {
      const max = /^\(max-width:\s*(\d+)px\)$/.exec(query)?.[1];
      return {
        get matches() {
          return max === undefined ? false : width <= Number(max);
        },
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      };
    },
  });
}

function ShellHarness() {
  const { narrow, open, buttonRef, reveal, close } = useNavigationDrawer("nav");
  return (
    <div data-testid="shell" data-layout={narrow ? "narrow" : "wide"}>
      <button type="button" ref={buttonRef} onClick={reveal}>
        Menu
      </button>
      {narrow ? (
        open ? (
          <aside id="nav" aria-label="Navigation drawer">
            <button type="button" onClick={close}>
              Close menu
            </button>
            <a href="#thread">Thread</a>
          </aside>
        ) : null
      ) : (
        <nav aria-label="Sidebar">
          <a href="#thread">Thread</a>
        </nav>
      )}
      <main aria-label="Conversation">Conversation</main>
    </div>
  );
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "matchMedia");
  __resetEscapeLayersForTests();
});

describe("shellLayoutAt", () => {
  it("derives the layout from the same breakpoints as the media queries", () => {
    expect(shellLayoutAt(MIN_SHELL_WIDTH)).toEqual({
      narrow: true,
      floatingReview: true,
    });
    expect(shellLayoutAt(360)).toEqual({ narrow: true, floatingReview: true });
    expect(shellLayoutAt(1024)).toEqual({ narrow: false, floatingReview: true });
    expect(shellLayoutAt(NARROW_MAX_WIDTH + 1)).toEqual({
      narrow: false,
      floatingReview: true,
    });
    expect(shellLayoutAt(FLOATING_REVIEW_MAX_WIDTH + 1)).toEqual({
      narrow: false,
      floatingReview: false,
    });
  });
});

describe("the shell at three widths", () => {
  for (const width of WIDTHS) {
    it(`stays usable at ${width}px`, () => {
      installWindowWidth(width);
      render(<ShellHarness />);
      const layout = shellLayoutAt(width);
      expect(screen.getByTestId("shell").dataset.layout).toBe(
        layout.narrow ? "narrow" : "wide",
      );
      // The conversation never leaves the document, drawer or not.
      expect(screen.getByLabelText("Conversation")).toBeTruthy();

      if (layout.narrow) {
        // Below the breakpoint the sidebar is a drawer: closed until asked.
        expect(screen.queryByLabelText("Sidebar")).toBeNull();
        expect(screen.queryByLabelText("Navigation drawer")).toBeNull();
        act(() => screen.getByRole("button", { name: "Menu" }).click());
        expect(screen.getByLabelText("Navigation drawer")).toBeTruthy();
        act(() => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        });
        expect(screen.queryByLabelText("Navigation drawer")).toBeNull();
      } else {
        // At a desktop width the sidebar is a column, never a drawer.
        expect(screen.getByLabelText("Sidebar")).toBeTruthy();
        act(() => screen.getByRole("button", { name: "Menu" }).click());
        expect(screen.queryByLabelText("Navigation drawer")).toBeNull();
        expect(screen.getByLabelText("Sidebar")).toBeTruthy();
      }
    });
  }
});
