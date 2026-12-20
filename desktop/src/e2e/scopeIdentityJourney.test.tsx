/**
 * Journey 1 — scope to identity to local sign-out, driven through the shell.
 *
 * At 768px the sidebar is visible. Choosing a workspace in the scope selector
 * writes the shared control-plane connection; Settings → Identity & access
 * then scopes the account to that workspace; signing out clears the local
 * credential and a remount tells the truth about the signed-out state.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../App";
import { __setLocaleForTests, initI18n } from "../app/i18n";
import { setConfirmHandler, type ConfirmHandler } from "../platform/confirmAction";
import {
  fakeControlPlaneFetch,
  installDomStubs,
  installViewport,
  shellProject,
  shellThread,
} from "./shellHarness";
import { FakeShellRuntime } from "./shellRuntime";

const CONNECTION_KEY = "dirgha.desktop.controlplane.v1";

vi.setConfig({ testTimeout: 120000, hookTimeout: 180000 });

let previousConfirm: ConfirmHandler;

beforeAll(async () => {
  installDomStubs();
  initI18n();
  // Warm the shell's real lazy Settings route so the identity assertions
  // measure the section, not a cold module transform.
  await import("../features/settings/SettingsDialog");
});

beforeEach(() => {
  __setLocaleForTests("en");
  installViewport(768);
  window.localStorage.clear();
  previousConfirm = setConfirmHandler(async () => true);
});

afterEach(() => {
  setConfirmHandler(previousConfirm);
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  installViewport(1440);
});

describe("desktop feature journeys — scope and identity", () => {
  it("chooses a workspace, shows it in identity, and resets honestly on sign-out", async () => {
    const { fetchMock, token } = fakeControlPlaneFetch({});
    vi.stubGlobal("fetch", fetchMock);
    window.localStorage.setItem(
      CONNECTION_KEY,
      JSON.stringify({
        baseUrl: "http://127.0.0.1:4100",
        authMode: "token",
        token,
        workspaceId: "wsp_alpha",
      }),
    );
    const runtime = new FakeShellRuntime({
      projects: [shellProject({ id: "project-alpha", displayName: "Repo Alpha" })],
      threads: [shellThread({ projectId: "project-alpha", title: "Alpha work" })],
    });

    const first = render(<App runtime={runtime} />);
    const trigger = await screen.findByRole("button", { name: /^Scope:/ }, { timeout: 30_000 });
    await waitFor(() => expect(trigger.textContent).toContain("Alpha"));

    // Choose the Beta workspace in the real sidebar scope selector.
    fireEvent.click(trigger);
    const scopeDialog = await screen.findByRole("dialog", { name: "Choose scope" }, { timeout: 20_000 });
    fireEvent.click(
      within(within(scopeDialog).getByRole("listbox", { name: "Workspace" })).getByRole(
        "option",
        { name: /Beta/ },
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: /^Scope:/ }).textContent).toContain(
      "Beta",
    );

    // Open Settings → Identity & access; the account is scoped to Beta.
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const settings = await screen.findByRole("dialog", { name: "Settings" }, { timeout: 20_000 });
    fireEvent.click(
      within(settings).getByRole("button", { name: "Identity & access" }),
    );
    expect(
      await within(settings).findByText("Ada Lovelace", {}, { timeout: 30_000 }),
    ).toBeTruthy();
    expect(
      await within(settings).findByText("beta-workstation", {}, { timeout: 30_000 }),
    ).toBeTruthy();
    const betaMembership = within(settings).getByText("Beta").closest("li");
    expect(betaMembership).not.toBeNull();
    expect(within(betaMembership as HTMLElement).getByText("Current")).toBeTruthy();

    // Local sign-out is visible and clears the stored credential + workspace.
    fireEvent.click(within(settings).getByRole("button", { name: "Sign out" }));
    expect(
      await within(settings).findByText("Not signed in", {}, { timeout: 30_000 }),
    ).toBeTruthy();
    expect(within(settings).getByText("Signed out on this device.")).toBeTruthy();
    expect(within(settings).queryByText("Ada Lovelace")).toBeNull();
    const stored = JSON.parse(
      window.localStorage.getItem(CONNECTION_KEY) ?? "{}",
    ) as { token?: string; workspaceId?: string | null };
    expect(stored.token).toBe("");
    expect(stored.workspaceId).toBeNull();

    // Closing and remounting the shell shows the honest signed-out state.
    fireEvent.click(within(settings).getByRole("button", { name: "Close settings" }));
    first.unmount();
    render(<App runtime={runtime} />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("button", { name: /^Scope:/ }).textContent,
        ).toContain("No workspace"),
      { timeout: 30_000 },
    );
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const freshSettings = await screen.findByRole("dialog", { name: "Settings" }, { timeout: 20_000 });
    fireEvent.click(
      within(freshSettings).getByRole("button", { name: "Identity & access" }),
    );
    expect(
      await within(freshSettings).findByText(
        "Identity service is not configured",
        {},
        { timeout: 30_000 },
      ),
    ).toBeTruthy();
    expect(within(freshSettings).queryByText("Ada Lovelace")).toBeNull();
  });
});
