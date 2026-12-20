/** Valid, self-contained offline templates written by `initWorkcell`. */
export function workcellTemplate() {
    return {
        schema: "dirgha.lab.workcell/1",
        workcell_id: "offline-workcell",
        instruments: [
            {
                schema: "dirgha.lab-capability/1",
                instrument_id: "simulated-liquid-handler",
                kind: "simulated-liquid-handler",
                firmware: "simulated-1",
                actions: [
                    { name: "dispense", effect: "physical", risk: "moderate", reversible: false, parameters: { volume_ul: { min: 0.1, max: 1000 } } },
                    { name: "transfer", effect: "physical", risk: "moderate", reversible: false },
                    { name: "wash", effect: "physical", risk: "moderate", reversible: false },
                ],
                limits: { min_volume_ul: 0.1, max_volume_ul: 1000 },
                health: "healthy",
                provenance: "simulated",
            },
            {
                schema: "dirgha.lab-capability/1",
                instrument_id: "simulated-plate-reader",
                kind: "simulated-plate-reader",
                firmware: "simulated-1",
                actions: [{ name: "measure", effect: "read", risk: "low", reversible: true }],
                limits: { max_replicates: 1000 },
                health: "healthy",
                provenance: "simulated",
            },
        ],
        provenance: "simulated",
        metadata: { description: "Deterministic offline template; no hardware is connected." },
    };
}
export function protocolTemplate() {
    return {
        schema: "dirgha.lab.protocol/1",
        protocol_id: "thermostability-v1",
        version: "1.0.0",
        name: "Offline thermostability assay",
        steps: [
            {
                id: "dispense-1",
                action: "dispense",
                instrument: "simulated-liquid-handler",
                parameters: { sample_id: "sample-1", volume_ul: 20 },
                max_duration_s: 1,
                hazard: "moderate",
            },
            {
                id: "measure-1",
                action: "measure",
                instrument: "simulated-plate-reader",
                parameters: { sample_id: "sample-1", tm_c: 62.4, replicate: 3 },
                max_duration_s: 1,
                hazard: "low",
            },
        ],
        parameters: {},
        hazards: ["moderate"],
        stop_conditions: ["operator_stop", "instrument_fault"],
    };
}
export const supervisedSampleTemplate = {
    sample_id: "sample-1",
    kind: "protein",
    quantity: 1,
    unit: "vial",
};
export function shadowRequestTemplate() {
    return {
        campaign_id: "shadow-campaign-1",
        protocol: protocolTemplate(),
        workcell: workcellTemplate(),
        // Explicit development-only opt-in; replace with an Ed25519 signing key for signed evidence.
        seal: { scheme: "unsigned-dev" },
    };
}
export function supervisedRequestTemplate() {
    return {
        campaign_id: "supervised-campaign-1",
        approval_ref: "approval-example",
        protocol: protocolTemplate(),
        workcell: workcellTemplate(),
        samples: [supervisedSampleTemplate],
        controls: [
            { control_id: "control-1", expected: "pass", observed: "pass", passed: true },
        ],
        // Explicit development-only opt-in; replace with an Ed25519 signing key for signed evidence.
        seal: { scheme: "unsigned-dev" },
    };
}
