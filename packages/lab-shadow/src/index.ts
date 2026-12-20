/** Shadow workcell runner. This package never calls LabDriver.execute(). */

import { createHash } from "node:crypto";
import {
  CAMPAIGN_MANIFEST_SCHEMA,
  validateCompiledProtocol,
  validateProtocol,
  validateWorkcell,
  type CampaignEvidenceBundle,
  type CampaignSignatureScheme,
  type CompiledProtocol,
  type LabCapability,
  type LabProtocol,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import { compileProtocol } from "../../lab-compiler/src/index.js";
import { CampaignEvidence, verificationKeyForSeal, verifyCampaignBundle, type CampaignSealOptions } from "../../lab-evidence/src/index.js";
import { ResourceScheduler, WorkcellRegistry, type WorkcellReady } from "../../lab-ops/src/index.js";
import { simulateCompiledProtocol, type SimulationOptions, type SimulationReport } from "../../lab-sim/src/index.js";

export interface ShadowCampaignInput {
  readonly campaign_id: string;
  readonly protocol: LabProtocol;
  readonly workcell: LabWorkcell;
  readonly agent?: string;
  readonly simulation_options?: SimulationOptions;
  readonly seal?: CampaignSealOptions;
}

export interface ShadowCampaignReport {
  readonly ok: boolean;
  readonly campaign_id: string;
  readonly compiled: CompiledProtocol | null;
  readonly simulation: SimulationReport | null;
  readonly readiness: readonly WorkcellReady[];
  readonly reservation_ids: readonly string[];
  readonly evidence: CampaignEvidenceBundle | null;
  readonly verification: ReturnType<typeof verifyCampaignBundle> | null;
  readonly errors: readonly string[];
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class ShadowWorkcell {
  private readonly registry: WorkcellRegistry;
  private readonly scheduler: ResourceScheduler;
  private readonly now: () => Date;

  constructor(registry: WorkcellRegistry, scheduler: ResourceScheduler, now: () => Date = () => new Date()) {
    this.registry = registry;
    this.scheduler = scheduler;
    this.now = now;
  }

  async run(input: ShadowCampaignInput): Promise<ShadowCampaignReport> {
    const errors: string[] = [];
    if (!isRecord(input) || typeof input.campaign_id !== "string" || !input.campaign_id.trim()) {
      return this.failure("", errors, "campaign_id must be a non-empty string");
    }
    const protocolErrors = validateProtocol(input.protocol);
    if (protocolErrors.length > 0) return this.failure(input.campaign_id, errors, ...protocolErrors.map((error) => `protocol: ${error}`));
    const workcellErrors = validateWorkcell(input.workcell);
    if (workcellErrors.length > 0) return this.failure(input.campaign_id, errors, ...workcellErrors.map((error) => `workcell: ${error}`));

    const compiled = compileProtocol(input.protocol, input.workcell);
    if (!compiled.ok || compiled.protocol === null) {
      return this.failure(input.campaign_id, errors, ...compiled.errors);
    }
    validateCompiledProtocol(compiled.protocol).forEach((error) => errors.push(`compiled: ${error}`));
    if (errors.length > 0) return this.failure(input.campaign_id, errors);

    const simulation = simulateCompiledProtocol(compiled.protocol, input.workcell, input.simulation_options ?? {});
    if (!simulation.ok) return this.failure(input.campaign_id, errors, ...simulation.errors.map((error) => `simulation: ${error}`));

    const started = this.now();
    const readiness: WorkcellReady[] = [];
    for (const instrumentId of compiled.protocol.required_instruments) {
      try {
        readiness.push(await this.registry.requireReady(instrumentId, started));
      } catch (error) {
        errors.push(`readiness: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (errors.length > 0) return this.failure(input.campaign_id, errors, undefined, compiled.protocol, simulation, readiness);

    const reservationIds: string[] = [];
    const ends = new Date(started.getTime() + Math.max(1, compiled.protocol.estimated_duration_s) * 1000);
    try {
      for (const instrumentId of compiled.protocol.required_instruments) {
        const reservation = this.scheduler.reserve({
          campaign_id: input.campaign_id,
          instrument_id: instrumentId,
          starts_at: started.toISOString(),
          ends_at: ends.toISOString(),
        });
        reservationIds.push(reservation.reservation_id);
      }
    } catch (error) {
      reservationIds.forEach((id) => {
        try { this.scheduler.release(id); } catch { /* preserve original failure */ }
      });
      return this.failure(input.campaign_id, errors, `scheduler: ${error instanceof Error ? error.message : String(error)}`, compiled.protocol, simulation, readiness);
    }

    try {
      const evidence = new CampaignEvidence({
        schema: CAMPAIGN_MANIFEST_SCHEMA,
        campaign_id: input.campaign_id,
        protocol: compiled.protocol.source,
        workcell_id: input.workcell.workcell_id,
        created_at: started.toISOString(),
        agent: input.agent ?? "dirgha-lab-shadow",
        provenance: "simulated",
        metadata: { mode: "shadow", actuation: false },
      });
      evidence.append("campaign_started", { campaign_id: input.campaign_id, mode: "shadow" });
      evidence.append("protocol_compiled", { protocol_sha256: compiled.protocol.source.sha256, actions: compiled.protocol.actions.length });
      evidence.append("simulation_completed", { observed_duration_s: simulation.observed_duration_s });
      for (const ready of readiness) {
        evidence.append("instrument_ready", { instrument_id: ready.identity.instrument_id, health: ready.health.state, calibration: ready.calibration.status });
      }
      for (const reservationId of reservationIds) {
        evidence.append("resource_reserved", { reservation_id: reservationId });
      }
      evidence.attachArtifact({ sha256: digest(simulation), media_type: "application/json" });
      const seal = input.seal ?? { scheme: "ed25519-v1" as CampaignSignatureScheme };
      evidence.seal(seal);
      const bundle = evidence.toBundle();
      const verificationKey = verificationKeyForSeal(seal);
      const verification = verifyCampaignBundle(bundle, {
        allowUnsigned: seal.scheme === "unsigned-dev",
        ...(seal.scheme === "hmac-sha256-dev" ? { hmacKey: seal.key as string | Uint8Array } : {}),
        ...(seal.scheme === "ed25519-v1" && verificationKey !== undefined ? { publicKey: verificationKey } : {}),
      });
      if (!verification.ok) {
        errors.push(...verification.errors.map((error) => `evidence: ${error}`));
        return this.failure(input.campaign_id, errors, undefined, compiled.protocol, simulation, readiness, reservationIds, bundle, verification);
      }
      return {
        ok: true,
        campaign_id: input.campaign_id,
        compiled: compiled.protocol,
        simulation,
        readiness,
        reservation_ids: reservationIds,
        evidence: bundle,
        verification,
        errors: [],
      };
    } catch (error) {
      return this.failure(input.campaign_id, errors, `evidence: ${error instanceof Error ? error.message : String(error)}`, compiled.protocol, simulation, readiness, reservationIds);
    } finally {
      reservationIds.forEach((id) => {
        try { this.scheduler.release(id); } catch { /* already released or expired */ }
      });
    }
  }

  private failure(
    campaignId: string,
    errors: string[],
    message?: string,
    compiled: CompiledProtocol | null = null,
    simulation: SimulationReport | null = null,
    readiness: readonly WorkcellReady[] = [],
    reservationIds: readonly string[] = [],
    evidence: CampaignEvidenceBundle | null = null,
    verification: ReturnType<typeof verifyCampaignBundle> | null = null,
  ): ShadowCampaignReport {
    if (message !== undefined) errors.push(message);
    return { ok: false, campaign_id: campaignId, compiled, simulation, readiness, reservation_ids: reservationIds, evidence, verification, errors };
  }
}
