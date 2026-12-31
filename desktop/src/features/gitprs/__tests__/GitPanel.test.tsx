import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../../app/i18n";
import { TransportError } from "../../../rpc/errors";
import { GitPanel } from "../GitPanel";
import { makeFakeClient, makePr, makeStatus } from "./fakeGitClient";

initI18n();

afterEach(() => {
  cleanup();
});

function renderAtWidth(ui: ReactElement, width: number): ReturnType<typeof render> {
  return render(<div style={{ width: `${width}px` }}>{ui}</div>);
}

describe("GitPanel", () => {
  it("renders status, branches and pull requests after load", async () => {
    const client = makeFakeClient();
    render(<GitPanel client={client} workspaceKey="t1" />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    await screen.findByText("feat/x");
    expect(screen.getByTestId("git-status-line").textContent).toContain("main");
    expect(screen.getByText("origin/main")).toBeTruthy();
    expect(screen.getByText(/Add git panel/)).toBeTruthy();
    expect(screen.getByText(/clean worktree/)).toBeTruthy();
    expect(client.status).toHaveBeenCalledTimes(1);
    expect(client.branches).toHaveBeenCalledTimes(1);
    expect(client.pullRequests).toHaveBeenCalledTimes(1);
  });

  it("shows the Git unavailable state and never renders data", async () => {
    const client = makeFakeClient();
    client.status.mockRejectedValue(new TransportError("NOT_CONNECTED", "no sidecar"));
    render(<GitPanel client={client} workspaceKey="t1" />);
    const title = await screen.findByText("Git unavailable");
    expect(title).toBeTruthy();
    expect(screen.getByText(/no sidecar/)).toBeTruthy();
    expect(screen.queryByText("feat/x")).toBeNull();
    expect(screen.queryByText(/Add git panel/)).toBeNull();
    // A retry re-runs the fetch.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(client.status).toHaveBeenCalledTimes(2));
  });

  it("shows the empty state when there is nothing to show", async () => {
    const client = makeFakeClient();
    client.branches.mockResolvedValue([]);
    client.pullRequests.mockResolvedValue({
      available: true, source: "api", reason: null, pullRequests: [],
    });
    render(<GitPanel client={client} workspaceKey="t1" />);
    expect(await screen.findByText("No branches or pull requests.")).toBeTruthy();
  });

  it("says the workspace has no GitHub remote, not that pull requests are empty", async () => {
    const client = makeFakeClient();
    client.pullRequests.mockResolvedValue({
      available: false, source: null, reason: "no GitHub origin remote", pullRequests: [],
    });
    render(<GitPanel client={client} workspaceKey="t1" />);
    await screen.findByText("feat/x");
    const note = screen.getByText(/no GitHub origin remote/);
    expect(note.getAttribute("data-git-pr-remote")).toBe("absent");
    expect(note.textContent).toContain("Branches and working-tree changes above still work");
    // Never claim the list is empty when it was never read.
    expect(screen.queryByText("No open pull requests.")).toBeNull();
    expect(screen.queryByText(/Pull requests unavailable:/)).toBeNull();
  });

  it("states that pull requests are unavailable while still showing branches", async () => {
    const client = makeFakeClient();
    client.pullRequests.mockResolvedValue({
      available: false, source: "api", reason: "GitHub is unreachable", pullRequests: [],
    });
    render(<GitPanel client={client} workspaceKey="t1" />);
    await screen.findByText("feat/x");
    expect(screen.getByText(/Pull requests unavailable: GitHub is unreachable/)).toBeTruthy();
    expect(screen.queryByText(/no GitHub origin remote/)).toBeNull();
  });

  it("checkout action calls the client and refreshes", async () => {
    const client = makeFakeClient();
    render(<GitPanel client={client} workspaceKey="t1" />);
    await screen.findByText("feat/x");
    fireEvent.click(screen.getAllByRole("button", { name: "Checkout" })[0]);
    await waitFor(() => expect(client.checkout).toHaveBeenCalledWith("feat/x"));
    await waitFor(() => expect(client.status).toHaveBeenCalledTimes(2));
  });

  it("surfaces a checkout failure as an action error without faking data", async () => {
    const client = makeFakeClient();
    client.checkout.mockRejectedValue(new TransportError("RPC_ERROR", "branch vanished", false, { code: "INVALID_REQUEST" }));
    render(<GitPanel client={client} workspaceKey="t1" />);
    await screen.findByText("feat/x");
    fireEvent.click(screen.getAllByRole("button", { name: "Checkout" })[0]);
    expect(await screen.findByText(/branch vanished/)).toBeTruthy();
    // Data stays on screen; only the action failed.
    expect(screen.getByTestId("git-status-line").textContent).toContain("main");
  });

  it("opens the bounded review workspace without replacing the existing file view", async () => {
    const client = makeFakeClient();
    render(<GitPanel client={client} workspaceKey="t1" />);
    await screen.findByText(/Add git panel/);
    expect(screen.queryByRole("heading", { name: /Review queue/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review queue and diff" }));
    expect(await screen.findByRole("heading", { name: /Review queue/ })).toBeTruthy();
    expect(await screen.findByText("desktop/App.tsx")).toBeTruthy();
    expect(client.pullRequestDiff).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByRole("button", { name: "View files" }));
    expect(client.pullRequestFiles).toHaveBeenCalledWith(1);
  });

  it("opens a pull request in the browser via its htmlUrl", async () => {
    const client = makeFakeClient();
    render(<GitPanel client={client} workspaceKey="t1" />);
    await screen.findByText(/Add git panel/);
    const link = screen.getByRole("link", { name: /#1 Add git panel/ });
    expect(link.getAttribute("href")).toBe("https://github.com/o/r/pull/1");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
  });

  it("toggles a pull request's changed files", async () => {
    const client = makeFakeClient();
    client.pullRequestFiles.mockResolvedValue([
      { path: "desktop/App.tsx", status: "modified", additions: 4, deletions: 1 },
      { path: "app_server/git_panel.py", status: "added", additions: 300, deletions: 0 },
    ]);
    render(<GitPanel client={client} workspaceKey="t1" />);
    await screen.findByText(/Add git panel/);
    fireEvent.click(screen.getByRole("button", { name: "View files" }));
    expect(await screen.findByText("desktop/App.tsx")).toBeTruthy();
    expect(screen.getByText("app_server/git_panel.py")).toBeTruthy();
    expect(client.pullRequestFiles).toHaveBeenCalledWith(1);
    // Toggling again hides them without a second fetch.
    fireEvent.click(screen.getByRole("button", { name: "Hide files" }));
    await waitFor(() => expect(screen.queryByText("desktop/App.tsx")).toBeNull());
    expect(client.pullRequestFiles).toHaveBeenCalledTimes(1);
  });

  it("renders the same content at three viewport widths", async () => {
    for (const width of [320, 768, 1440]) {
      cleanup();
      const client = makeFakeClient();
      client.status.mockResolvedValue(makeStatus({ ahead: 2, behind: 1, entries: [] }));
      renderAtWidth(<GitPanel client={client} workspaceKey="t1" />, width);
      await screen.findByText("feat/x");
      expect(screen.getByTestId("git-status-line").textContent).toContain("main");
      expect(screen.getByText(/Add git panel/)).toBeTruthy();
      expect(screen.getByRole("button", { name: /Refresh Git panel/ })).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "Checkout" }).length).toBeGreaterThan(0);
      expect(screen.getByRole("link", { name: /#1 Add git panel/ }).getAttribute("href")).toContain("/pull/1");
    }
  });

  it("renders nothing actionable when there is no workspace", async () => {
    render(<GitPanel client={makeFakeClient()} workspaceKey={null} />);
    expect(await screen.findByText("Git unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Refresh Git panel/ })).toBeNull();
  });

  it("shows review and check badges on a pull request", async () => {
    const client = makeFakeClient();
    client.pullRequests.mockResolvedValue({
      available: true,
      source: "api",
      reason: null,
      pullRequests: [
        makePr({
          number: 9,
          title: "Needs review",
          checks: { status: "failure", conclusion: "failure", total: 3, succeeded: 1, failed: 2, pending: 0 },
          reviewState: "CHANGES_REQUESTED",
        }),
      ],
    });
    render(<GitPanel client={client} workspaceKey="t1" />);
    await screen.findByText(/Needs review/);
    expect(screen.getByText("checks failed")).toBeTruthy();
    expect(screen.getByText("changes requested")).toBeTruthy();
  });

  it("shows a pending review on a draft-style pull request", async () => {
    const client = makeFakeClient();
    client.pullRequests.mockResolvedValue({
      available: true,
      source: "api",
      reason: null,
      pullRequests: [
        makePr({ number: 4, checks: { status: "pending", conclusion: null, total: 0, succeeded: 0, failed: 0, pending: 0 } }),
      ],
    });
    render(<GitPanel client={client} workspaceKey="t1" />);
    await screen.findByText(/#4/);
    expect(screen.getByText("no checks")).toBeTruthy();
  });
});