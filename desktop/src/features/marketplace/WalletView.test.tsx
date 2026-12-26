import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { WalletView } from "./WalletView";
import { MarketplaceError, type MarketplaceCommandParams } from "./marketplaceClient";
import { makeFakeClient, makePermissions, makeWallet } from "./__tests__/fixtures";

initI18n();
afterEach(() => cleanup());

describe("WalletView", () => {
  it("renders balances, rail status and simulation notice", async () => {
    const client = makeFakeClient();
    render(<WalletView client={client} route={{ section: "wallet" }} onRouteChange={vi.fn()} />);
    expect(await screen.findByTestId("wallet-balance")).toBeTruthy();
    expect(screen.getByText("$1,750.00")).toBeTruthy();
    expect(screen.getAllByText("$350.00").length).toBeGreaterThan(0);
    expect(screen.getByText("$0.00")).toBeTruthy();
    expect(
      screen.getByText(
        "This wallet is connected to a simulated rail: balances are test values and no real funds move.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Reserved for job_1")).toBeTruthy();
  });

  it("shows the wallet empty state with the simulation explanation", async () => {
    const client = makeFakeClient({
      wallet: async () =>
        makeWallet({ balances: [], activity: [], linkedJobs: [], caps: [], approvals: [] }),
    });
    render(<WalletView client={client} route={{ section: "wallet" }} onRouteChange={vi.fn()} />);
    expect(await screen.findByText("No wallet activity yet")).toBeTruthy();
    expect(
      screen.getByText(
        "Create a wallet or connect an authorized organization wallet. No funds have been reserved.",
      ),
    ).toBeTruthy();
  });

  it("shows the caps empty state", async () => {
    const client = makeFakeClient({ wallet: async () => makeWallet({ caps: [] }) });
    render(
      <WalletView
        client={client}
        route={{ section: "wallet", walletTab: "caps" }}
        onRouteChange={vi.fn()}
      />,
    );
    expect(await screen.findByText("No job mandate yet")).toBeTruthy();
    expect(
      screen.getByText("Caps you set apply to future jobs; no existing order is changed implicitly."),
    ).toBeTruthy();
  });

  it("shows the approvals empty state", async () => {
    const client = makeFakeClient({ wallet: async () => makeWallet({ approvals: [] }) });
    render(
      <WalletView
        client={client}
        route={{ section: "wallet", walletTab: "approvals" }}
        onRouteChange={vi.fn()}
      />,
    );
    expect(await screen.findByText("No approvals required")).toBeTruthy();
    expect(screen.getByText("You have no authorized actions awaiting review.")).toBeTruthy();
  });

  it("confirms an approval decision with the approval revision", async () => {
    const command = vi.fn(async (_params: MarketplaceCommandParams) => ({
      jobId: "job_1",
      revision: 3,
      jobState: "funded",
      fundsState: "funded",
      executionState: "not_started",
      operationId: "op_9",
      operationStatus: "succeeded" as const,
      externalState: null,
      receiptRefs: [],
      nextAllowedActions: [],
      message: null,
    }));
    const client = makeFakeClient({ command });
    render(
      <WalletView
        client={client}
        route={{ section: "wallet", walletTab: "approvals" }}
        onRouteChange={vi.fn()}
      />,
    );
    expect(await screen.findByTestId("approval-card")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByText("Approve Production order")).toBeTruthy();
    const confirm = screen.getByRole("region", { name: "Confirm approval decision" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
    expect(command.mock.calls[0]![0]).toMatchObject({
      command: "approve",
      jobId: "job_1",
      approvalId: "ap_1",
      expectedRevision: 2,
    });
    expect(await screen.findByText("Operation confirmed")).toBeTruthy();
  });

  it("does not offer approval actions without the approval permission", async () => {
    const client = makeFakeClient({
      wallet: async () => makeWallet({ permissions: makePermissions({ canApprove: false }) }),
    });
    render(
      <WalletView
        client={client}
        route={{ section: "wallet", walletTab: "approvals" }}
        onRouteChange={vi.fn()}
      />,
    );
    expect(await screen.findByTestId("approval-card")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(
      screen.getByText("Approving requires the approval permission for your role."),
    ).toBeTruthy();
  });

  it("shows a retryable error and a denied state", async () => {
    const wallet = vi
      .fn()
      .mockRejectedValueOnce(new MarketplaceError("unavailable", "unavailable"))
      .mockRejectedValueOnce(new MarketplaceError("denied", "denied"));
    const client = makeFakeClient({ wallet });
    render(<WalletView client={client} route={{ section: "wallet" }} onRouteChange={vi.fn()} />);
    expect(await screen.findByTestId("operation-error")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(await screen.findByText("Permission required")).toBeTruthy();
  });

  it("switches wallet tabs through the route", async () => {
    const onRouteChange = vi.fn();
    render(
      <WalletView
        client={makeFakeClient()}
        route={{ section: "wallet" }}
        onRouteChange={onRouteChange}
      />,
    );
    await screen.findByTestId("wallet-balance");
    fireEvent.click(screen.getByRole("tab", { name: /Caps & mandates/ }));
    expect(onRouteChange).toHaveBeenCalledWith({ section: "wallet", walletTab: "caps" });
  });
});
