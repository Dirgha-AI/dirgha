import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { RecommendationCards } from "./RecommendationCards";
import type { Recommendation } from "./types";

const cards: Recommendation[] = [
  {
    id: "turn-1:explain-diff",
    kind: "explain-diff",
    title: "Explain the diff",
    prompt: "Explain the changes you just made.",
  },
  {
    id: "turn-1:add-tests",
    kind: "add-tests",
    title: "Add tests",
    prompt: "Add focused tests for these changes.",
  },
  {
    id: "turn-1:open-file",
    kind: "open-file",
    title: "Open changed file",
    prompt: "Open `src/a.ts` and walk me through the change.",
    path: "src/a.ts",
  },
];

/** jsdom has no layout: the width is expressed as the media queries the
 *  component subscribes to, the same breakpoints the CSS uses. */
function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const limit = /\(max-width:\s*(\d+)px\)/.exec(query);
      return {
        matches: limit ? width <= Number(limit[1]) : false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      } as unknown as MediaQueryList;
    },
  });
}

/** The row with real dismissal, as the composer wires it. */
function Harness({
  initial = cards,
  onAccept = vi.fn(),
}: {
  initial?: Recommendation[];
  onAccept?: (recommendation: Recommendation) => void;
}) {
  const [visible, setVisible] = useState(initial);
  return (
    <>
      <input id="turn-prompt" aria-label="Task instruction" />
      <RecommendationCards
        recommendations={visible}
        onAccept={(recommendation) => {
          onAccept(recommendation);
          setVisible((current) =>
            current.filter((entry) => entry.id !== recommendation.id),
          );
        }}
        onDismiss={(recommendation) =>
          setVisible((current) =>
            current.filter((entry) => entry.id !== recommendation.id),
          )
        }
      />
    </>
  );
}

beforeAll(() => {
  initI18n();
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "matchMedia");
  __setLocaleForTests("en");
});

describe("RecommendationCards widths", () => {
  it.each([
    [320, "stacked"],
    [768, "wrap"],
    [1440, "row"],
  ] as const)("lays the cards out at %ipx", (width, layout) => {
    setWidth(width);
    render(<Harness />);
    const group = screen.getByRole("group", { name: "Suggested next steps" });
    expect(group.getAttribute("data-layout")).toBe(layout);
    // Nothing is width-gated away: every card and its dismissal stay in the
    // DOM, so the keyboard path exists at every supported width.
    for (const card of cards) {
      expect(
        screen.getByRole("button", { name: `Use suggestion: ${card.title}` }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", {
          name: `Dismiss suggestion: ${card.title}`,
        }),
      ).toBeTruthy();
    }
  });
});

describe("RecommendationCards", () => {
  it("accepts and dismisses by name", () => {
    setWidth(1440);
    const onAccept = vi.fn();
    render(<Harness onAccept={onAccept} />);

    fireEvent.click(
      screen.getByRole("button", { name: "Use suggestion: Add tests" }),
    );
    expect(onAccept).toHaveBeenCalledWith(cards[1]);
    expect(screen.queryByRole("button", { name: "Use suggestion: Add tests" }))
      .toBeNull();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Dismiss suggestion: Explain the diff",
      }),
    );
    expect(
      screen.queryByRole("button", {
        name: "Use suggestion: Explain the diff",
      }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Use suggestion: Open changed file" }),
    ).toBeTruthy();
  });

  it("renders nothing while streaming or with no cards", () => {
    setWidth(1440);
    const { container, rerender } = render(
      <RecommendationCards
        recommendations={cards}
        busy
        onAccept={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <RecommendationCards
        recommendations={[]}
        onAccept={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("walks the cards with arrows and hands focus onward on Escape", () => {
    setWidth(1440);
    render(<Harness />);
    const first = screen.getByRole("button", {
      name: "Use suggestion: Explain the diff",
    });
    first.focus();

    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Use suggestion: Add tests" }),
    );

    fireEvent.keyDown(document.activeElement ?? first, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(first);

    // Escape dismisses the focused card and moves to the one that took its
    // place; dismissing the last card returns focus to the composer.
    fireEvent.keyDown(first, { key: "Escape" });
    expect(
      screen.queryByRole("button", {
        name: "Use suggestion: Explain the diff",
      }),
    ).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Use suggestion: Add tests" }),
    );

    fireEvent.keyDown(document.activeElement ?? first, { key: "Escape" });
    fireEvent.keyDown(document.activeElement ?? first, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Suggested next steps" }))
      .toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("textbox", { name: "Task instruction" }),
    );
  });
});
