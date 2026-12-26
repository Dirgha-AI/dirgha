import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { HubView } from "./HubView";
import { MarketplaceError, type MarketplaceClient } from "./marketplaceClient";
import { makeFakeClient, makeWorkers } from "./__tests__/fixtures";

initI18n();
afterEach(() => cleanup());

describe("HubView", () => {
  it("renders workers and open requests with signed capability cards", async () => {
    const client = makeFakeClient();
    const onRouteChange = vi.fn();
    render(<HubView client={client} onRouteChange={onRouteChange} />);
    expect(await screen.findByTestId("worker-card")).toBeTruthy();
    expect(screen.getByText("Bot")).toBeTruthy();
    expect(screen.getByText("OCR")).toBeTruthy();
    expect(screen.getByText("Signed")).toBeTruthy();
    expect(screen.getByText("$25.00 / hour")).toBeTruthy();
    expect(screen.getByText("Responsible principal: Salik Shah")).toBeTruthy();
    expect(screen.getByTestId("open-request-card")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View job" }));
    expect(onRouteChange).toHaveBeenCalledWith({ section: "jobs", jobId: "job_pub" });
  });

  it("sends hard filters to the service and explains an empty match", async () => {
    const workers = vi.fn(async () => makeWorkers({ workers: [], openRequests: [] }));
    const client = makeFakeClient({ workers });
    render(<HubView client={client} onRouteChange={vi.fn()} />);
    expect(await screen.findByText("No workers are listed in this directory yet")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Capability"), { target: { value: "ocr" } });
    fireEvent.click(screen.getByRole("button", { name: /Apply filters/i }));
    await waitFor(() =>
      expect(workers).toHaveBeenLastCalledWith({ capability: "ocr" }),
    );
    expect(await screen.findByText("No eligible workers match your hard filters")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Clear filters" })[0]!);
    await waitFor(() => expect(workers).toHaveBeenLastCalledWith({}));
  });

  it("shows a retryable error state", async () => {
    const workers = vi
      .fn()
      .mockRejectedValueOnce(new MarketplaceError("unreachable", "unreachable"))
      .mockResolvedValue(makeWorkers());
    const client = makeFakeClient({ workers });
    render(<HubView client={client} onRouteChange={vi.fn()} />);
    expect(await screen.findByTestId("operation-error")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(await screen.findByTestId("worker-card")).toBeTruthy();
  });

  it("shows the denied state without retry", async () => {
    const client = makeFakeClient({
      workers: async () => {
        throw new MarketplaceError("denied", "denied");
      },
    });
    render(<HubView client={client} onRouteChange={vi.fn()} />);
    expect(await screen.findByText("Permission required")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Try again/i })).toBeNull();
  });

  it("notes when the role cannot invite workers", async () => {
    const client = makeFakeClient({
      workers: async () =>
        makeWorkers({
          permissions: {
            role: "observer",
            canFund: false,
            canRelease: false,
            canVerify: false,
            canDispute: false,
            canApprove: false,
            canPublish: false,
            canInvite: false,
            canExport: false,
            canAppeal: false,
          },
        }),
    });
    render(<HubView client={client} onRouteChange={vi.fn()} />);
    expect(
      await screen.findByText("Inviting workers requires the invite permission for your role."),
    ).toBeTruthy();
  });
});
