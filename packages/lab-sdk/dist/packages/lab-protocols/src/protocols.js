/**
 * Reference protocol entries for the Dirgha Lab protocol library.
 *
 * Every protocol is a frozen `dirgha.lab.protocol/1` contract with simulated,
 * offline instrument actions. Capability requirements are derived from the
 * steps so an entry cannot drift from the protocol it describes.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { LAB_PROTOCOL_SCHEMA, } from "../../lab-contracts/src/index.js";
import { formatCapabilityRef } from "./capability.js";
/** Build a step; every reference step carries the same synthetic sample. */
function step(input) {
    return {
        id: input.id,
        action: input.action,
        instrument: input.instrument,
        parameters: { sample_id: "sample-a", ...input.parameters },
        max_duration_s: input.max_duration_s,
        hazard: input.hazard ?? "low",
    };
}
function protocol(input) {
    return {
        schema: LAB_PROTOCOL_SCHEMA,
        ...input,
        metadata: {
            source: "dirgha-reference-protocol-library",
            safety_boundary: "simulation-only",
        },
    };
}
/** Build an entry whose `required_capabilities` are exactly the step refs. */
function entry(input) {
    const required = new Set();
    for (const protocolStep of input.protocol.steps) {
        if (protocolStep.instrument === undefined) {
            throw new Error(`protocol "${input.protocol.protocol_id}" step "${protocolStep.id}" must name an instrument`);
        }
        required.add(formatCapabilityRef(protocolStep.instrument, protocolStep.action));
    }
    return {
        catalog_id: input.catalog_id,
        family: input.family,
        protocol: input.protocol,
        required_capabilities: [...required].sort(),
        summary: input.summary,
    };
}
export const REFERENCE_PROTOCOL_ENTRIES = [
    // Thermostability -----------------------------------------------------
    entry({
        catalog_id: "thermo-dsf-reference-v1",
        family: "thermostability",
        summary: "Differential scanning fluorimetry melt of a purified protein with a plate-reader Tm readout.",
        protocol: protocol({
            protocol_id: "thermo-dsf-reference",
            version: "1.0.0",
            name: "Reference differential scanning fluorimetry",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, dye: "sypro-orange" }, max_duration_s: 60 }),
                step({ id: "heat", action: "heat", instrument: "simulated-thermocycler", parameters: { ramp_c_per_min: 1, target_c: 95 }, max_duration_s: 900, hazard: "moderate" }),
                step({ id: "measure-tm", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 3, excitation_nm: 470, emission_nm: 570 }, max_duration_s: 30 }),
            ],
            parameters: { ramp_c_per_min: 1, replicates: 3, dye: "sypro-orange" },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
        }),
    }),
    entry({
        catalog_id: "thermo-dsf-reference-v1-1",
        family: "thermostability",
        summary: "DSF reference revision with a faster ramp, a controlled cool-down, and five replicates.",
        protocol: protocol({
            protocol_id: "thermo-dsf-reference",
            version: "1.1.0",
            name: "Reference differential scanning fluorimetry (fast ramp)",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, dye: "sypro-orange" }, max_duration_s: 60 }),
                step({ id: "heat", action: "heat", instrument: "simulated-thermocycler", parameters: { ramp_c_per_min: 2, target_c: 95 }, max_duration_s: 600, hazard: "moderate" }),
                step({ id: "cool", action: "cool", instrument: "simulated-thermocycler", parameters: { target_c: 25 }, max_duration_s: 300, hazard: "moderate" }),
                step({ id: "measure-tm", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 5 }, max_duration_s: 30 }),
            ],
            parameters: { ramp_c_per_min: 2, replicates: 5, dye: "sypro-orange", return_c: 25 },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
        }),
    }),
    entry({
        catalog_id: "thermo-cd-melt-v1",
        family: "thermostability",
        summary: "Circular dichroism thermal melt followed at 222 nm with a spectropolarimeter readout.",
        protocol: protocol({
            protocol_id: "thermo-cd-melt",
            version: "1.0.0",
            name: "Circular dichroism thermal melt",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 200, buffer: "phosphate" }, max_duration_s: 90 }),
                step({ id: "heat", action: "heat", instrument: "simulated-thermocycler", parameters: { ramp_c_per_min: 0.5, target_c: 90 }, max_duration_s: 1800, hazard: "moderate" }),
                step({ id: "measure-ellipticity", action: "measure_ellipticity", instrument: "simulated-spectropolarimeter", parameters: { wavelength_nm: 222, replicate: 3 }, max_duration_s: 60 }),
            ],
            parameters: { ramp_c_per_min: 0.5, wavelength_nm: 222 },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
        }),
    }),
    entry({
        catalog_id: "thermo-thermal-shift-v1-1",
        family: "thermostability",
        summary: "Isothermal hold and cool-down thermal shift assay with a two-replicate Tm read.",
        protocol: protocol({
            protocol_id: "thermo-thermal-shift",
            version: "1.1.0",
            name: "Thermal shift assay with controlled hold",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 15, dye: "sypro-orange" }, max_duration_s: 60 }),
                step({ id: "hold", action: "hold", instrument: "simulated-thermocycler", parameters: { temperature_c: 25, duration_s: 60 }, max_duration_s: 120, hazard: "moderate" }),
                step({ id: "cool", action: "cool", instrument: "simulated-thermocycler", parameters: { target_c: 4 }, max_duration_s: 300, hazard: "moderate" }),
                step({ id: "measure-tm", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 2 }, max_duration_s: 30 }),
            ],
            parameters: { hold_c: 25, return_c: 4 },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
        }),
    }),
    // Fluorescence --------------------------------------------------------
    entry({
        catalog_id: "fluor-intensity-reference-v1",
        family: "fluorescence",
        summary: "Single-wavelength FITC fluorescence intensity with three replicates.",
        protocol: protocol({
            protocol_id: "fluor-intensity-reference",
            version: "1.0.0",
            name: "Reference fluorescence intensity",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, fluorophore: "fitc" }, max_duration_s: 60 }),
                step({ id: "measure", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 485, emission_nm: 535, replicate: 3 }, max_duration_s: 30 }),
            ],
            parameters: { fluorophore: "fitc", excitation_nm: 485, emission_nm: 535 },
            hazards: ["low"],
            stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
        }),
    }),
    entry({
        catalog_id: "fluor-spectrum-scan-v1",
        family: "fluorescence",
        summary: "Cuvette transfer followed by a 41-point excitation-emission spectrum scan.",
        protocol: protocol({
            protocol_id: "fluor-spectrum-scan",
            version: "1.0.0",
            name: "Fluorescence spectrum scan",
            steps: [
                step({ id: "transfer", action: "transfer", instrument: "simulated-liquid-handler", parameters: { volume_ul: 50, destination: "cuvette" }, max_duration_s: 60 }),
                step({ id: "scan", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 400, emission_nm: 600, scan_points: 41 }, max_duration_s: 120 }),
            ],
            parameters: { scan_points: 41 },
            hazards: ["low"],
            stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
        }),
    }),
    entry({
        catalog_id: "fluor-quench-kinetics-v0-2",
        family: "fluorescence",
        summary: "Iodide quenching kinetics with a 37 C incubation and five replicate reads.",
        protocol: protocol({
            protocol_id: "fluor-quench-kinetics",
            version: "0.2.0",
            name: "Fluorescence quenching kinetics",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 80, quencher: "iodide" }, max_duration_s: 60 }),
                step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 37, duration_s: 300 }, max_duration_s: 360, hazard: "moderate" }),
                step({ id: "measure", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 490, emission_nm: 520, replicate: 5 }, max_duration_s: 30 }),
            ],
            parameters: { quencher: "iodide", temperature_c: 37 },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
        }),
    }),
    // Absorbance ----------------------------------------------------------
    entry({
        catalog_id: "abs-bradford-reference-v1",
        family: "absorbance",
        summary: "Bradford protein assay read at 595 nm against a BSA standard curve.",
        protocol: protocol({
            protocol_id: "abs-bradford-reference",
            version: "1.0.0",
            name: "Reference Bradford absorbance assay",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 150, reagent: "bradford" }, max_duration_s: 60 }),
                step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 595, replicate: 3 }, max_duration_s: 30 }),
            ],
            parameters: { wavelength_nm: 595, standard_curve: "bsa" },
            hazards: ["low"],
            stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
        }),
    }),
    entry({
        catalog_id: "abs-elisa-reference-v1",
        family: "absorbance",
        summary: "Sandwich ELISA with capture-antibody coating, plate transfer, incubation, and a 450 nm read.",
        protocol: protocol({
            protocol_id: "abs-elisa-reference",
            version: "1.0.0",
            name: "Reference sandwich ELISA",
            steps: [
                step({ id: "coat", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, reagent: "capture-antibody" }, max_duration_s: 60 }),
                step({ id: "transfer", action: "transfer", instrument: "simulated-liquid-handler", parameters: { volume_ul: 50, destination: "well-b" }, max_duration_s: 60 }),
                step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 25, duration_s: 600 }, max_duration_s: 660, hazard: "moderate" }),
                step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 450, replicate: 2 }, max_duration_s: 30 }),
            ],
            parameters: { wavelength_nm: 450, incubation_s: 600 },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
        }),
    }),
    entry({
        catalog_id: "abs-kinetic-growth-v1",
        family: "absorbance",
        summary: "Kinetic microbial growth with a 30-minute 37 C incubation and a 600 nm endpoint read.",
        protocol: protocol({
            protocol_id: "abs-kinetic-growth",
            version: "1.0.0",
            name: "Kinetic growth absorbance",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 200, inoculum_od: 0.05 }, max_duration_s: 60 }),
                step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 37, duration_s: 1800 }, max_duration_s: 1860, hazard: "moderate" }),
                step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 600, replicate: 1 }, max_duration_s: 30 }),
            ],
            parameters: { wavelength_nm: 600, temperature_c: 37 },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
        }),
    }),
    // qPCR-style amplification -------------------------------------------
    entry({
        catalog_id: "qpcr-sybr-reference-v1",
        family: "amplification",
        summary: "SYBR Green qPCR with 40 cycles and a three-replicate amplification read.",
        protocol: protocol({
            protocol_id: "qpcr-sybr-reference",
            version: "1.0.0",
            name: "Reference SYBR Green qPCR",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, master_mix: "sybr" }, max_duration_s: 60 }),
                step({ id: "amplify", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 40, anneal_c: 60, denature_c: 95 }, max_duration_s: 2400, hazard: "moderate" }),
                step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "sybr", replicate: 3 }, max_duration_s: 60 }),
            ],
            parameters: { cycles: 40, anneal_c: 60 },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
        }),
    }),
    entry({
        catalog_id: "qpcr-probe-multiplex-v1",
        family: "amplification",
        summary: "TaqMan multiplex qPCR with 45 cycles and a FAM readout.",
        protocol: protocol({
            protocol_id: "qpcr-probe-multiplex",
            version: "1.0.0",
            name: "Multiplex probe qPCR",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, master_mix: "taqman" }, max_duration_s: 60 }),
                step({ id: "amplify", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 45, anneal_c: 58, denature_c: 95 }, max_duration_s: 2700, hazard: "moderate" }),
                step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "fam", replicate: 3 }, max_duration_s: 60 }),
            ],
            parameters: { cycles: 45, channels: ["fam", "vic"] },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
        }),
    }),
    entry({
        catalog_id: "qpcr-standard-curve-v1",
        family: "amplification",
        summary: "Six-point dilution series with qPCR amplification and a SYBR standard-curve read.",
        protocol: protocol({
            protocol_id: "qpcr-standard-curve",
            version: "1.0.0",
            name: "qPCR standard curve",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, master_mix: "sybr" }, max_duration_s: 60 }),
                step({ id: "transfer", action: "transfer", instrument: "simulated-liquid-handler", parameters: { volume_ul: 10, destination: "dilution-tube" }, max_duration_s: 60 }),
                step({ id: "amplify", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 40, anneal_c: 60, denature_c: 95 }, max_duration_s: 2400, hazard: "moderate" }),
                step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "sybr", replicate: 3 }, max_duration_s: 60 }),
            ],
            parameters: { dilution_series: 6, cycles: 40 },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
        }),
    }),
    // Crystallization screening ------------------------------------------
    entry({
        catalog_id: "xtal-screening-vapor-diffusion-v1",
        family: "crystallization",
        summary: "Vapor-diffusion screen with 24-hour incubation and a 10x drop image.",
        protocol: protocol({
            protocol_id: "xtal-screening-vapor-diffusion",
            version: "1.0.0",
            name: "Vapor diffusion crystallization screen",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 2, drop: "sitting", reservoir_ul: 100 }, max_duration_s: 60 }),
                step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 20, duration_s: 86400 }, max_duration_s: 86460, hazard: "moderate" }),
                step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 10, exposure_ms: 50 }, max_duration_s: 30 }),
            ],
            parameters: { drop_volume_ul: 2, temperature_c: 20 },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
        }),
    }),
    entry({
        catalog_id: "xtal-sitting-drop-grid-v1",
        family: "crystallization",
        summary: "Sitting-drop PEG-3350 grid dispense with an immediate drop image.",
        protocol: protocol({
            protocol_id: "xtal-sitting-drop-grid",
            version: "1.0.0",
            name: "Sitting-drop crystallization grid",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 1, drop: "sitting", grid: "peg-3350" }, max_duration_s: 60 }),
                step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 10, exposure_ms: 50 }, max_duration_s: 30 }),
            ],
            parameters: { grid: "peg-3350", drop_volume_ul: 1 },
            hazards: ["low"],
            stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
        }),
    }),
    entry({
        catalog_id: "xtal-seeding-optimization-v0-1",
        family: "crystallization",
        summary: "Seed-stock dispense, spin clarification, 12-hour incubation, and a 20x drop image.",
        protocol: protocol({
            protocol_id: "xtal-seeding-optimization",
            version: "0.1.0",
            name: "Seeding optimization screen",
            steps: [
                step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 2, seed_stock: "crushed-crystals" }, max_duration_s: 60 }),
                step({ id: "spin", action: "spin", instrument: "simulated-centrifuge", parameters: { speed_rpm: 4000, duration_s: 60 }, max_duration_s: 90, hazard: "moderate" }),
                step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 20, duration_s: 43200 }, max_duration_s: 43260, hazard: "moderate" }),
                step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 20, exposure_ms: 80 }, max_duration_s: 30 }),
            ],
            parameters: { seed_dilution: 100, temperature_c: 20 },
            hazards: ["low", "moderate"],
            stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
        }),
    }),
];
