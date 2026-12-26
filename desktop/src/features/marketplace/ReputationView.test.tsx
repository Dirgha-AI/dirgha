import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import { ReputationView } from "./ReputationView";
import { MarketplaceError } from "./marketplaceClient";
import { makeFakeClient, makeReputation } from "./__tests__/fixtures";

initI18n();
afterEach(() => cleanup());

describe("ReputationView", () => {
  it("shows the empty state without inferring untrustworthiness", async () => {
    const client = makeFakeClient({ reputation: async () => makeReputation({ profiles: [] }) });
    render(
      <ReputationView client={client} route={{ section: "reputation" }} onRouteChange={vi.fn()} />,
    );
    expect(await screen.findByText("No publicly consented outcome history yet")).toBeTruthy();
    expect(screen.getByText("A profile is not inferred to be untrustworthy because it is new.")).toBeTruthy();
  });

  it("renders capability outcomes, public badges and the appeal route", async () => {
    render(
      <ReputationView
        client={makeFakeClient()}
        route={{ section: "reputation" }}
        onRouteChange={vi.fn()}
      />,
    );
    expect(await screen.findByText("Outcomes by capability")).toBeTruthy();
    expect(screen.getByText("Annotation")).toBeTruthy();
    expect(screen.getByText("12-completed")).toBeTruthy();
    expect(screen.getByText("Public badges")).toBeTruthy();
    expect(screen.getByRole("link", { name: "mailto:appeals@example.invalid" })).toBeTruthy();
  });

  it("distinguishes a private aggregate from public badges", async () => {
    const base = makeReputation().profiles[0]!;
    const client = makeFakeClient({
      reputation: async () =>
        makeReputation({
          profiles: [{ ...base, visibility: "private-aggregate", publicBadges: [] }],
        }),
    });
    render(
      <ReputationView client={client} route={{ section: "reputation" }} onRouteChange={vi.fn()} />,
    );
    expect(await screen.findByText("Private aggregate")).toBeTruthy();
    expect(screen.getByText("This aggregate is visible only to you; it is not a public badge.")).toBeTruthy();
  });

  it("lets the profile picker change the selected principal", async () => {
    const base = makeReputation().profiles[0]!;
    const client = makeFakeClient({
      reputation: async () =>
        makeReputation({
          profiles: [
            base,
            { ...base, principalId: "p2", displayName: "Second Guild" },
          ],
        }),
    });
    const onRouteChange = vi.fn();
    render(
      <ReputationView
        client={client}
        route={{ section: "reputation" }}
        onRouteChange={onRouteChange}
      />,
    );
    await screen.findByText("Outcomes by capability");
    fireEvent.click(screen.getByRole("button", { name: /Second Guild/ }));
    expect(onRouteChange).toHaveBeenCalledWith({ section: "reputation", principalId: "p2" });
  });

  it("shows a denied state", async () => {
    const client = makeFakeClient({
      reputation: async () => {
        throw new MarketplaceError("denied", "denied");
      },
    });
    render(
      <ReputationView client={client} route={{ section: "reputation" }} onRouteChange={vi.fn()} />,
    );
    expect(await screen.findByText("Permission required")).toBeTruthy();
  });
});
