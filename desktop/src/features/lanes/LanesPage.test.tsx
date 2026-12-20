/**
 * Lanes page tests: lane grouping, stack order and review state, the three
 * contract widths (320/768/1440), honest empty/offline/unavailable states,
 * the switch action and defensive conflict rendering. Every client is a fake;
 * the page never reaches the network here.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LanesPage } from "./LanesPage";
import type { LanesClient } from "./lanesClient";
import type {
  LaneLoadResult,
  LanePullRequestRecord,
  LaneSessionRecord,
  LaneSnapshot,
  LaneWorktreeRecord,
} from "./lanesTypes";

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
        const options = second as Record<string, unknown>;
        return String(options.defaultValue).replaceAll(
          "{{count}}",
          String(options.count),
        );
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

class FakeClient implements LanesClient {
  result: LaneLoadResult;

  constructor(result: LaneLoadResult) {
    this.result = result;
  }

  load = vi.fn(async () => this.result);
}

function session(overrides: Partial<LaneSessionRecord> = {}): LaneSessionRecord {
  return {
    id: "ses-1",
    title: "Fix the parser",
    status: "idle",
    worktreePath: "/repo/.worktrees/a",
    workspacePath: "/repo",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function worktree(
  overrides: Partial<LaneWorktreeRecord> = {},
): LaneWorktreeRecord {
  return {
    path: "/repo/.worktrees/a",
    branch: "feat/a",
    base: "main",
    ahead: 2,
    behind: 1,
    detached: false,
    statusKnown: true,
    ...overrides,
  };
}

function pr(
  overrides: Partial<LanePullRequestRecord> = {},
): LanePullRequestRecord {
  return {
    number: 8,
    title: "Add the lane model",
    url: "https://example.com/pr/8",
    state: "open",
    review: "approved",
    headRef: "feat/a",
    baseRef: "main",
    ...overrides,
  };
}

function ok(overrides: Partial<LaneSnapshot> = {}): LaneLoadResult {
  return {
    kind: "ok",
    snapshot: {
      sessions: [session()],
      worktrees: [worktree()],
      pullRequests: [pr()],
      ...overrides,
    },
  };
}

function renderPage(result: LaneLoadResult, onSwitchLane?: (id: string) => void) {
  const client = new FakeClient(result);
  const view = render(<LanesPage client={client} onSwitchLane={onSwitchLane} />);
  return { ...view, client };
}

beforeEach(() => {
  setWidth(1440);
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "matchMedia");
});

describe("lanes page grouping", () => {
  it("groups sessions into one lane per worktree and keeps unattached sessions apart", async () => {
    const result = ok({
      sessions: [
        session({ id: "a-old", updatedAt: "2026-12-01T00:00:00Z" }),
        session({
          id: "a-new",
          title: "Newer session",
          status: "running",
          updatedAt: "2026-12-03T00:00:00Z",
        }),
        session({
          id: "b-1",
          title: "Second lane",
          worktreePath: "/repo/.worktrees/b",
          updatedAt: "2026-12-02T00:00:00Z",
        }),
        session({
          id: "root",
          title: "Project checkout",
          worktreePath: null,
        }),
      ],
      worktrees: [
        worktree(),
        worktree({ path: "/repo/.worktrees/b", branch: "feat/b", ahead: 0, behind: 0 }),
      ],
      pullRequests: [],
    });
    const { container } = renderPage(result);

    expect(await screen.findByText("Newer session")).toBeTruthy();
    expect(container.querySelectorAll("[data-lane-key]")).toHaveLength(3);
    expect(container.querySelector("[data-layout]")?.getAttribute("data-layout")).toBe("wide");

    const laneA = screen.getByRole("article", { name: "Lane feat/a" });
    expect(within(laneA).getByText("/repo/.worktrees/a")).toBeTruthy();
    expect(within(laneA).getByText("main")).toBeTruthy();
    expect(within(laneA).getByText("2 ahead, 1 behind")).toBeTruthy();
    expect(within(laneA).getByText("Newer session")).toBeTruthy();
    expect(within(laneA).getByText("running")).toBeTruthy();

    const laneB = screen.getByRole("article", { name: "Lane feat/b" });
    expect(within(laneB).getByText("Up to date with upstream")).toBeTruthy();

    const checkout = screen.getByRole("article", {
      name: "Lane Project checkout",
    });
    expect(
      within(checkout).getByText(
        "These sessions run in the project checkout, not a worktree.",
      ),
    ).toBeTruthy();
    expect(within(checkout).getAllByText("Unknown")).toHaveLength(2);
  });

  it("says when a session's worktree is missing instead of inventing branch facts", async () => {
    renderPage(
      ok({
        sessions: [
          session({ id: "gone", worktreePath: "/repo/.worktrees/gone" }),
        ],
        worktrees: [],
        pullRequests: null,
      }),
    );

    expect(
      await screen.findByText(
        "Worktree not found in the worktree list. Branch, base and ahead/behind are unknown.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Ahead/behind unknown")).toBeTruthy();
    expect(
      screen.getByText(/Pull request data is unavailable from this host/),
    ).toBeTruthy();
  });
});

describe("stack order and review state", () => {
  it("orders the stack bottom to top, labels review state and opens the PR", async () => {
    renderPage(
      ok({
        pullRequests: [
          pr({ number: 9, title: "Top", headRef: "feat/a", baseRef: "feat/a-2", review: "changes-requested" }),
          pr({ number: 8, title: "Bottom", headRef: "feat/a", baseRef: "main", review: "approved" }),
        ],
      }),
    );

    const lane = await screen.findByRole("article", { name: "Lane feat/a" });
    const items = within(lane).getAllByRole("listitem");
    const stackItems = items.filter((item) =>
      item.querySelector("a"),
    );
    expect(stackItems).toHaveLength(2);
    expect(stackItems[0].textContent).toContain("#8");
    expect(stackItems[0].textContent).toContain("Bottom");
    expect(stackItems[1].textContent).toContain("#9");
    expect(stackItems[1].textContent).toContain("Top");
    expect(within(lane).getByText("Review approved")).toBeTruthy();
    expect(within(lane).getByText("Changes requested")).toBeTruthy();
    expect(
      within(lane).getByText(
        "Stack order is read-only in this build: the app server exposes no reorder method.",
      ),
    ).toBeTruthy();
    expect(
      within(lane).queryByRole("button", { name: /reorder|move up|move down/i }),
    ).toBeNull();

    const open = within(lane).getByRole("link", { name: "Open PR #8" });
    expect(open.getAttribute("href")).toBe("https://example.com/pr/8");
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noreferrer");
  });

  it("says the stack order is incomplete when the chain cannot be ordered", async () => {
    renderPage(
      ok({
        pullRequests: [
          pr({ number: 1, headRef: "feat/a", baseRef: "feat/b" }),
          pr({ number: 2, headRef: "feat/b", baseRef: "feat/a", title: "Cycle" }),
        ],
      }),
    );
    expect(await screen.findByText(/Stack order is incomplete/)).toBeTruthy();
  });

  it("shows no PR link for a non-http URL", async () => {
    renderPage(
      ok({ pullRequests: [pr({ url: "javascript:alert(1)" })] }),
    );
    expect(await screen.findByText("No link reported")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Open PR/ })).toBeNull();
  });
});

describe("states", () => {
  it("states an empty lane set honestly", async () => {
    renderPage(ok({ sessions: [], worktrees: [], pullRequests: [] }));
    expect(await screen.findByText("No sessions yet")).toBeTruthy();
    expect(
      screen.getByText(
        "Sessions appear here once they run, grouped by the worktree they use.",
      ),
    ).toBeTruthy();
    expect(document.querySelector("[data-lane-key]")).toBeNull();
  });

  it("states offline and offers a retry", async () => {
    const { client } = renderPage({
      kind: "offline",
      message: "The app server is offline.",
    });
    expect(
      await screen.findByText("The app server is offline"),
    ).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(client.load).toHaveBeenCalledTimes(2);
    expect(document.querySelector("[data-lane-key]")).toBeNull();
  });

  it("states an ordinary error separately from offline", async () => {
    renderPage({ kind: "error", message: "git status failed" });
    expect(await screen.findByText("Could not read lanes")).toBeTruthy();
    expect(screen.getByText("git status failed")).toBeTruthy();
    expect(screen.queryByText("The app server is offline")).toBeNull();
  });

  it("reports lane conflicts from duplicated branches", async () => {
    renderPage(
      ok({
        sessions: [
          session({ id: "a", worktreePath: "/repo/.worktrees/a" }),
          session({ id: "b", worktreePath: "/repo/.worktrees/b" }),
        ],
        worktrees: [
          worktree(),
          worktree({ path: "/repo/.worktrees/b", branch: "feat/a" }),
        ],
      }),
    );
    expect(
      (await screen.findAllByText(
        "Branch feat/a is checked out in 2 worktrees.",
      )).length,
    ).toBeGreaterThan(0);
    expect(screen.getByText("Lane conflicts")).toBeTruthy();
  });
});

describe("switch action and widths", () => {
  it("switches to the lane's most recent session", async () => {
    const onSwitchLane = vi.fn();
    renderPage(
      ok({
        sessions: [
          session({ id: "old", updatedAt: "2026-12-01T00:00:00Z" }),
          session({ id: "new", updatedAt: "2026-12-09T00:00:00Z" }),
        ],
      }),
      onSwitchLane,
    );
    const button = await screen.findByRole("button", {
      name: "Switch to feat/a",
    });
    fireEvent.click(button);
    expect(onSwitchLane).toHaveBeenCalledWith("new");
  });

  it("disables the switch action when no host handler is supplied", async () => {
    renderPage(ok());
    const button = await screen.findByRole("button", {
      name: "Switch to feat/a",
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    [320, "compact"],
    [768, "medium"],
    [1440, "wide"],
  ] as const)("lays the lanes out at %ipx and keeps controls", async (width, layout) => {
    setWidth(width);
    renderPage(ok());
    const page = await screen.findByTestId("lanes-page");
    expect(page.getAttribute("data-layout")).toBe(layout);
    expect(
      screen.getByRole("button", { name: "Switch to feat/a" }),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open PR #8" })).toBeTruthy();
    expect(screen.getByText("2 ahead, 1 behind")).toBeTruthy();
  });
});
