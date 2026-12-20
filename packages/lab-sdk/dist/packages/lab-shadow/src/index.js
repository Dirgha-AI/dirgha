/** Shadow workcell runner. This package never calls LabDriver.execute(). */
import { createHash } from "node:crypto";
import { CAMPAIGN_MANIFEST_SCHEMA, validateCompiledProtocol, validateProtocol, validateWorkcell, } from "../../lab-contracts/src/index.js";
import { compileProtocol } from "../../lab-compiler/src/index.js";
import { CampaignEvidence, verificationKeyForSeal, verifyCampaignBundle } from "../../lab-evidence/src/index.js";
import { simulateCompiledProtocol } from "../../lab-sim/src/index.js";
function canonicalJson(value) {
    if (value === null || typeof value !== "object")
        return JSON.stringify(value);
    if (Array.isArray(value))
        return `[${value.map(canonicalJson).join(",")}]`;
    const record = value;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}
function digest(value) {
    return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
export class ShadowWorkcell {
    registry;
    scheduler;
    now;
    constructor(registry, scheduler, now = () => new Date()) {
        this.registry = registry;
        this.scheduler = scheduler;
        this.now = now;
    }
    async run(input) {
        const errors = [];
        if (!isRecord(input) || typeof input.campaign_id !== "string" || !input.campaign_id.trim()) {
            return this.failure("", errors, "campaign_id must be a non-empty string");
        }
        const protocolErrors = validateProtocol(input.protocol);
        if (protocolErrors.length > 0)
            return this.failure(input.campaign_id, errors, ...protocolErrors.map((error) => `protocol: ${error}`));
        const workcellErrors = validateWorkcell(input.workcell);
        if (workcellErrors.length > 0)
            return this.failure(input.campaign_id, errors, ...workcellErrors.map((error) => `workcell: ${error}`));
        const compiled = compileProtocol(input.protocol, input.workcell);
        if (!compiled.ok || compiled.protocol === null) {
            return this.failure(input.campaign_id, errors, ...compiled.errors);
        }
        validateCompiledProtocol(compiled.protocol).forEach((error) => errors.push(`compiled: ${error}`));
        if (errors.length > 0)
            return this.failure(input.campaign_id, errors);
        const simulation = simulateCompiledProtocol(compiled.protocol, input.workcell, input.simulation_options ?? {});
        if (!simulation.ok)
            return this.failure(input.campaign_id, errors, ...simulation.errors.map((error) => `simulation: ${error}`));
        const started = this.now();
        const readiness = [];
        for (const instrumentId of compiled.protocol.required_instruments) {
            try {
                readiness.push(await this.registry.requireReady(instrumentId, started));
            }
            catch (error) {
                errors.push(`readiness: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (errors.length > 0)
            return this.failure(input.campaign_id, errors, undefined, compiled.protocol, simulation, readiness);
        const reservationIds = [];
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
        }
        catch (error) {
            reservationIds.forEach((id) => {
                try {
                    this.scheduler.release(id);
                }
                catch { /* preserve original failure */ }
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
            const seal = input.seal ?? { scheme: "ed25519-v1" };
            evidence.seal(seal);
            const bundle = evidence.toBundle();
            const verificationKey = verificationKeyForSeal(seal);
            const verification = verifyCampaignBundle(bundle, {
                allowUnsigned: seal.scheme === "unsigned-dev",
                ...(seal.scheme === "hmac-sha256-dev" ? { hmacKey: seal.key } : {}),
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
        }
        catch (error) {
            return this.failure(input.campaign_id, errors, `evidence: ${error instanceof Error ? error.message : String(error)}`, compiled.protocol, simulation, readiness, reservationIds);
        }
        finally {
            reservationIds.forEach((id) => {
                try {
                    this.scheduler.release(id);
                }
                catch { /* already released or expired */ }
            });
        }
    }
    failure(campaignId, errors, message, compiled = null, simulation = null, readiness = [], reservationIds = [], evidence = null, verification = null) {
        if (message !== undefined)
            errors.push(message);
        return { ok: false, campaign_id: campaignId, compiled, simulation, readiness, reservation_ids: reservationIds, evidence, verification, errors };
    }
}
