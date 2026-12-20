import { describe, expect, it } from "vitest";

import {
  IdentityError,
  parseDeviceSessions,
  parseIdentity,
  parseTokenSessions,
} from "./identityContract";

function failure(run: () => unknown): IdentityError {
  try {
    run();
  } catch (error) {
    if (error instanceof IdentityError) return error;
    throw error;
  }
  throw new Error("expected the parser to reject its input");
}

describe("identity wire parsing", () => {
  it("reads the session response into a user and its organizations", () => {
    expect(
      parseIdentity({
        user: { id: "usr_1", email: "ada@example.com", name: "Ada Lovelace" },
        workspaces: [
          { id: "wsp_1", name: "Analytical Engines", slug: "analytical", role: "admin" },
          { id: "wsp_2", name: "Difference Lab", slug: "difference" },
        ],
      }),
    ).toEqual({
      user: { id: "usr_1", email: "ada@example.com", name: "Ada Lovelace" },
      memberships: [
        { id: "wsp_1", name: "Analytical Engines", slug: "analytical", role: "admin" },
        { id: "wsp_2", name: "Difference Lab", slug: "difference", role: null },
      ],
    });
  });

  it("rejects a session response with a missing user or organization fields", () => {
    expect(failure(() => parseIdentity({ workspaces: [] })).kind).toBe("invalid_response");
    expect(
      failure(() =>
        parseIdentity({
          user: { id: "", email: "a@b.c", name: "A" },
          workspaces: [],
        }),
      ).kind,
    ).toBe("invalid_response");
    expect(
      failure(() =>
        parseIdentity({
          user: { id: "usr_1", email: "a@b.c", name: "A" },
          workspaces: [{ id: "wsp_1", slug: "x" }],
        }),
      ).kind,
    ).toBe("invalid_response");
  });

  it("keeps an account with zero organizations instead of inventing one", () => {
    expect(
      parseIdentity({
        user: { id: "usr_1", email: "a@b.c", name: "A" },
        workspaces: [],
      }).memberships,
    ).toEqual([]);
  });

  it("maps devices to read-only sessions and keeps their public context", () => {
    expect(
      parseDeviceSessions({
        devices: [
          {
            id: "dev_1",
            hostname: "ada-laptop",
            platform: "linux",
            repo: "dirgha",
            branch: "main",
            lastSeenAt: "2026-12-19T10:00:00.000Z",
          },
        ],
      }),
    ).toEqual([
      {
        id: "dev_1",
        kind: "device",
        label: "ada-laptop",
        detail: "linux · dirgha · main",
        lastSeenAt: "2026-12-19T10:00:00.000Z",
        revocable: false,
      },
    ]);
  });

  it("maps active access tokens to revocable sessions and hides revoked rows", () => {
    const tokens = [
      {
        id: "atk_1",
        name: "CI runner",
        tokenPrefix: "drg_live_abc",
        lastUsedAt: null,
        revokedAt: null,
      },
      {
        id: "atk_2",
        name: "Old laptop",
        tokenPrefix: "drg_live_def",
        lastUsedAt: "2026-01-01T00:00:00.000Z",
        revokedAt: "2026-02-01T00:00:00.000Z",
      },
    ];
    expect(parseTokenSessions({ tokens })).toEqual([
      {
        id: "atk_1",
        kind: "access_token",
        label: "CI runner",
        detail: "drg_live_abc",
        lastSeenAt: null,
        revocable: true,
      },
    ]);
  });

  it("fails closed on a malformed device or token list", () => {
    expect(failure(() => parseDeviceSessions({})).kind).toBe("invalid_response");
    expect(failure(() => parseDeviceSessions({ devices: [{ id: "dev_1" }] })).kind).toBe(
      "invalid_response",
    );
    expect(failure(() => parseTokenSessions({ tokens: [{ id: "atk_1" }] })).kind).toBe(
      "invalid_response",
    );
  });
});
