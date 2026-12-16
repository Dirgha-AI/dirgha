import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsSectionProps } from "../settingsSections";
import { UsageSection } from "./UsageSection";

const mocks = vi.hoisted(() => ({
  identity: vi.fn(),
  chatQuota: vi.fn(),
  usable: true,
}));

vi.mock("../../controlplane/controlPlaneClient", () => ({
  ControlPlaneClient: class {
    identity = mocks.identity;
    chatQuota = mocks.chatQuota;
  },
  targetOf: (connection: unknown) => connection,
}));

vi.mock("../../controlplane/controlPlaneConnection", () => ({
  loadConnection: () => ({
    baseUrl: "http://localhost:4100",
    authMode: "token",
    token: "drg_test",
    workspaceId: "ws-1",
  }),
  connectionUsable: () => mocks.usable,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

afterEach(cleanup);

beforeEach(() => {
  mocks.identity.mockReset();
  mocks.chatQuota.mockReset();
  mocks.usable = true;
  mocks.identity.mockResolvedValue({
    user: { id: "u1", email: "a@example.test" },
    workspaces: [{ id: "ws-1", name: "W", slug: "w" }],
  });
});

function props(): SettingsSectionProps {
  return {
    settings: {
      models: [
        { id: "model-1", contextWindow: 128000, maxOutputTokens: 4096, source: "registry" },
      ],
    },
  } as unknown as SettingsSectionProps;
}

describe("UsageSection live quota", () => {
  it("renders quota fields when the control plane answers", async () => {
    mocks.chatQuota.mockResolvedValue({
      used: 3,
      limit: 50,
      remaining: 47,
      paid: false,
      plan: "community",
    });
    render(<UsageSection {...props()} />);
    expect(await screen.findByText("Hosted messages used")).toBeTruthy();
    expect(screen.getByText("community")).toBeTruthy();
    expect(screen.getByText("47")).toBeTruthy();
    expect(mocks.chatQuota).toHaveBeenCalledWith("ws-1", expect.anything());
    // Capacity table still stands alongside the live block.
    expect(screen.getByText("model-1")).toBeTruthy();
  });

  it("renders an explicit dash for fields the response omitted", async () => {
    mocks.chatQuota.mockResolvedValue({
      used: 3,
      limit: Number.NaN,
      remaining: Number.NaN,
      paid: false,
      plan: null,
    });
    render(<UsageSection {...props()} />);
    await screen.findByText("Hosted messages used");
    expect(screen.getAllByText("—").length).toBe(3);
  });

  it("keeps the capacity table and states unavailability when disconnected", async () => {
    mocks.usable = false;
    render(<UsageSection {...props()} />);
    expect(await screen.findByText(/Live quota is unavailable/)).toBeTruthy();
    expect(screen.getByText("model-1")).toBeTruthy();
    expect(mocks.chatQuota).not.toHaveBeenCalled();
  });

  it("falls back to the unavailable note when the quota request fails", async () => {
    mocks.chatQuota.mockRejectedValue(new Error("unreachable"));
    render(<UsageSection {...props()} />);
    expect(await screen.findByText(/Live quota is unavailable/)).toBeTruthy();
    expect(screen.getByText("model-1")).toBeTruthy();
  });
});
