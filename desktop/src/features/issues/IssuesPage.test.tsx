import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssuesPage } from "./IssuesPage";

const mocks = vi.hoisted(() => ({
  getGitHubIssues: vi.fn(),
  usable: true,
}));

vi.mock("../controlplane/controlPlaneClient", () => ({
  ControlPlaneClient: class {
    getGitHubIssues = mocks.getGitHubIssues;
  },
  targetOf: (connection: unknown) => connection,
}));

vi.mock("../controlplane/controlPlaneConnection", () => ({
  loadConnection: () => ({
    baseUrl: "http://localhost:4100",
    authMode: "token",
    token: "drg_test",
    workspaceId: "ws-1",
  }),
  connectionUsable: () => mocks.usable,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

afterEach(cleanup);

beforeEach(() => {
  mocks.getGitHubIssues.mockReset();
  mocks.usable = true;
  localStorage.clear();
  localStorage.setItem("dirgha.issues.repo", "owner/repo");
  localStorage.setItem("dirgha.issues.state", "open");
});

describe("IssuesPage", () => {
  it("renders mapped issues with labels, author, and links", async () => {
    mocks.getGitHubIssues.mockResolvedValue({
      connected: true,
      repo: "owner/repo",
      state: "open",
      issues: [
        {
          number: 12,
          title: "Something broken",
          state: "open",
          htmlUrl: "https://github.com/owner/repo/issues/12",
          author: "octocat",
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-02T00:00:00Z",
          labels: ["bug", "ui"],
        },
      ],
    });
    render(<IssuesPage />);
    expect(await screen.findByText("Something broken")).toBeTruthy();
    expect(screen.getByText("#12")).toBeTruthy();
    expect(screen.getByText("bug")).toBeTruthy();
    expect(screen.getByText("ui")).toBeTruthy();
    expect(screen.getByText("octocat")).toBeTruthy();
    expect(screen.getByText(/2026/)).toBeTruthy();
    const link = screen.getByRole("link", { name: "Something broken" });
    expect(link.getAttribute("href")).toBe(
      "https://github.com/owner/repo/issues/12",
    );
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer");
    expect(mocks.getGitHubIssues).toHaveBeenCalledWith(
      "owner/repo",
      "open",
      expect.anything(),
    );
  });

  it("states GitHub is not connected when the control plane has no token", async () => {
    mocks.getGitHubIssues.mockResolvedValue({
      connected: false,
      repo: "owner/repo",
      state: "open",
      issues: [],
    });
    render(<IssuesPage />);
    expect(
      await screen.findByText(
        "GitHub is not connected. Sign in with GitHub or pass a token.",
      ),
    ).toBeTruthy();
  });

  it("states that no issues match when the list is empty", async () => {
    mocks.getGitHubIssues.mockResolvedValue({
      connected: true,
      repo: "owner/repo",
      state: "open",
      issues: [],
    });
    render(<IssuesPage />);
    expect(await screen.findByText("No issues match.")).toBeTruthy();
  });

  it("shows the unconfigured-connection note and makes no client call when disconnected", async () => {
    mocks.usable = false;
    render(<IssuesPage />);
    expect(
      await screen.findByText(
        "Connect a control plane in Connection settings to list GitHub issues.",
      ),
    ).toBeTruthy();
    expect(mocks.getGitHubIssues).not.toHaveBeenCalled();
  });

  it("shows the error message when the request fails", async () => {
    mocks.getGitHubIssues.mockRejectedValue(new Error("control plane unreachable"));
    render(<IssuesPage />);
    expect(
      await screen.findByText("control plane unreachable"),
    ).toBeTruthy();
  });
});
