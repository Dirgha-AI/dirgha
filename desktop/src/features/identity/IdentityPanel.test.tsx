import {
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { setConfirmHandler, type ConfirmHandler } from "../../platform/confirmAction";
import { IdentityPanel } from "./IdentityPanel";
import { IdentitySection } from "./IdentitySection";
import {
  IdentityError,
  type IdentityLoad,
} from "./identityContract";
import {
  fakeClient,
  installViewport,
  snapshot,
  WIDTHS,
} from "./identityTestSupport";
import { unavailableIdentityClient, type IdentityClient } from "./identityClient";

// jsdom + React warm-up on this host can take a few seconds for the first
// render; the assertions themselves are fast.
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

describe("IdentityPanel at the three shell widths", () => {
  for (const width of WIDTHS) {
    it(`keeps the account, switch, sign-out and revoke controls at ${width}px`, async () => {
      installViewport(width);
      render(<IdentityPanel client={fakeClient().client} />);

      const region = await screen.findByRole("region", {
        name: /Identity & access/,
      });
      expect(region.getAttribute("data-layout")).toBe(
        width <= 720 ? "narrow" : "wide",
      );
      expect(await screen.findByText("Ada Lovelace")).toBeTruthy();
      expect(screen.getByText("ada@example.com")).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Switch to Difference Lab" }),
      ).toBeTruthy();
      expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
      expect(
        screen.getByRole("button", { name: "Revoke CI runner" }),
      ).toBeTruthy();
      expect(
        screen.getByRole("table", {
          name: /Devices and access tokens for the active organization/,
        }),
      ).toBeTruthy();
    });
  }
});

describe("IdentityPanel honest states", () => {
  it("says it is loading before the first answer arrives", async () => {
    let resolve!: (value: IdentityLoad) => void;
    const pending = new Promise<IdentityLoad>((done) => {
      resolve = done;
    });
    const client: IdentityClient = {
      ...fakeClient().client,
      load: vi.fn(() => pending),
    };
    render(<IdentityPanel client={client} />);

    expect(screen.getByRole("status").textContent).toContain(
      "Loading the account…",
    );
    resolve({ status: "ready", snapshot: snapshot() });
    expect(await screen.findByText("Ada Lovelace")).toBeTruthy();
  });

  it("renders a signed-out device without inventing an account", async () => {
    render(<IdentityPanel client={fakeClient({ snapshot: null }).client} />);

    expect(await screen.findByText("Not signed in")).toBeTruthy();
    expect(
      screen.getByText(/Sign in through the Control plane workspace/),
    ).toBeTruthy();
    expect(screen.queryByText("Ada Lovelace")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("names an unconfigured identity service and where to configure it", async () => {
    render(
      <IdentityPanel client={unavailableIdentityClient("nothing configured")} />,
    );

    expect(
      await screen.findByText("Identity service is not configured"),
    ).toBeTruthy();
    expect(screen.getAllByText("nothing configured").length).toBeGreaterThan(0);
    expect(screen.getByText(/Control plane workspace/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText("Ada Lovelace")).toBeNull();
  });

  it("reports an unavailable identity service and recovers on retry", async () => {
    const fake = fakeClient({
      loadError: new IdentityError(
        "unreachable",
        "The control plane did not answer.",
      ),
    });
    render(<IdentityPanel client={fake.client} />);

    expect(
      await screen.findByText("Identity service unavailable"),
    ).toBeTruthy();
    expect(screen.getByText("The control plane did not answer.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Ada Lovelace")).toBeTruthy();
    expect(fake.client.load).toHaveBeenCalledTimes(2);
  });

  it("states that the session list is unavailable instead of showing an empty one", async () => {
    render(
      <IdentityPanel
        client={
          fakeClient({
            snapshot: snapshot({
              sessions: {
                status: "unavailable",
                reason: "The access-token list needs an admin role.",
              },
            }),
          }).client
        }
      />,
    );

    expect(await screen.findByText(/session list is unavailable/i)).toBeTruthy();
    expect(
      screen.getByText(/The access-token list needs an admin role\./),
    ).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("button", { name: /Revoke/ })).toBeNull();
  });

  it("keeps the readable list and explains the part that was omitted", async () => {
    render(
      <IdentityPanel
        client={
          fakeClient({
            snapshot: snapshot({
              sessions: {
                status: "ready",
                omitted:
                  "The access-token list needs an admin role in this organization.",
                items: [
                  {
                    id: "dev_1",
                    kind: "device",
                    label: "ada-laptop",
                    detail: "linux",
                    lastSeenAt: null,
                    revocable: false,
                  },
                ],
              },
            }),
          }).client
        }
      />,
    );

    expect(await screen.findByText("ada-laptop")).toBeTruthy();
    expect(
      screen.getByText(
        "The access-token list needs an admin role in this organization.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Revoke/ })).toBeNull();
  });

  it("injects the unavailable client when no control plane is configured", async () => {
    render(<IdentitySection />);

    expect(
      await screen.findByText("Identity service is not configured"),
    ).toBeTruthy();
    expect(screen.queryByText("Ada Lovelace")).toBeNull();
  });
});
