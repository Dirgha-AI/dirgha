/**
 * T-75 (handoff): the GPU provider adapter must dial a pinned address, refuse
 * redirects, and never forward the manifest auth header to a redirect target.
 * The offline `skipDns` certification check must not read as a runtime verdict.
 *
 * Every case injects a resolver and a connector; nothing contacts a real cloud
 * or metadata endpoint.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  certifyProviderManifest,
  HttpGPUProvider,
  type ExternalGPUProviderManifest,
} from "../provider-spec.js";
import type { ConnectorFn, ConnectorRequest } from "../../utils/safe-fetch.js";

const MANIFEST: ExternalGPUProviderManifest = {
  schemaVersion: "1.0",
  id: "sovereign-eu-gpu",
  name: "Sovereign EU GPU Cloud",
  endpoint: "https://api.sovereign-eu-gpu.example",
  authHeader: "Authorization",
  authScheme: "Bearer",
  authEnvVar: "SOVEREIGN_EU_GPU_KEY",
  jurisdictions: ["EU", "DE"],
  catalogPath: "/v1/gpus",
  provisionPath: "/v1/instances",
  statusPath: "/v1/instances/{id}",
  logsPath: "/v1/instances/{id}/logs",
  destroyPath: "/v1/instances/{id}",
  contactEmail: "ops@sovereign-eu-gpu.example",
  gdprCompliant: true,
};

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function recordingConnector(status: number, body: string, headers: Record<string, string> = {}) {
  const calls: ConnectorRequest[] = [];
  const connector: ConnectorFn = async (req) => {
    calls.push(req);
    return { status, headers, body: Buffer.from(body) };
  };
  return { connector, calls };
}

beforeEach(() => {
  process.env.SOVEREIGN_EU_GPU_KEY = "secret-key";
});
afterEach(() => {
  delete process.env.SOVEREIGN_EU_GPU_KEY;
});

describe("HttpGPUProvider - SSRF (T-75)", () => {
  it("refuses when the endpoint resolves public at validation but private at connect", async () => {
    const { connector, calls } = recordingConnector(200, "[]");
    const provider = new HttpGPUProvider(MANIFEST, {
      connector,
      lookupFn: async () => [{ address: "10.0.0.5", family: 4 }],
    });
    await expect(provider.listGPUTypes()).rejects.toThrow(/SSRF/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a redirect to a private host and does not forward the auth header", async () => {
    const { connector, calls } = recordingConnector(302, "", { location: "http://127.0.0.1/" });
    const provider = new HttpGPUProvider(MANIFEST, { connector, lookupFn: publicLookup });
    await expect(provider.listGPUTypes()).rejects.toThrow(/refused redirect/);
    // Exactly one dial, to the validated endpoint only.
    expect(calls).toHaveLength(1);
    expect(calls[0].address).toEqual({ address: "93.184.216.34", family: 4 });
    expect(calls[0].headers.Authorization).toBe("Bearer secret-key");
  });

  it("refuses a redirect on the logs path too", async () => {
    const { connector } = recordingConnector(302, "", { location: "http://169.254.169.254/" });
    const provider = new HttpGPUProvider(MANIFEST, { connector, lookupFn: publicLookup });
    await expect(provider.getLogs("i-1")).rejects.toThrow(/refused redirect/);
  });

  it("still works for a normal public endpoint", async () => {
    const { connector } = recordingConnector(
      200,
      JSON.stringify([{ id: "h100", name: "H100", vramGb: 80, costPerHr: 2.5 }]),
      { "content-type": "application/json" },
    );
    const provider = new HttpGPUProvider(MANIFEST, { connector, lookupFn: publicLookup });
    const gpus = await provider.listGPUTypes();
    expect(gpus).toHaveLength(1);
    expect(gpus[0].id).toBe("h100");
  });

  it("labels the offline skipDns check as a string check, not a runtime verdict", async () => {
    const report = await certifyProviderManifest(MANIFEST, { skipDns: true });
    const check = report.checks.find((c) => c.id === "endpoint_ssrf_guard");
    expect(check?.detail).toContain("string check only");
    expect(check?.detail).not.toMatch(/verified/i);
  });
});
