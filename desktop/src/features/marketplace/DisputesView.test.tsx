import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { DisputesView } from "./DisputesView";
import { MarketplaceError } from "./marketplaceClient";
import { makeDisputes, makeFakeClient } from "./__tests__/fixtures";

initI18n();
afterEach(() => cleanup());

describe("DisputesView", () => {
  it("shows the empty state with the node caveat", async () => {
    const client = makeFakeClient({ disputes: async () => makeDisputes({ disputes: [] }) });
    render(<DisputesView client={client} route={{ section: "disputes" }} onRouteChange={vi.fn()} />);
    expect(await screen.findByText("No disputes")).toBeTruthy();
    expect(screen.getByText("Your completed work has no open cases.")).toBeTruthy();
    expect(
      screen.getByText("No case on this node does not prove there were no problems elsewhere."),
    ).toBeTruthy();
  });

  it("lists cases and opens a case route", async () => {
    const onRouteChange = vi.fn();
    render(
      <DisputesView
        client={makeFakeClient()}
        route={{ section: "disputes" }}
        onRouteChange={onRouteChange}
      />,
    );
    expect(await screen.findByTestId("dispute-card")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open case" }));
    expect(onRouteChange).toHaveBeenCalledWith({ section: "disputes", disputeId: "dsp_1" });
  });

  it("renders the case detail with claims, grants and allocation check", async () => {
    render(
      <DisputesView
        client={makeFakeClient()}
        route={{ section: "disputes", disputeId: "dsp_1" }}
        onRouteChange={vi.fn()}
      />,
    );
    expect(await screen.findByText("Case facts")).toBeTruthy();
    expect(screen.getByText("Incomplete")).toBeTruthy();
    expect(screen.getByText("Delivered")).toBeTruthy();
    expect(screen.getByText(/milestone:ms_1/)).toBeTruthy();
    expect(screen.getByText("Allocation sums to the amount at issue ($30.00).")).toBeTruthy();
    expect(screen.getByText("op_1")).toBeTruthy();
  });

  it("warns when the proposed allocation does not sum to the amount at issue", async () => {
    const base = makeDisputes().disputes[0]!;
    const client = makeFakeClient({
      disputes: async () =>
        makeDisputes({
          disputes: [
            {
              ...base,
              proposedAllocation: [
                { beneficiary: "p2", amount: { amountMinor: "1000", currency: "usd_cents" } },
              ],
            },
          ],
        }),
    });
    render(
      <DisputesView
        client={client}
        route={{ section: "disputes", disputeId: "dsp_1" }}
        onRouteChange={vi.fn()}
      />,
    );
    expect(
      await screen.findByText("Allocation ($10.00) does not sum to the amount at issue ($30.00)."),
    ).toBeTruthy();
  });

  it("handles a dispute id that is not in the list", async () => {
    render(
      <DisputesView
        client={makeFakeClient()}
        route={{ section: "disputes", disputeId: "missing" }}
        onRouteChange={vi.fn()}
      />,
    );
    expect(await screen.findByText("Dispute not found in this list")).toBeTruthy();
  });

  it("shows a denied state", async () => {
    const client = makeFakeClient({
      disputes: async () => {
        throw new MarketplaceError("denied", "denied");
      },
    });
    render(<DisputesView client={client} route={{ section: "disputes" }} onRouteChange={vi.fn()} />);
    expect(await screen.findByText("Permission required")).toBeTruthy();
  });
});
