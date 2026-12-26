/**
 * Deterministic worker filters and GPU provider projection tests.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import {
  filterProviders,
  filterWorkers,
  projectGpuProviders,
  syntheticWorkers,
} from "../index.js";
import type { ProviderMetadata } from "../../gpu/provider-spec.js";

const NOW = new Date("2026-12-26T12:00:00Z");

describe("deterministic worker filters", () => {
  it("returns eligible workers first with no reasons", () => {
    const matches = filterWorkers(syntheticWorkers(), {
      party: "agent",
      capability: "compute.gpu.batch-inference",
      jurisdiction: "NL",
      now: NOW,
    });
    expect(matches[0]?.worker.worker_id).toBe("worker_agent_nl_01");
    expect(matches[0]?.eligible).toBe(true);
    expect(matches[0]?.reasons).toEqual([]);
    const expired = matches.find((match) => match.worker.worker_id === "worker_agent_expired_01");
    expect(expired?.eligible).toBe(false);
    expect(expired?.reasons).toContain("missing_capability:compute.gpu.batch-inference");
  });

  it("explains every hard-filter refusal", () => {
    const matches = filterWorkers(syntheticWorkers(), {
      party: "robot",
      jurisdiction: "NL",
      now: NOW,
    });
    const robot = matches.find((match) => match.worker.worker_id === "worker_robot_nl_01");
    expect(robot?.eligible).toBe(false);
    expect(robot?.reasons).toContain("unavailable:busy");
    const included = filterWorkers(syntheticWorkers(), {
      party: "robot",
      jurisdiction: "NL",
      includeUnavailable: true,
      now: NOW,
    });
    expect(
      included.find((match) => match.worker.worker_id === "worker_robot_nl_01")?.eligible,
    ).toBe(true);

    const wrongParty = filterWorkers(syntheticWorkers(), { party: "factory", now: NOW });
    expect(
      wrongParty.find((match) => match.worker.worker_id === "worker_agent_nl_01")?.reasons,
    ).toContain("party_type_mismatch:agent");

    const wrongJurisdiction = filterWorkers(syntheticWorkers(), {
      jurisdiction: "US",
      now: NOW,
    });
    expect(wrongJurisdiction.every((match) => !match.eligible)).toBe(true);
    expect(wrongJurisdiction[0]?.reasons.some((reason) => reason.startsWith("jurisdiction_mismatch"))).toBe(true);

    const price = filterWorkers(syntheticWorkers(), {
      capability: "compute.gpu.batch-inference",
      maxPriceMinor: "20000",
      currency: "usd_cents",
      now: NOW,
    });
    expect(
      price.find((match) => match.worker.worker_id === "worker_agent_nl_01")?.reasons,
    ).toContain("price_above_max:25000>20000");

    const currency = filterWorkers(syntheticWorkers(), {
      capability: "compute.gpu.batch-inference",
      maxPriceMinor: "20000",
      currency: "eur_cents",
      now: NOW,
    });
    expect(
      currency.find((match) => match.worker.worker_id === "worker_agent_nl_01")?.reasons,
    ).toContain("price_currency_mismatch:usd_cents");
  });

  it("flags expired credentials as stale", () => {
    const matches = filterWorkers(syntheticWorkers(), {
      capability: "digital.code-review",
      now: NOW,
    });
    const expired = matches.find((match) => match.worker.worker_id === "worker_agent_expired_01");
    expect(expired?.eligible).toBe(false);
    expect(expired?.reasons).toContain("credential_expired:digital.code-review");
    const fresh = matches.find((match) => match.worker.worker_id === "worker_agent_nl_01");
    expect(fresh?.eligible).toBe(true);
  });
});

describe("GPU provider compatibility projection", () => {
  const metadata: ProviderMetadata[] = [
    {
      id: "runpod",
      name: "RunPod",
      builtin: true,
      jurisdictions: ["US", "EU", "CA"],
      authEnvVar: "RUNPOD_API_KEY",
      configured: false,
    },
    {
      id: "custom-eu",
      name: "Custom EU Cloud",
      builtin: false,
      jurisdictions: ["EU"],
      endpoint: "https://example.invalid/api",
      authEnvVar: "CUSTOM_EU_KEY",
      configured: true,
    },
  ];

  it("projects providers without erasing certification differences", () => {
    const providers = projectGpuProviders(metadata);
    expect(providers.map((provider) => provider.provider_id)).toEqual([
      "provider_custom-eu",
      "provider_runpod",
    ]);
    expect(providers[0]).toMatchObject({
      kind: "compute",
      builtin: false,
      certification: {
        status: "custom_registered",
        configured: true,
        auth_env_var: "CUSTOM_EU_KEY",
      },
      endpoint_ref: "https://example.invalid/api",
      source: "gpu-provider-registry",
    });
    expect(providers[1]).toMatchObject({
      builtin: true,
      certification: { status: "builtin_catalog", configured: false },
      endpoint_ref: null,
    });
    expect(providers.every((provider) => provider.capabilities.includes("compute.gpu"))).toBe(true);
  });

  it("filters providers by kind and jurisdiction", () => {
    const providers = projectGpuProviders(metadata);
    expect(filterProviders(providers, { kind: "compute", jurisdiction: "EU" })).toHaveLength(2);
    expect(filterProviders(providers, { kind: "compute", jurisdiction: "CA" })).toHaveLength(1);
    expect(filterProviders(providers, { kind: "digital" })).toHaveLength(0);
  });
});
