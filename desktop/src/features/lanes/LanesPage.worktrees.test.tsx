/**
 * Lanes page: worktree-only lanes, the honest fallback source note, and the
 * three contract widths (320/768/1440).
 */

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LanesPage } from "./LanesPage";
import type { LanesClient } from "./lanesClient";
import type { LaneLoadResult } from "./lanesTypes";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, second?: unknown, third?: unknown) => {
      if (typeof second === "string") {
        let text = second;
        if (third && typeof third === "object") {
          for (const [name, value] of Object.entries(third)) {
            text = text.replaceAll(`{{${name}}}`, String(value));
          }
        }
        return text;
      }
      if (second && typeof second === "object" && "defaultValue" in second) {
        return String((second as Record<string, unknown>).defaultValue);
      }
      return key;
    },
  }),
}));

function setWidth(width: number): void {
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

function client(result: LaneLoadResult): LanesClient {
  return { load: vi.fn(async () => result) };
}

function result(
  worktreeSource: "rpc" | "sessions",
): LaneLoadResult {
  return {
    kind: "ok",
    snapshot: {
      sessions: [
        {
          id: "ses-1",
          title: "Fix the parser",
          status: "idle",
          worktreePath: "/repo/.worktrees/a",
          workspacePath: "/repo",
          updatedAt: "2026-12-01T00:00:00Z",
        },
      ],
      worktrees: [
        {
          path: "/repo/.worktrees/a",
          branch: "feat/a",
          base: "main",
          ahead: 2,
          behind: 1,
          detached: false,
          statusKnown: true,
        },
        {
          path: "/repo/.worktrees/empty",
          branch: "feat/empty",
          base: "main",
          ahead: 0,
          behind: 1,
          detached: false,
          statusKnown: true,
        },
      ],
      pullRequests: null,
      worktreeSource,
    },
  };
}

beforeEach(() => setWidth(1440));
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "matchMedia");
});

describe.each([
  [320, "compact"],
  [768, "medium"],
  [1440, "wide"],
] as const)("at %ipx (%s)", (width, layout) => {
  it("shows a worktree with no sessions without inventing one", async () => {
    setWidth(width);
    render(<LanesPage client={client(result("rpc"))} />);
    const page = await screen.findByTestId("lanes-page");
    expect(page.getAttribute("data-layout")).toBe(layout);
    const empty = await screen.findByRole("article", { name: "Lane feat/empty" });
    expect(within(empty).getByText("No sessions in this worktree yet.")).toBeTruthy();
    expect(within(empty).getByText("0 ahead, 1 behind")).toBeTruthy();
    expect(
      (within(empty).getByRole("button", {
        name: "Switch to feat/empty",
      }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.queryByTestId("lanes-source-fallback")).toBeNull();
  });

  it("states the session-only fallback honestly at every width", async () => {
    setWidth(width);
    render(<LanesPage client={client(result("sessions"))} />);
    const note = await screen.findByTestId("lanes-source-fallback");
    expect(note.textContent).toContain("grouped from sessions only");
    expect(
      screen.getByRole("article", { name: "Lane feat/empty" }),
    ).toBeTruthy();
  });
});
