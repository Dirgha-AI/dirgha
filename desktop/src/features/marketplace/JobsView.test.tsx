import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { JobsView } from "./JobsView";
import {
  MarketplaceError,
  type MarketplaceClient,
  type MarketplaceCommandParams,
} from "./marketplaceClient";
import {
  makeFakeClient,
  makeJobDetail,
  makeJobDetailResult,
  makeJobList,
  makePermissions,
} from "./__tests__/fixtures";

initI18n();
afterEach(() => cleanup());

describe("JobsView list", () => {
  it("renders orders with separate job, funds and execution states", async () => {
    const client = makeFakeClient();
    const onRouteChange = vi.fn();
    render(<JobsView client={client} route={{ section: "jobs" }} onRouteChange={onRouteChange} />);
    const row = await screen.findByTestId("job-row");
    expect(screen.getByText("Label 500 images")).toBeTruthy();
    expect(within(row).getByText("Active")).toBeTruthy();
    expect(within(row).getByText("Funded")).toBeTruthy();
    expect(within(row).getByText("In progress")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onRouteChange).toHaveBeenCalledWith({ section: "jobs", jobId: "job_1" });
  });

  it("shows the empty state and the no-match state separately", async () => {
    const jobs = vi.fn(async () => makeJobList({ items: [], total: 0 }));
    const client = makeFakeClient({ jobs });
    render(<JobsView client={client} route={{ section: "jobs" }} onRouteChange={vi.fn()} />);
    expect(await screen.findByText("No orders yet")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "nothing" } });
    fireEvent.click(screen.getByRole("button", { name: /Apply filters/i }));
    await waitFor(() => expect(jobs).toHaveBeenLastCalledWith({ tab: "buying", query: "nothing" }));
    expect(await screen.findByText("No orders match these filters")).toBeTruthy();
  });

  it("switches list tabs", async () => {
    const jobs = vi.fn(async () => makeJobList());
    const client = makeFakeClient({ jobs });
    render(<JobsView client={client} route={{ section: "jobs" }} onRouteChange={vi.fn()} />);
    await screen.findByTestId("job-row");
    fireEvent.click(screen.getByRole("tab", { name: "Selling" }));
    await waitFor(() => expect(jobs).toHaveBeenLastCalledWith({ tab: "selling" }));
  });
});

describe("JobsView detail", () => {
  it("renders the order sections and confirms a verify action", async () => {
    const command = vi.fn(async (_params: MarketplaceCommandParams) => ({
      jobId: "job_1",
      revision: 3,
      jobState: "review",
      fundsState: "funded",
      executionState: "verified",
      operationId: "op_1",
      operationStatus: "succeeded" as const,
      externalState: null,
      receiptRefs: ["rcpt_1"],
      nextAllowedActions: ["release"],
      message: null,
    }));
    const client = makeFakeClient({ command });
    render(
      <JobsView
        client={client}
        route={{ section: "jobs", jobId: "job_1" }}
        onRouteChange={vi.fn()}
      />,
    );
    expect(await screen.findByRole("heading", { name: "Label 500 images" })).toBeTruthy();
    expect(screen.getByText("sha256:terms")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /Milestones/ }));
    fireEvent.click(screen.getByRole("button", { name: /Verify accepted/i }));
    expect(screen.getByText("Verify and accept Draft delivery")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
    const params = command.mock.calls[0]![0];
    expect(params).toMatchObject({
      command: "verify",
      jobId: "job_1",
      milestoneId: "ms_1",
      decision: "accepted",
      expectedRevision: 2,
    });
    expect(typeof params.idempotencyKey).toBe("string");
    expect(await screen.findByTestId("marketplace-operation")).toBeTruthy();
    expect(screen.getByText("Operation confirmed")).toBeTruthy();
  });

  it("shows a pending operation banner and locks actions", async () => {
    const command = vi.fn(async (_params: MarketplaceCommandParams) => ({
      jobId: "job_1",
      revision: 3,
      jobState: "release-pending",
      fundsState: "pending",
      executionState: "verified",
      operationId: "op_2",
      operationStatus: "pending" as const,
      externalState: "pending",
      receiptRefs: [],
      nextAllowedActions: [],
      message: null,
    }));
    const client = makeFakeClient({ command });
    render(
      <JobsView
        client={client}
        route={{ section: "jobs", jobId: "job_1" }}
        onRouteChange={vi.fn()}
      />,
    );
    await screen.findByRole("heading", { name: "Label 500 images" });
    fireEvent.click(screen.getByRole("tab", { name: /Milestones/ }));
    fireEvent.click(screen.getByRole("button", { name: /Release payment/i }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("Operation pending — do not repeat it")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Release payment/i }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  it("shows a conflict error and keeps the order visible", async () => {
    const command = vi.fn(async () => {
      throw new MarketplaceError("conflict", "The record changed since it was read.");
    });
    const client = makeFakeClient({ command });
    render(
      <JobsView
        client={client}
        route={{ section: "jobs", jobId: "job_1" }}
        onRouteChange={vi.fn()}
      />,
    );
    await screen.findByRole("heading", { name: "Label 500 images" });
    fireEvent.click(screen.getByRole("tab", { name: /Milestones/ }));
    fireEvent.click(screen.getByRole("button", { name: /Release payment/i }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("The record changed")).toBeTruthy();
  });

  it("hides actions the server does not allow", async () => {
    const client = makeFakeClient({
      job: async () =>
        makeJobDetailResult({
          job: makeJobDetail({ nextAllowedActions: [] }),
          permissions: makePermissions({ role: "observer" }),
        }),
    });
    render(
      <JobsView
        client={client}
        route={{ section: "jobs", jobId: "job_1" }}
        onRouteChange={vi.fn()}
      />,
    );
    await screen.findByRole("heading", { name: "Label 500 images" });
    fireEvent.click(screen.getByRole("tab", { name: /Milestones/ }));
    expect(screen.queryByRole("button", { name: /Verify accepted/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Release payment/i })).toBeNull();
    expect(
      screen.getByText("No action is available for your role on this milestone right now."),
    ).toBeTruthy();
  });

  it("renders empty bids, evidence, payments and dispute sections", async () => {
    const client = makeFakeClient({
      job: async () =>
        makeJobDetailResult({
          job: makeJobDetail({
            bids: [],
            evidence: [],
            payments: [],
            dispute: null,
            nextAllowedActions: [],
          }),
        }),
    });
    render(
      <JobsView
        client={client}
        route={{ section: "jobs", jobId: "job_1" }}
        onRouteChange={vi.fn()}
      />,
    );
    await screen.findByRole("heading", { name: "Label 500 images" });
    fireEvent.click(screen.getByRole("tab", { name: /Bids/ }));
    expect(screen.getByText("No bids yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /Evidence/ }));
    expect(screen.getByText("Waiting for the worker or the next milestone")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /Payments/ }));
    expect(screen.getByText("No payments recorded yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: /Dispute/ }));
    expect(screen.getByText("No dispute on this job")).toBeTruthy();
  });

  it("shows a denied state for the detail read", async () => {
    const client = makeFakeClient({
      job: async () => {
        throw new MarketplaceError("denied", "denied");
      },
    });
    render(
      <JobsView
        client={client}
        route={{ section: "jobs", jobId: "job_1" }}
        onRouteChange={vi.fn()}
      />,
    );
    expect(await screen.findByText("Permission required")).toBeTruthy();
  });
});
