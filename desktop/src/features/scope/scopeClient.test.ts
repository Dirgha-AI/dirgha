import { describe, expect, it, vi } from "vitest";

import { ControlPlaneError, type ControlPlaneTarget } from "../controlplane/controlPlaneClient";
import {
  EMPTY_CONNECTION,
  type ControlPlaneConnection,
} from "../controlplane/controlPlaneConnection";
import { ScopeError, createControlPlaneScopeClient } from "./scopeClient";

const connection: ControlPlaneConnection = {
  ...EMPTY_CONNECTION,
  baseUrl: "http://127.0.0.1:4100",
  token: "tok_test",
  workspaceId: "wsp_1",
};

describe("createControlPlaneScopeClient", () => {
  it("reports unconfigured without touching the network", async () => {
    const createClient = vi.fn();
    const client = createControlPlaneScopeClient({
      connection: { ...EMPTY_CONNECTION, token: "" },
      createClient,
    });
    await expect(client.load()).rejects.toMatchObject({
      name: "ScopeError",
      phase: "unconfigured",
    });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("maps the account and its workspaces from the existing identity call", async () => {
    const target = vi.fn();
    const createClient = vi.fn((value: ControlPlaneTarget) => {
      target(value);
      return {
        identity: vi.fn().mockResolvedValue({
          user: { id: "usr_1", email: "ada@example.com", name: "Ada" },
          workspaces: [
            { id: "wsp_1", name: "Alpha", slug: "alpha" },
            { id: "wsp_2", name: "Beta", slug: "beta" },
          ],
        }),
      };
    });
    const client = createControlPlaneScopeClient({ connection, createClient });

    const snapshot = await client.load();

    expect(target).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:4100",
      authMode: "token",
      token: "tok_test",
    });
    expect(snapshot.organization).toEqual({
      id: "account:usr_1",
      name: "Ada",
      detail: "ada@example.com",
    });
    expect(snapshot.workspaces.map((workspace) => workspace.id)).toEqual([
      "wsp_1",
      "wsp_2",
    ]);
  });

  it("falls back to the email when the account has no name", async () => {
    const client = createControlPlaneScopeClient({
      connection,
      createClient: () => ({
        identity: async () => ({
          user: { id: "usr_1", email: "ada@example.com", name: "  " },
          workspaces: [],
        }),
      }),
    });
    const snapshot = await client.load();
    expect(snapshot.organization.name).toBe("ada@example.com");
  });

  it("drops workspaces with no id instead of rendering them blank", async () => {
    const client = createControlPlaneScopeClient({
      connection,
      createClient: () => ({
        identity: async () => ({
          user: { id: "usr_1", email: "ada@example.com", name: "Ada" },
          workspaces: [
            { id: "", name: "Broken", slug: "broken" },
            { id: "wsp_1", name: "Alpha", slug: "alpha" },
          ],
        }),
      }),
    });
    const snapshot = await client.load();
    expect(snapshot.workspaces.map((workspace) => workspace.id)).toEqual(["wsp_1"]);
  });

  it("maps an unreachable control plane to offline", async () => {
    const client = createControlPlaneScopeClient({
      connection,
      createClient: () => ({
        identity: async () => {
          throw new ControlPlaneError("unreachable", "127.0.0.1:4100 did not answer.");
        },
      }),
    });
    await expect(client.load()).rejects.toMatchObject({
      name: "ScopeError",
      phase: "offline",
      message: "127.0.0.1:4100 did not answer.",
    });
  });

  it("maps a refused credential to unauthorized, not offline", async () => {
    const client = createControlPlaneScopeClient({
      connection,
      createClient: () => ({
        identity: async () => {
          throw new ControlPlaneError("unauthorized", "Token rejected", 401);
        },
      }),
    });
    await expect(client.load()).rejects.toMatchObject({
      name: "ScopeError",
      phase: "unauthorized",
    });
  });

  it("keeps an unreadable response a plain error with its reason", async () => {
    const client = createControlPlaneScopeClient({
      connection,
      createClient: () => ({
        identity: async () => {
          throw new ControlPlaneError("invalid_response", "The session response has no workspaces.");
        },
      }),
    });
    const failure = await client.load().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ScopeError);
    expect((failure as ScopeError).phase).toBe("error");
    expect((failure as ScopeError).message).toBe("The session response has no workspaces.");
  });
});
