import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { ReceiptsView } from "./ReceiptsView";
import { MarketplaceError } from "./marketplaceClient";
import { makeFakeClient, makeReceipts } from "./__tests__/fixtures";

initI18n();
afterEach(() => cleanup());

describe("ReceiptsView", () => {
  it("renders receipts with explicit status and offline verification", async () => {
    const client = makeFakeClient();
    render(<ReceiptsView client={client} />);
    expect(await screen.findByTestId("receipt-card")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Rail settlement/ })).toBeTruthy();
    expect(screen.getByText("rcpt_1")).toBeTruthy();
    expect(screen.getByText("Released milestone 1")).toBeTruthy();
    expect(screen.getByText("Settled")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Verify offline/i }));
    expect(await screen.findByTestId("receipt-verification")).toBeTruthy();
    expect(screen.getByText("Offline check: Legacy unchecked")).toBeTruthy();
  });

  it("flags failed attempts and missing external confirmation", async () => {
    const client = makeFakeClient({
      receipts: async () =>
        makeReceipts({
          receipts: [
            {
              ...makeReceipts().receipts[0]!,
              receiptId: "rcpt_fail",
              status: "failed",
              externalState: "pending",
              summary: "Payment attempt failed",
            },
          ],
        }),
    });
    render(<ReceiptsView client={client} />);
    expect(await screen.findByText("1 receipt(s) need attention")).toBeTruthy();
    expect(screen.getByText("Payment attempt failed")).toBeTruthy();
  });

  it("shows the empty state and no-match state separately", async () => {
    const receipts = vi.fn(async () => makeReceipts({ receipts: [] }));
    const client = makeFakeClient({ receipts });
    render(<ReceiptsView client={client} />);
    expect(await screen.findByText("No receipts for this wallet yet")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Job id"), { target: { value: "job_9" } });
    fireEvent.click(screen.getByRole("button", { name: /Apply filters/i }));
    await waitFor(() => expect(receipts).toHaveBeenLastCalledWith({ jobId: "job_9" }));
    expect(await screen.findByText("No receipts match these filters")).toBeTruthy();
  });

  it("shows a denied state", async () => {
    const client = makeFakeClient({
      receipts: async () => {
        throw new MarketplaceError("denied", "denied");
      },
    });
    render(<ReceiptsView client={client} />);
    expect(await screen.findByText("Permission required")).toBeTruthy();
  });
});
