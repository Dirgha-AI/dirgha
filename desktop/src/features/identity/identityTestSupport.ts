/**
 * Shared fixtures for the identity tests. Not imported by the app: the panel
 * tests inject these fake clients and no sample account ever ships.
 */

import { vi } from "vitest";

import {
  IdentityError,
  type IdentityLoad,
  type IdentitySnapshot,
} from "./identityContract";
import type { IdentityClient } from "./identityClient";

export const WIDTHS = [320, 768, 1440] as const;

export function installViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      return {
        get matches() {
          return max ? width <= Number(max[1]) : false;
        },
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      };
    },
  });
}

export function snapshot(
  overrides: Partial<IdentitySnapshot> = {},
): IdentitySnapshot {
  return {
    user: { id: "usr_1", email: "ada@example.com", name: "Ada Lovelace" },
    memberships: [
      { id: "wsp_1", name: "Analytical Engines", slug: "analytical", role: "admin" },
      { id: "wsp_2", name: "Difference Lab", slug: "difference", role: "viewer" },
    ],
    activeMembershipId: "wsp_1",
    sessions: {
      status: "ready",
      omitted: null,
      items: [
        {
          id: "dev_1",
          kind: "device",
          label: "ada-laptop",
          detail: "linux · dirgha · main",
          lastSeenAt: "2026-12-19T10:00:00.000Z",
          revocable: false,
        },
        {
          id: "atk_1",
          kind: "access_token",
          label: "CI runner",
          detail: "drg_live_abc",
          lastSeenAt: null,
          revocable: true,
        },
      ],
    },
    ...overrides,
  };
}

export interface FakeOptions {
  snapshot?: IdentitySnapshot | null;
  loadError?: unknown;
  switchError?: unknown;
  signOutError?: unknown;
  revokeError?: unknown;
}

export function fakeClient(options: FakeOptions = {}) {
  let current: IdentitySnapshot | null =
    options.snapshot === undefined ? snapshot() : options.snapshot;
  let loadError = options.loadError;
  const client: IdentityClient = {
    source: "fake",
    description: "Test identity service.",
    load: vi.fn(async (): Promise<IdentityLoad> => {
      if (loadError) {
        const error = loadError;
        loadError = undefined;
        throw error;
      }
      return current
        ? { status: "ready", snapshot: current }
        : { status: "signed_out" };
    }),
    switchAccount: vi.fn(async (membershipId: string) => {
      if (options.switchError) throw options.switchError;
      if (!current) throw new IdentityError("unauthorized", "Not signed in.");
      current = { ...current, activeMembershipId: membershipId };
    }),
    signOut: vi.fn(async () => {
      if (options.signOutError) throw options.signOutError;
      current = null;
    }),
    revokeSession: vi.fn(async (sessionId: string) => {
      if (options.revokeError) throw options.revokeError;
      if (!current || current.sessions.status !== "ready") return;
      current = {
        ...current,
        sessions: {
          status: "ready",
          omitted: null,
          items: current.sessions.items.filter((item) => item.id !== sessionId),
        },
      };
    }),
  };
  return { client, current: () => current };
}
