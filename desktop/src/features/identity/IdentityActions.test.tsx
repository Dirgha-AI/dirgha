import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { setConfirmHandler, type ConfirmHandler } from "../../platform/confirmAction";
import { IdentityPanel } from "./IdentityPanel";
import { IdentityError } from "./identityContract";
import {
  fakeClient,
  installViewport,
} from "./identityTestSupport";

// The first render in a file pays jsdom/React warm-up on this host.
vi.setConfig({ testTimeout: 15000 });

let previousConfirm: ConfirmHandler;

beforeAll(() => {
  initI18n();
});

beforeEach(() => {
  __setLocaleForTests("en");
  window.localStorage.clear();
  previousConfirm = setConfirmHandler(async () => true);
  installViewport(1440);
});

afterEach(() => {
  setConfirmHandler(previousConfirm);
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  installViewport(1440);
});

describe("IdentityPanel actions", () => {
  it("switches account, reloads, and announces the result", async () => {
    const fake = fakeClient();
    render(<IdentityPanel client={fake.client} />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Switch to Difference Lab" }),
    );

    await waitFor(() =>
      expect(fake.client.switchAccount).toHaveBeenCalledWith("wsp_2"),
    );
    expect(fake.client.load).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("Switched to Difference Lab.")).toBeTruthy();
    const difference = screen
      .getAllByRole("listitem")
      .find((item) => item.textContent?.includes("Difference Lab"))!;
    expect(within(difference).getByText("Current")).toBeTruthy();
    expect(
      within(difference).getByRole("button", {
        name: "Switch to Difference Lab",
      }),
    ).toHaveProperty("disabled", true);
    expect(
      screen.getByRole("button", { name: "Switch to Analytical Engines" }),
    ).toHaveProperty("disabled", false);
  });

  it("requires confirmation before signing out and then shows the signed-out state", async () => {
    const fake = fakeClient();
    render(<IdentityPanel client={fake.client} />);

    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));

    await waitFor(() => expect(fake.client.signOut).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Not signed in")).toBeTruthy();
    expect(screen.getByText("Signed out on this device.")).toBeTruthy();
  });

  it("does nothing when sign-out is cancelled", async () => {
    const fake = fakeClient();
    setConfirmHandler(async () => false);
    render(<IdentityPanel client={fake.client} />);

    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));

    await waitFor(() => expect(screen.getByText("Ada Lovelace")).toBeTruthy());
    expect(fake.client.signOut).not.toHaveBeenCalled();
  });

  it("revokes a token, refreshes the list, and moves focus to the heading", async () => {
    const fake = fakeClient();
    render(<IdentityPanel client={fake.client} />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Revoke CI runner" }),
    );

    await waitFor(() =>
      expect(fake.client.revokeSession).toHaveBeenCalledWith("atk_1"),
    );
    expect(fake.client.load).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("Revoked CI runner.")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Revoke CI runner" }),
    ).toBeNull();
    expect(screen.getByText("ada-laptop")).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { level: 2, name: /Identity & access/ }),
    );
  });

  it("keeps the last real list and shows an action error when revoke fails", async () => {
    const fake = fakeClient({
      revokeError: new IdentityError(
        "failed",
        "The control plane refused the revoke.",
      ),
    });
    render(<IdentityPanel client={fake.client} />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Revoke CI runner" }),
    );

    expect(
      await screen.findByText("The control plane refused the revoke."),
    ).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("refused the revoke");
    expect(
      screen.getByRole("button", { name: "Revoke CI runner" }),
    ).toHaveProperty("disabled", false);
    expect(screen.getByText("ada-laptop")).toBeTruthy();
  });

  it("keeps action buttons keyboard-focusable and never persists identity data", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const removeItem = vi.spyOn(Storage.prototype, "removeItem");
    const fake = fakeClient();
    render(<IdentityPanel client={fake.client} />);

    const signOut = await screen.findByRole("button", { name: "Sign out" });
    signOut.focus();
    expect(document.activeElement).toBe(signOut);
    expect(signOut.tabIndex).toBe(0);

    const current = screen.getByRole("button", {
      name: "Switch to Analytical Engines",
    }) as HTMLButtonElement;
    expect(current.disabled).toBe(true);

    for (const button of screen.getAllByRole("button")) {
      if (!button.hasAttribute("aria-label")) {
        expect(button.textContent?.trim().length).toBeGreaterThan(0);
      }
    }

    fireEvent.click(
      screen.getByRole("button", { name: "Switch to Difference Lab" }),
    );
    await screen.findByText("Switched to Difference Lab.");
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await screen.findByText("Not signed in");

    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
  });
});
