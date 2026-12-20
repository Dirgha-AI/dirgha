/** Approval-gated supervised assay execution. Hardware is never contacted directly. */
import { createHash } from "node:crypto";
import { CAMPAIGN_MANIFEST_SCHEMA, validateAssayResult, validateProtocol, validateWorkcell, } from "../../lab-contracts/src/index.js";
import { runThermostabilityAssay } from "../../lab-assay/src/index.js";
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
export class SupervisedWorkcell {
    registry;
    scheduler;
    inventory;
    now;
    constructor(registry, scheduler, inventory, now = () => new Date()) {
        this.registry = registry;
        this.scheduler = scheduler;
        this.inventory = inventory;
        this.now = now;
    }
    async run(input) {
        const errors = [];
        if (!isRecord(input) || typeof input.campaign_id !== "string" || !input.campaign_id.trim()) {
            return this.failure("", errors, "campaign_id must be a non-empty string");
        }
        if (typeof input.approval_ref !== "string" || !input.approval_ref.trim()) {
            return this.failure(input.campaign_id, errors, "approval_ref is required for supervised execution");
        }
        const protocolErrors = validateProtocol(input.protocol);
        if (protocolErrors.length > 0)
            return this.failure(input.campaign_id, errors, ...protocolErrors.map((error) => `protocol: ${error}`));
        const workcellErrors = validateWorkcell(input.workcell);
        if (workcellErrors.length > 0)
            return this.failure(input.campaign_id, errors, ...workcellErrors.map((error) => `workcell: ${error}`));
        const compiled = compileProtocol(input.protocol, input.workcell);
        if (!compiled.ok || compiled.protocol === null)
            return this.failure(input.campaign_id, errors, ...compiled.errors);
        const simulation = simulateCompiledProtocol(compiled.protocol, input.workcell);
        if (!simulation.ok)
            return this.failure(input.campaign_id, errors, ...simulation.errors.map((error) => `simulation: ${error}`));
        const started = this.now();
        for (const instrumentId of compiled.protocol.required_instruments) {
            try {
                await this.registry.requireReady(instrumentId, started);
            }
            catch (error) {
                errors.push(`readiness: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (errors.length > 0)
            return this.failure(input.campaign_id, errors, undefined, compiled.protocol, simulation);
        const sampleIds = [...new Set(compiled.protocol.actions.flatMap((action) => typeof action.parameters.sample_id === "string" ? [action.parameters.sample_id] : []))].sort();
        if (sampleIds.length === 0)
            return this.failure(input.campaign_id, errors, "protocol actions must identify at least one sample", compiled.protocol, simulation);
        const inventoryReservations = [];
        const resourceReservations = [];
        const observations = [];
        let evidence = null;
        try {
            for (const sampleId of sampleIds) {
                const sample = this.inventory.get(sampleId);
                if (sample === undefined || sample.kind !== "sample") {
                    return this.failure(input.campaign_id, errors, `unknown sample: ${sampleId}`, compiled.protocol, simulation);
                }
                inventoryReservations.push(this.inventory.reserve(sampleId, 1, input.campaign_id).reservation_id);
            }
            const ends = new Date(started.getTime() + Math.max(1, compiled.protocol.estimated_duration_s) * 1000);
            for (const instrumentId of compiled.protocol.required_instruments) {
                resourceReservations.push(this.scheduler.reserve({
                    campaign_id: input.campaign_id,
                    instrument_id: instrumentId,
                    starts_at: started.toISOString(),
                    ends_at: ends.toISOString(),
                }).reservation_id);
            }
            evidence = new CampaignEvidence({
                schema: CAMPAIGN_MANIFEST_SCHEMA,
                campaign_id: input.campaign_id,
                protocol: compiled.protocol.source,
                workcell_id: input.workcell.workcell_id,
                created_at: started.toISOString(),
                agent: input.agent ?? "dirgha-lab-supervised",
                provenance: input.workcell.provenance,
                metadata: { mode: "supervised", approval_ref: input.approval_ref },
            });
            evidence.append("campaign_started", { campaign_id: input.campaign_id, approval_ref: input.approval_ref });
            evidence.append("protocol_compiled", { protocol_sha256: compiled.protocol.source.sha256, actions: compiled.protocol.actions.length });
            evidence.append("simulation_completed", { observed_duration_s: simulation.observed_duration_s });
            for (const action of compiled.protocol.actions) {
                const driver = this.registry.getDriver(action.instrument_id);
                if (action.effect === "physical") {
                    if (driver.mode !== "supervised") {
                        return this.failure(input.campaign_id, errors, `driver ${action.instrument_id} is not in supervised mode`, compiled.protocol, simulation);
                    }
                    const driverProvenance = driver.capabilities().provenance;
                    if ((driverProvenance === "real" || input.workcell.provenance === "real") && input.allow_physical_execution !== true) {
                        return this.failure(input.campaign_id, errors, `physical execution on real hardware requires allow_physical_execution opt-in (action ${action.id})`, compiled.protocol, simulation);
                    }
                }
                evidence.append("action_started", { action_id: action.id, instrument_id: action.instrument_id, capability: action.capability });
                const result = await driver.execute(action, { approval_ref: input.approval_ref });
                if (result.status !== "succeeded") {
                    evidence.append("action_failed", { action_id: action.id, error: result.error ?? { code: "UNKNOWN", message: "driver failed" } });
                    return this.failure(input.campaign_id, errors, `action ${action.id} failed: ${result.error?.code ?? "UNKNOWN"}`, compiled.protocol, simulation);
                }
                observations.push(...result.observations);
                evidence.append("action_succeeded", { action_id: action.id, observations: result.observations.length, artifacts: result.artifacts.length });
            }
            const bySample = new Map();
            for (const observation of observations) {
                const values = bySample.get(observation.sample_id) ?? [];
                values.push(observation.value);
                bySample.set(observation.sample_id, values);
            }
            const missing = sampleIds.filter((sampleId) => !bySample.has(sampleId));
            if (missing.length > 0)
                return this.failure(input.campaign_id, errors, `no observations for samples: ${missing.join(", ")}`, compiled.protocol, simulation);
            const assay = runThermostabilityAssay({
                campaign_id: input.campaign_id,
                protocol_sha256: compiled.protocol.source.sha256,
                samples: sampleIds.map((sampleId) => ({ sample_id: sampleId, tm_c: bySample.get(sampleId)[0], replicates: bySample.get(sampleId) })),
                controls: input.controls ?? [],
                provenance: input.workcell.provenance,
                metadata: { approval_ref: input.approval_ref, workcell_id: input.workcell.workcell_id },
            });
            validateAssayResult(assay).forEach((error) => errors.push(`assay: ${error}`));
            evidence.append("assay_completed", { assay_id: assay.assay_id, qc_passed: assay.qc.passed });
            evidence.attachArtifact({ sha256: digest(assay), media_type: "application/json" });
            const seal = input.seal ?? { scheme: "ed25519-v1" };
            evidence.seal(seal);
            const bundle = evidence.toBundle();
            const verificationKey = verificationKeyForSeal(seal);
            const verification = verifyCampaignBundle(bundle, {
                allowUnsigned: seal.scheme === "unsigned-dev",
                ...(seal.scheme === "hmac-sha256-dev" ? { hmacKey: seal.key } : {}),
                ...(seal.scheme === "ed25519-v1" && verificationKey !== undefined ? { publicKey: verificationKey } : {}),
            });
            if (!verification.ok)
                errors.push(...verification.errors.map((error) => `evidence: ${error}`));
            return {
                ok: errors.length === 0 && assay.qc.passed,
                campaign_id: input.campaign_id,
                compiled: compiled.protocol,
                simulation,
                assay,
                observations,
                evidence: bundle,
                verification,
                errors,
            };
        }
        catch (error) {
            return this.failure(input.campaign_id, errors, `execution: ${error instanceof Error ? error.message : String(error)}`, compiled.protocol, simulation);
        }
        finally {
            inventoryReservations.forEach((id) => { try {
                this.inventory.release(id);
            }
            catch { /* already released */ } });
            resourceReservations.forEach((id) => { try {
                this.scheduler.release(id);
            }
            catch { /* already released */ } });
        }
    }
    failure(campaignId, errors, message, compiled = null, simulation = null) {
        if (message !== undefined)
            errors.push(message);
        return { ok: false, campaign_id: campaignId, compiled, simulation, assay: null, observations: [], evidence: null, verification: null, errors };
    }
}
