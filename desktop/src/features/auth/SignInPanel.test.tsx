/**
 * The sign-in panel at the three layout widths (320, 768, 1440).
 *
 * jsdom has no layout engine, so this proves the responsive decision and the
 * reachability of every control rather than pixels: the same buttons, the
 * same labels and the same error text are in the tree at each width, and the
 * compact flag only changes the card's arrangement. The client is a fake, so
 * no network or port is involved.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import type { SsoClient } from "./oidcClient";
import type { SsoSnapshot } from "./snapshot";
import { SignInPanel } from "./SignInPanel";

export const SSO_WIDTHS = [320, 768, 1440] as const;

beforeAll(() => {
  initI18n();
});

function installViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      const matches = max ? width <= Number(max[1]) : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

/** A client whose snapshot the test sets directly; actions just record. */
function fakeClient(initial: SsoSnapshot): SsoClient & {
  calls: string[];
  update(next: SsoSnapshot): void;
} {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const calls: string[] = [];
  const publish = (next: SsoSnapshot) => {
    snapshot = { ...next, ephemeral: initial.ephemeral };
    for (const listener of [...listeners]) listener();
  };
  return {
    calls,
    snapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update: publish,
    async signIn() {
      calls.push("signIn");
      return { issuer: "https://idp.example.test", subject: "user-1", expiresAt: 0 };
    },
    async restore() {
      return null;
    },
    async refresh() {
      return { issuer: "https://idp.example.test", subject: "user-1", expiresAt: 0 };
    },
    async signOut() {
      calls.push("signOut");
      return { revoked: true };
    },
    cancel() {
      calls.push("cancel");
    },
  };
}

const signedOut: SsoSnapshot = { status: "signed-out", ephemeral: true };

afterEach(() => {
  cleanup();
});

for (const width of SSO_WIDTHS) {
  describe(`sign-in panel at ${width}px`, () => {
    beforeEach(() => installViewport(width));

    it("keeps the sign-in control reachable", () => {
      const client = fakeClient(signedOut);
      render(<SignInPanel client={client} />);

      const button = screen.getByRole("button", { name: "Sign in" });
      expect(button).toBeTruthy();
      expect(screen.getByRole("heading").textContent).toContain("identity provider");

      fireEvent.click(button);
      expect(client.calls).toEqual(["signIn"]);
    });

    it("marks the card compact only below the narrow breakpoint", () => {
      const { container } = render(<SignInPanel client={fakeClient(signedOut)} />);
      const panel = container.querySelector("section");
      expect(panel?.getAttribute("data-compact")).toBe(
        width <= 720 ? "true" : "false",
      );
    });

    it("renders a provider failure as an alert and offers a retry", () => {
      const client = fakeClient({
        status: "error",
        ephemeral: true,
        error: { code: "state_mismatch" },
      });
      render(<SignInPanel client={client} />);

      const alert = screen.getByRole("alert");
      expect(alert.textContent).toContain("did not match this sign-in request");
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    });

    it("shows the session and the sign-out control without any token", () => {
      const client = fakeClient({
        status: "signed-in",
        ephemeral: true,
        identity: {
          issuer: "https://idp.example.test",
          subject: "user-1",
          email: "asha@example.test",
          expiresAt: Date.now() + 300_000,
        },
      });
      const { container } = render(<SignInPanel client={client} />);

      expect(screen.getByText(/asha@example\.test/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
      expect(container.textContent).not.toMatch(/access_token|refresh_token|Bearer /);
      expect(container.textContent).toContain("keeps the session in memory only");

      fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
      expect(client.calls).toEqual(["signOut"]);
    });

    it("offers Cancel while the browser is open", () => {
      const client = fakeClient({
        status: "authorizing",
        ephemeral: true,
        authorizationHost: "idp.example.test",
      });
      render(<SignInPanel client={client} />);

      expect(screen.getByText(/Waiting for your browser/)).toBeTruthy();
      expect(screen.getByText(/idp\.example\.test/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(client.calls).toEqual(["cancel"]);
    });
  });
}
