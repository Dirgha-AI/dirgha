import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import type { Project } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { MarketplaceWorkspace } from "./MarketplaceWorkspace";
import { MarketplaceError, type MarketplaceClient } from "./marketplaceClient";
import {
  makeFakeClient,
  makeJobList,
  makeStatus,
} from "./__tests__/fixtures";

initI18n();

afterEach(() => cleanup());

const runtime = {} as ClientRuntime;

const project: Project = {
  id: "proj-1",
  canonicalPath: "/workspace/demo",
  displayName: "Demo workspace",
  trustState: "trusted",
  settings: {},
  createdAt: "2026-12-19T00:00:00Z",
  updatedAt: "2026-12-19T00:00:00Z",
  lastOpenedAt: "2026-12-19T00:00:00Z",
};

function renderWorkspace(
  client: MarketplaceClient,
  options: {
    route?: Parameters<typeof MarketplaceWorkspace>[0]["route"];
    onRouteChange?: (route: Parameters<typeof MarketplaceWorkspace>[0]["route"]) => void;
    onSelectProject?: (projectId: string) => void;
  } = {},
) {
  const onRouteChange = options.onRouteChange ?? vi.fn();
  const onSelectProject = options.onSelectProject ?? vi.fn();
  render(
    <MarketplaceWorkspace
      runtime={runtime}
      project={project}
      projects={[project]}
      route={options.route ?? { section: "hub" }}
      onRouteChange={onRouteChange}
      onSelectProject={onSelectProject}
      client={client}
    />,
  );
  return { onRouteChange, onSelectProject };
}

describe("MarketplaceWorkspace", () => {
  it("shows the not-configured state instead of fixture data", async () => {
    const client = makeFakeClient({
      status: async () =>
        makeStatus({
          configured: false,
          baseUrl: null,
          reachable: false,
          message: "The marketplace service is not configured.",
        }),
    });
    renderWorkspace(client);
    const blocked = await screen.findByTestId("marketplace-blocked");
    expect(within(blocked).getByText("Marketplace service not connected")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Marketplace sections" })).toBeNull();
    expect(screen.getByRole("button", { name: /Check connection again/i })).toBeTruthy();
  });

  it("shows an unreachable state with retry", async () => {
    const status = vi
      .fn()
      .mockResolvedValueOnce(
        makeStatus({ reachable: false, message: "The marketplace service could not be reached." }),
      )
      .mockResolvedValue(makeStatus());
    const client = makeFakeClient({ status });
    renderWorkspace(client);
    expect(await screen.findByTestId("marketplace-blocked")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Check connection again/i }));
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("navigation", { name: "Marketplace sections" })).toBeTruthy();
  });

  it("shows a loading state while the service status is pending", () => {
    const client = makeFakeClient({ status: () => new Promise(() => undefined) });
    renderWorkspace(client);
    expect(screen.getByText("Checking the marketplace service…")).toBeTruthy();
  });

  it("shows an error with retry when the status read fails", async () => {
    const status = vi
      .fn()
      .mockRejectedValueOnce(
        new MarketplaceError("unreachable", "The marketplace service could not be reached."),
      )
      .mockResolvedValue(makeStatus());
    const client = makeFakeClient({ status });
    renderWorkspace(client);
    expect(await screen.findByTestId("operation-error")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("navigation", { name: "Marketplace sections" })).toBeTruthy();
  });

  it("renders one Marketplace entry with six sub-views and switches routes", async () => {
    const client = makeFakeClient();
    const { onRouteChange } = renderWorkspace(client);
    const nav = await screen.findByRole("navigation", { name: "Marketplace sections" });
    const buttons = nav.querySelectorAll("button");
    expect(buttons).toHaveLength(6);
    expect([...buttons].map((button) => button.textContent)).toEqual([
      "Overview",
      "Jobs/Orders",
      "Wallet",
      "Receipts",
      "Disputes",
      "Reputation",
    ]);
    expect(buttons[0]?.getAttribute("aria-current")).toBe("page");
    fireEvent.click(buttons[2]!);
    expect(onRouteChange).toHaveBeenCalledWith({ section: "wallet" });
  });

  it("renders each sub-view from the route", async () => {
    const client = makeFakeClient();
    const { rerender } = render(
      <MarketplaceWorkspace
        runtime={runtime}
        project={project}
        projects={[project]}
        route={{ section: "jobs" }}
        onRouteChange={vi.fn()}
        client={client}
      />,
    );
    expect(await screen.findByRole("heading", { name: "Jobs/Orders" })).toBeTruthy();
    rerender(
      <MarketplaceWorkspace
        runtime={runtime}
        project={project}
        projects={[project]}
        route={{ section: "wallet" }}
        onRouteChange={vi.fn()}
        client={client}
      />,
    );
    expect(await screen.findByRole("heading", { name: "Wallet" })).toBeTruthy();
    rerender(
      <MarketplaceWorkspace
        runtime={runtime}
        project={project}
        projects={[project]}
        route={{ section: "receipts" }}
        onRouteChange={vi.fn()}
        client={client}
      />,
    );
    expect(await screen.findByRole("heading", { name: "Receipts" })).toBeTruthy();
    rerender(
      <MarketplaceWorkspace
        runtime={runtime}
        project={project}
        projects={[project]}
        route={{ section: "disputes" }}
        onRouteChange={vi.fn()}
        client={client}
      />,
    );
    expect(await screen.findByRole("heading", { name: "Disputes" })).toBeTruthy();
    rerender(
      <MarketplaceWorkspace
        runtime={runtime}
        project={project}
        projects={[project]}
        route={{ section: "reputation" }}
        onRouteChange={vi.fn()}
        client={client}
      />,
    );
    expect(await screen.findByRole("heading", { name: "Reputation" })).toBeTruthy();
  });

  it("shows a denied state without a retry button", async () => {
    const client = makeFakeClient({
      jobs: async () => {
        throw new MarketplaceError("denied", "The marketplace service refused this request.");
      },
    });
    renderWorkspace(client, { route: { section: "jobs" } });
    expect(await screen.findByText("Permission required")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Try again/i })).toBeNull();
  });

  it("marks a failed refresh as stale while keeping the last rows", async () => {
    let calls = 0;
    const jobs = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return makeJobList();
      throw new MarketplaceError("unreachable", "The marketplace service could not be reached.");
    });
    const client = makeFakeClient({ jobs });
    renderWorkspace(client, { route: { section: "jobs" } });
    expect(await screen.findByText("Label 500 images")).toBeTruthy();
    expect(jobs).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /Refresh/i }));
    expect(await screen.findByTestId("marketplace-stale")).toBeTruthy();
    expect(screen.getByText("Label 500 images")).toBeTruthy();
  });

  it("lets the workspace selector switch projects", async () => {
    const second: Project = { ...project, id: "proj-2", displayName: "Second workspace" };
    const onSelectProject = vi.fn();
    render(
      <MarketplaceWorkspace
        runtime={runtime}
        project={project}
        projects={[project, second]}
        route={{ section: "hub" }}
        onRouteChange={vi.fn()}
        onSelectProject={onSelectProject}
        client={makeFakeClient()}
      />,
    );
    const select = await screen.findByLabelText("Workspace");
    fireEvent.change(select, { target: { value: "proj-2" } });
    expect(onSelectProject).toHaveBeenCalledWith("proj-2");
  });
});
