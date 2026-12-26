/**
 * jobs/matching.ts — deterministic hard filters for workers and the GPU
 * provider compatibility projection.
 *
 * Matching is a pure function: party type, capability, jurisdiction, price
 * ceiling, availability and credential freshness are hard filters, and every
 * refusal carries a named reason. No model score, no universal trust score.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { ProviderMetadata } from "../gpu/provider-spec.js";
import type { Currency, PartyType } from "./schema.js";

export interface WorkerCredential {
  credential_id: string;
  issuer: string;
  capability: string;
  issued_at: string;
  expires_at: string;
  status: "active" | "revoked";
}

export interface WorkerPrice {
  amount_minor: string;
  currency: Currency;
  unit_basis: string;
  basis: "fixed" | "quoted";
}

export interface WorkerCandidate {
  worker_id: string;
  display_name: string;
  party_type: PartyType;
  responsible_principal_id: string;
  capabilities: string[];
  jurisdictions: string[];
  price: WorkerPrice;
  availability: "available" | "busy" | "offline";
  credentials: WorkerCredential[];
  endpoint_ref: string | null;
  publication_scope: "public" | "private";
}

export interface WorkerFilter {
  party?: PartyType;
  capability?: string;
  jurisdiction?: string;
  maxPriceMinor?: string;
  currency?: Currency;
  now?: Date;
  includeUnavailable?: boolean;
}

export interface WorkerMatch {
  worker: WorkerCandidate;
  eligible: boolean;
  reasons: string[];
}

function credentialFresh(
  credential: WorkerCredential,
  capability: string,
  nowMs: number,
): "ok" | "revoked" | "expired" | "not_yet_valid" {
  if (credential.capability !== capability && credential.capability !== "*") {
    return "not_yet_valid";
  }
  if (credential.status === "revoked") return "revoked";
  const issued = Date.parse(credential.issued_at);
  const expires = Date.parse(credential.expires_at);
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) return "expired";
  if (issued > nowMs) return "not_yet_valid";
  if (expires <= nowMs) return "expired";
  return "ok";
}

function credentialReason(
  worker: WorkerCandidate,
  capability: string,
  nowMs: number,
): string | null {
  const relevant = worker.credentials.filter(
    (credential) =>
      credential.capability === capability || credential.capability === "*",
  );
  if (relevant.length === 0) return `credential_missing:${capability}`;
  const states = relevant.map((credential) => credentialFresh(credential, capability, nowMs));
  if (states.includes("ok")) return null;
  if (states.includes("revoked")) return `credential_revoked:${capability}`;
  if (states.includes("expired")) return `credential_expired:${capability}`;
  return `credential_not_yet_valid:${capability}`;
}

export function filterWorkers(
  workers: readonly WorkerCandidate[],
  filter: WorkerFilter = {},
): WorkerMatch[] {
  const nowMs = (filter.now ?? new Date()).getTime();
  const matches: WorkerMatch[] = workers.map((worker) => {
    const reasons: string[] = [];
    if (filter.party && worker.party_type !== filter.party) {
      reasons.push(`party_type_mismatch:${worker.party_type}`);
    }
    if (filter.capability && !worker.capabilities.includes(filter.capability)) {
      reasons.push(`missing_capability:${filter.capability}`);
    }
    if (
      filter.jurisdiction &&
      !worker.jurisdictions.includes(filter.jurisdiction.toUpperCase())
    ) {
      reasons.push(`jurisdiction_mismatch:${worker.jurisdictions.join(",") || "none"}`);
    }
    if (!filter.includeUnavailable && worker.availability !== "available") {
      reasons.push(`unavailable:${worker.availability}`);
    }
    if (filter.maxPriceMinor !== undefined) {
      if (filter.currency && worker.price.currency !== filter.currency) {
        reasons.push(`price_currency_mismatch:${worker.price.currency}`);
      } else if (
        /^(?:0|[1-9][0-9]{0,17})$/.test(filter.maxPriceMinor) &&
        BigInt(worker.price.amount_minor) > BigInt(filter.maxPriceMinor)
      ) {
        reasons.push(
          `price_above_max:${worker.price.amount_minor}>${filter.maxPriceMinor}`,
        );
      }
    }
    const requiredCapabilities = filter.capability
      ? [filter.capability]
      : worker.capabilities;
    if (requiredCapabilities.length === 0) {
      if (worker.credentials.length === 0) reasons.push("credential_missing:none");
    } else {
      for (const capability of requiredCapabilities) {
        const reason = credentialReason(worker, capability, nowMs);
        if (reason) reasons.push(reason);
      }
    }
    return { worker, eligible: reasons.length === 0, reasons };
  });
  return matches.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    return a.worker.worker_id.localeCompare(b.worker.worker_id);
  });
}

export interface ProviderProjection {
  provider_id: string;
  display_name: string;
  kind: "compute";
  builtin: boolean;
  jurisdictions: string[];
  capabilities: string[];
  certification: {
    status: "builtin_catalog" | "custom_registered";
    configured: boolean;
    auth_env_var: string;
  };
  endpoint_ref: string | null;
  source: "gpu-provider-registry";
}

/**
 * Compatibility projection of the existing GPU provider registry into the
 * shared discovery shape. It is a view over `listProviderMetadata()`, not a
 * second registry, and keeps the certification difference visible.
 */
export function projectGpuProviders(
  metadata: readonly ProviderMetadata[],
): ProviderProjection[] {
  return metadata
    .map((meta) => ({
      provider_id: `provider_${meta.id}`,
      display_name: meta.name,
      kind: "compute" as const,
      builtin: meta.builtin,
      jurisdictions: [...meta.jurisdictions],
      capabilities: ["compute.gpu"],
      certification: {
        status: meta.builtin ? ("builtin_catalog" as const) : ("custom_registered" as const),
        configured: meta.configured,
        auth_env_var: meta.authEnvVar,
      },
      endpoint_ref: meta.endpoint ?? null,
      source: "gpu-provider-registry" as const,
    }))
    .sort((a, b) => a.provider_id.localeCompare(b.provider_id));
}

export function filterProviders(
  providers: readonly ProviderProjection[],
  filter: { kind?: string; jurisdiction?: string } = {},
): ProviderProjection[] {
  return providers.filter((provider) => {
    if (filter.kind && provider.kind !== filter.kind) return false;
    if (
      filter.jurisdiction &&
      !provider.jurisdictions.includes(filter.jurisdiction.toUpperCase())
    ) {
      return false;
    }
    return true;
  });
}
