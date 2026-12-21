/**
 * Journey 3 — worktree lanes at the 320px phone-width floor.
 *
 * The sidebar is a drawer. Opening it, choosing Worktree lanes and switching
 * into the release lane uses the real shell navigation, the runtime-backed
 * lanes client, and the runtime session resume path.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../App";
import { __setLocaleForTests, initI18n } from "../app/i18n";
import {
  installDomStubs,
  installViewport,
  shellProject,
  shellThread,
} from "./shellHarness";
import { FakeShellRuntime } from "./shellRuntime";

vi.setConfig({ testTimeout: 120000, hookTimeout: 180000 });

beforeAll(async () => {
  installDomStubs();
  initI18n();
  // Warm the shell's real lazy route so the lane assertions measure the
  // destination, not a cold module transform.
  await import("../features/lanes/LanesPage");
});

beforeEach(() => {
  __setLocaleForTests("en");
  installViewport(320);
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  installViewport(1440);
});

describe("desktop feature journeys — worktree lanes", () => {
  it("groups sessions by worktree and switches into the lane's session", async () => {
    const runtime = new FakeShellRuntime({
      projects: [shellProject()],
      threads: [
        shellThread({
          id: "thread-release-parent",
          title: "Plan the release",
          worktreePath: "/repo/.worktrees/release",
          updatedAt: "2026-12-20T01:00:00.000Z",
        }),
        shellThread({
          id: "thread-release-child",
          parentThreadId: "thread-release-parent",
          title: "Verify the release",
          worktreePath: "/repo/.worktrees/release",
          updatedAt: "2026-12-20T02:00:00.000Z",
        }),
        shellThread({
          id: "thread-login",
          title: "Fix login redirect",
          worktreePath: "/repo/.worktrees/login-fix",
          updatedAt: "2026-12-20T01:30:00.000Z",
        }),
      ],
      gitStatuses: {
        "thread-release-parent": {
          repositoryRoot: "/repo/.worktrees/release",
          branch: "feature/release",
          ahead: 2,
          behind: 1,
        },
        "thread-login": {
          repositoryRoot: "/repo/.worktrees/login-fix",
          branch: "fix/login",
          ahead: 1,
          behind: 0,
        },
      },
    });

    render(<App runtime={runtime} />);
    await screen.findByRole("heading", { name: "Plan the release" }, { timeout: 20_000 });

    // On a narrow window the destinations live in the drawer.
    fireEvent.click(screen.getByRole("button", { name: "Projects and Sessions" }));
    const sidebar = screen.getByRole("complementary", {
      name: "Projects and Sessions",
    });
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Worktree lanes" }),
    );

    await screen.findByRole("heading", { name: "Worktree lanes" }, { timeout: 20_000 });
    const lanesPage = screen.getByTestId("lanes-page");
    expect(lanesPage.getAttribute("data-layout")).toBe("compact");
    expect(
      await within(lanesPage).findByRole(
        "heading",
        { name: "feature/release" },
        { timeout: 30_000 },
      ),
    ).toBeTruthy();
    expect(
      within(lanesPage).getByRole("heading", { name: "fix/login" }),
    ).toBeTruthy();
    expect(within(lanesPage).getByText("Sessions (2)")).toBeTruthy();
    expect(within(lanesPage).getByText("Plan the release")).toBeTruthy();
    expect(within(lanesPage).getByText("Verify the release")).toBeTruthy();
    expect(within(lanesPage).getByText("Fix login redirect")).toBeTruthy();
    expect(within(lanesPage).getByText("2 ahead, 1 behind")).toBeTruthy();
    expect(
      within(lanesPage).getAllByText(/Pull request data is unavailable from this host/),
    ).toHaveLength(2);

    fireEvent.click(
      within(lanesPage).getByRole("button", { name: "Switch to feature/release" }),
    );
    await screen.findByRole("heading", { name: "Verify the release" }, { timeout: 20_000 });
    await waitFor(
      () =>
        expect(
          runtime.requests.some((request) => request.method === "thread/resume"),
        ).toBe(true),
      { timeout: 30_000 },
    );
    expect(screen.queryByRole("heading", { name: "Worktree lanes" })).toBeNull();

    // The sidebar session tree nests the child under its parent.
    const treeSidebar = screen.getByRole("complementary", {
      name: "Projects and Sessions",
    });
    const tree = await within(treeSidebar).findByRole(
      "tree",
      { name: "Sessions by lineage" },
      { timeout: 30_000 },
    );
    const parentRow = within(tree)
      .getByRole("button", { name: /Open Session Plan the release/ })
      .closest('[role="treeitem"]') as HTMLElement | null;
    const childRow = within(tree)
      .getByRole("button", { name: /Open Session Verify the release/ })
      .closest('[role="treeitem"]') as HTMLElement | null;
    expect(parentRow).not.toBeNull();
    expect(childRow).not.toBeNull();
    expect(parentRow?.getAttribute("aria-level")).toBe("1");
    expect(parentRow?.getAttribute("aria-expanded")).toBe("true");
    expect(childRow?.getAttribute("aria-level")).toBe("2");
    expect(
      (parentRow as HTMLElement).compareDocumentPosition(childRow as HTMLElement) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
