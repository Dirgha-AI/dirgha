import { renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ConnectionInfo } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";
import { useProviderConnections } from "./useProviderConnections";

const connection: ConnectionInfo = {
  id: "openai",
  label: "OpenAI",
  providerName: "openai",
  adapter: "openai_compat",
  apiBase: "https://api.openai.com/v1",
  apiKeyEnv: "OPENAI_API_KEY",
  modelCatalog: "openai",
  manualModels: [],
  manualModelEntries: [],
  configured: true,
  credentialSource: "environment",
  local: false,
  enabled: true,
  explicit: false,
};

function fakeRuntime(connections: ConnectionInfo[]) {
  const request = vi.fn(async (method: string) => {
    if (method === "provider/list") {
      return {
        connections,
        templates: [],
        configPath: "/tmp/config.json",
        credentialPath: "/tmp/credentials.json",
      };
    }
    throw new Error(`unexpected method: ${method}`);
  });
  return { runtime: { request } as unknown as ClientRuntime, request };
}

describe("useProviderConnections", () => {
  it("waits until enabled before loading the connection catalog", async () => {
    const { runtime, request } = fakeRuntime([connection]);
    const { result, rerender } = renderHook(
      ({ enabled }) => useProviderConnections(runtime, enabled, enabled ? "rev-1" : null),
      { initialProps: { enabled: false } },
    );
    expect(request).not.toHaveBeenCalled();
    expect(result.current).toBeNull();

    rerender({ enabled: true });
    await waitFor(() => expect(result.current).toEqual([connection]));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("provider/list", {});
  });

  it("reloads when the refresh key moves", async () => {
    const first = [connection];
    const second = [{ ...connection, configured: false, credentialSource: "missing" as const }];
    let current = first;
    const request = vi.fn(async () => ({
      connections: current,
      templates: [],
      configPath: "/tmp/config.json",
      credentialPath: "/tmp/credentials.json",
    }));
    const runtime = { request } as unknown as ClientRuntime;
    const { result, rerender } = renderHook(
      ({ key }) => useProviderConnections(runtime, true, key),
      { initialProps: { key: "rev-1:closed" } },
    );
    await waitFor(() => expect(result.current).toEqual(first));

    current = second;
    rerender({ key: "rev-2:closed" });
    await waitFor(() => expect(result.current).toEqual(second));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps the last known catalog when the request fails", async () => {
    let fail = false;
    const request = vi.fn(async () => {
      if (fail) throw new Error("offline");
      return {
        connections: [connection],
        templates: [],
        configPath: "/tmp/config.json",
        credentialPath: "/tmp/credentials.json",
      };
    });
    const runtime = { request } as unknown as ClientRuntime;
    const { result, rerender } = renderHook(
      ({ key }) => useProviderConnections(runtime, true, key),
      { initialProps: { key: "rev-1" } },
    );
    await waitFor(() => expect(result.current).toEqual([connection]));

    fail = true;
    rerender({ key: "rev-2" });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(result.current).toEqual([connection]);
  });
});
