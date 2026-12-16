/**
 * Reference protocol entries for the Dirgha Lab protocol library.
 *
 * Every protocol is a frozen `dirgha.lab.protocol/1` contract with simulated,
 * offline instrument actions. Capability requirements are derived from the
 * steps so an entry cannot drift from the protocol it describes.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  LAB_PROTOCOL_SCHEMA,
  type LabProtocol,
  type LabProtocolStep,
  type LabRiskLevel,
} from "../../lab-contracts/src/index.js";
import { formatCapabilityRef } from "./capability.js";
import type { AssayFamily, ProtocolCatalogEntry } from "./types.js";

interface StepInput {
  readonly id: string;
  readonly action: string;
  readonly instrument: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly max_duration_s: number;
  readonly hazard?: LabRiskLevel;
}

/** Build a step; every reference step carries the same synthetic sample. */
function step(input: StepInput): LabProtocolStep {
  return {
    id: input.id,
    action: input.action,
    instrument: input.instrument,
    parameters: { sample_id: "sample-a", ...input.parameters },
    max_duration_s: input.max_duration_s,
    hazard: input.hazard ?? "low",
  };
}

interface ProtocolInput {
  readonly protocol_id: string;
  readonly version: string;
  readonly name: string;
  readonly steps: readonly LabProtocolStep[];
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly hazards: readonly LabRiskLevel[];
  readonly stop_conditions: readonly string[];
}

function protocol(input: ProtocolInput): LabProtocol {
  return {
    schema: LAB_PROTOCOL_SCHEMA,
    ...input,
    metadata: {
      source: "dirgha-reference-protocol-library",
      safety_boundary: "simulation-only",
    },
  };
}

interface EntryInput {
  readonly catalog_id: string;
  readonly family: AssayFamily;
  readonly summary: string;
  readonly protocol: LabProtocol;
}

/** Build an entry whose `required_capabilities` are exactly the step refs. */
function entry(input: EntryInput): ProtocolCatalogEntry {
  const required = new Set<string>();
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

export const REFERENCE_PROTOCOL_ENTRIES: readonly ProtocolCatalogEntry[] = [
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

  entry({
    catalog_id: "thermo-nano-dsf-v1",
    family: "thermostability",
    summary: "Intrinsic tryptophan nanoDSF melt read as a 330/350 nm fluorescence ratio.",
    protocol: protocol({
      protocol_id: "thermo-nano-dsf",
      version: "1.0.0",
      name: "Intrinsic fluorescence nanoDSF",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 10, capillary: "nano-dsf" }, max_duration_s: 60 }),
        step({ id: "heat", action: "heat", instrument: "simulated-thermocycler", parameters: { ramp_c_per_min: 1.5, target_c: 95 }, max_duration_s: 900, hazard: "moderate" }),
        step({ id: "measure-ratio", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 330, emission_nm: 350, replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { ramp_c_per_min: 1.5, replicates: 3 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
    }),
  }),
  entry({
    catalog_id: "thermo-dsc-reference-v1",
    family: "thermostability",
    summary: "Differential scanning calorimetry melt with a slow 0.3 C/min ramp and a Tm readout.",
    protocol: protocol({
      protocol_id: "thermo-dsc-reference",
      version: "1.0.0",
      name: "Reference differential scanning calorimetry",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 200, buffer: "phosphate" }, max_duration_s: 90 }),
        step({ id: "heat", action: "heat", instrument: "simulated-thermocycler", parameters: { ramp_c_per_min: 0.3, target_c: 110 }, max_duration_s: 2400, hazard: "moderate" }),
        step({ id: "measure-tm", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 2, cell: "sample" }, max_duration_s: 30 }),
      ],
      parameters: { ramp_c_per_min: 0.3, cell: "sample" },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
    }),
  }),
  entry({
    catalog_id: "thermo-tsa-hts-v1",
    family: "thermostability",
    summary: "High-throughput thermal shift screen with a 10-minute hold and a single-replicate Tm read.",
    protocol: protocol({
      protocol_id: "thermo-tsa-hts",
      version: "1.0.0",
      name: "High-throughput thermal shift screen",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 12, dye: "sypro-orange" }, max_duration_s: 60 }),
        step({ id: "hold", action: "hold", instrument: "simulated-thermocycler", parameters: { temperature_c: 25, duration_s: 600 }, max_duration_s: 660, hazard: "moderate" }),
        step({ id: "heat", action: "heat", instrument: "simulated-thermocycler", parameters: { ramp_c_per_min: 1, target_c: 95 }, max_duration_s: 900, hazard: "moderate" }),
        step({ id: "measure-tm", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 1 }, max_duration_s: 30 }),
      ],
      parameters: { hold_c: 25, ramp_c_per_min: 1 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
    }),
  }),
  entry({
    catalog_id: "thermo-cd-melt-v1-1",
    family: "thermostability",
    summary: "Circular dichroism melt with a 1 C/min ramp, six replicates, and a 218 nm read.",
    protocol: protocol({
      protocol_id: "thermo-cd-melt",
      version: "1.1.0",
      name: "Circular dichroism thermal melt (six replicates)",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 250, buffer: "phosphate" }, max_duration_s: 90 }),
        step({ id: "heat", action: "heat", instrument: "simulated-thermocycler", parameters: { ramp_c_per_min: 1, target_c: 95 }, max_duration_s: 1500, hazard: "moderate" }),
        step({ id: "measure-ellipticity", action: "measure_ellipticity", instrument: "simulated-spectropolarimeter", parameters: { wavelength_nm: 218, replicate: 6 }, max_duration_s: 60 }),
      ],
      parameters: { ramp_c_per_min: 1, wavelength_nm: 218, replicates: 6 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
    }),
  }),
  entry({
    catalog_id: "thermo-isothermal-denaturation-v1",
    family: "thermostability",
    summary: "Isothermal denaturation at 55 C with a 20-minute hold and a three-replicate Tm read.",
    protocol: protocol({
      protocol_id: "thermo-isothermal-denaturation",
      version: "1.0.0",
      name: "Isothermal denaturation",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 50, dye: "sypro-orange" }, max_duration_s: 60 }),
        step({ id: "hold", action: "hold", instrument: "simulated-thermocycler", parameters: { temperature_c: 55, duration_s: 1200 }, max_duration_s: 1260, hazard: "moderate" }),
        step({ id: "measure-tm", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { hold_c: 55, duration_s: 1200 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
    }),
  }),
  entry({
    catalog_id: "thermo-annealing-curve-v1",
    family: "thermostability",
    summary: "Annealing curve from 95 C to 25 C with Tm reads at the 65 C and 45 C holds.",
    protocol: protocol({
      protocol_id: "thermo-annealing-curve",
      version: "1.0.0",
      name: "Annealing curve with staged Tm reads",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, dye: "sypro-orange" }, max_duration_s: 60 }),
        step({ id: "heat", action: "heat", instrument: "simulated-thermocycler", parameters: { ramp_c_per_min: 1, target_c: 95 }, max_duration_s: 600, hazard: "moderate" }),
        step({ id: "hold-65", action: "hold", instrument: "simulated-thermocycler", parameters: { temperature_c: 65, duration_s: 60 }, max_duration_s: 120, hazard: "moderate" }),
        step({ id: "measure-65", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 2, hold_c: 65 }, max_duration_s: 30 }),
        step({ id: "hold-45", action: "hold", instrument: "simulated-thermocycler", parameters: { temperature_c: 45, duration_s: 60 }, max_duration_s: 120, hazard: "moderate" }),
        step({ id: "measure-45", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 2, hold_c: 45 }, max_duration_s: 30 }),
        step({ id: "cool", action: "cool", instrument: "simulated-thermocycler", parameters: { target_c: 25 }, max_duration_s: 300, hazard: "moderate" }),
        step({ id: "measure-25", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 2, hold_c: 25 }, max_duration_s: 30 }),
      ],
      parameters: { start_c: 95, end_c: 25, ramp_c_per_min: 1 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
    }),
  }),
  entry({
    catalog_id: "thermo-rapid-melt-v1",
    family: "thermostability",
    summary: "Rapid 5 C/min melt with a controlled return to 4 C and a two-replicate Tm read.",
    protocol: protocol({
      protocol_id: "thermo-rapid-melt",
      version: "1.0.0",
      name: "Rapid thermal melt",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, dye: "sypro-orange" }, max_duration_s: 60 }),
        step({ id: "heat", action: "heat", instrument: "simulated-thermocycler", parameters: { ramp_c_per_min: 5, target_c: 98 }, max_duration_s: 600, hazard: "moderate" }),
        step({ id: "cool", action: "cool", instrument: "simulated-thermocycler", parameters: { target_c: 4 }, max_duration_s: 300, hazard: "moderate" }),
        step({ id: "measure-tm", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 2 }, max_duration_s: 30 }),
      ],
      parameters: { ramp_c_per_min: 5, return_c: 4 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "temperature_deviation"],
    }),
  }),
  entry({
    catalog_id: "thermo-capillary-melt-v1",
    family: "thermostability",
    summary: "Capillary-format melt with a sample spin-down, a 1 C/min ramp, and a Tm read.",
    protocol: protocol({
      protocol_id: "thermo-capillary-melt",
      version: "1.0.0",
      name: "Capillary-format thermal melt",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 15, capillary: "melt" }, max_duration_s: 60 }),
        step({ id: "spin", action: "spin", instrument: "simulated-centrifuge", parameters: { speed_rpm: 2000, duration_s: 30 }, max_duration_s: 60, hazard: "moderate" }),
        step({ id: "heat", action: "heat", instrument: "simulated-thermocycler", parameters: { ramp_c_per_min: 1, target_c: 95 }, max_duration_s: 900, hazard: "moderate" }),
        step({ id: "measure-tm", action: "measure_tm", instrument: "simulated-plate-reader", parameters: { replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { capillary: true, ramp_c_per_min: 1 },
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

  entry({
    catalog_id: "fluor-intensity-reference-v1-1",
    family: "fluorescence",
    summary: "FITC fluorescence intensity revision with five replicates and a 30-second integration.",
    protocol: protocol({
      protocol_id: "fluor-intensity-reference",
      version: "1.1.0",
      name: "Reference fluorescence intensity (five replicates)",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, fluorophore: "fitc" }, max_duration_s: 60 }),
        step({ id: "measure", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 485, emission_nm: 535, replicate: 5, integration_ms: 30 }, max_duration_s: 30 }),
      ],
      parameters: { fluorophore: "fitc", replicates: 5 },
      hazards: ["low"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "fluor-spectrum-scan-v1-1",
    family: "fluorescence",
    summary: "Emission spectrum scan from 420 nm to 620 nm in 51 points after cuvette transfer.",
    protocol: protocol({
      protocol_id: "fluor-spectrum-scan",
      version: "1.1.0",
      name: "Fluorescence spectrum scan (51 points)",
      steps: [
        step({ id: "transfer", action: "transfer", instrument: "simulated-liquid-handler", parameters: { volume_ul: 50, destination: "cuvette" }, max_duration_s: 60 }),
        step({ id: "scan", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 420, emission_nm: 620, scan_points: 51 }, max_duration_s: 120 }),
      ],
      parameters: { scan_points: 51, emission_nm: 620 },
      hazards: ["low"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "fluor-fret-pair-v1",
    family: "fluorescence",
    summary: "CFP-YFP FRET pair read with donor, acceptor, and sensitized-emission channels.",
    protocol: protocol({
      protocol_id: "fluor-fret-pair",
      version: "1.0.0",
      name: "FRET pair channel read",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, pair: "cfp-yfp" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 37, duration_s: 300 }, max_duration_s: 360, hazard: "moderate" }),
        step({ id: "measure-donor", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 430, emission_nm: 480, channel: "donor", replicate: 3 }, max_duration_s: 30 }),
        step({ id: "measure-sensitized", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 430, emission_nm: 535, channel: "sensitized", replicate: 3 }, max_duration_s: 30 }),
        step({ id: "measure-acceptor", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 480, emission_nm: 535, channel: "acceptor", replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { donor: "cfp", acceptor: "yfp" },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "fluor-time-resolved-v1",
    family: "fluorescence",
    summary: "Time-resolved europium fluorescence with a 200 microsecond delay and five replicates.",
    protocol: protocol({
      protocol_id: "fluor-time-resolved",
      version: "1.0.0",
      name: "Time-resolved fluorescence",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, label: "europium" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 25, duration_s: 600 }, max_duration_s: 660, hazard: "moderate" }),
        step({ id: "measure", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 340, emission_nm: 615, delay_us: 200, replicate: 5 }, max_duration_s: 60 }),
      ],
      parameters: { delay_us: 200, replicates: 5 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "fluor-anisotropy-v1",
    family: "fluorescence",
    summary: "Fluorescence anisotropy with parallel and perpendicular polarization reads.",
    protocol: protocol({
      protocol_id: "fluor-anisotropy",
      version: "1.0.0",
      name: "Fluorescence anisotropy",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 120, tracer: "fitc-peptide" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 25, duration_s: 300 }, max_duration_s: 360, hazard: "moderate" }),
        step({ id: "measure-parallel", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 480, emission_nm: 535, polarization: "parallel", replicate: 3 }, max_duration_s: 30 }),
        step({ id: "measure-perpendicular", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 480, emission_nm: 535, polarization: "perpendicular", replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { polarization: ["parallel", "perpendicular"] },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "fluor-calcium-indicator-v1",
    family: "fluorescence",
    summary: "Fluo-4 calcium indicator assay with a 37 C incubation and a 494/506 read.",
    protocol: protocol({
      protocol_id: "fluor-calcium-indicator",
      version: "1.0.0",
      name: "Calcium indicator fluorescence",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, indicator: "fluo-4" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 37, duration_s: 1200 }, max_duration_s: 1260, hazard: "moderate" }),
        step({ id: "measure", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 494, emission_nm: 506, replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { indicator: "fluo-4", temperature_c: 37 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "fluor-membrane-potential-v1",
    family: "fluorescence",
    summary: "DiBAC4(3) membrane-potential read after a 30 C equilibration.",
    protocol: protocol({
      protocol_id: "fluor-membrane-potential",
      version: "1.0.0",
      name: "Membrane potential fluorescence",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, dye: "dibac4-3" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 30, duration_s: 900 }, max_duration_s: 960, hazard: "moderate" }),
        step({ id: "measure", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 493, emission_nm: 516, replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { dye: "dibac4-3", temperature_c: 30 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "fluor-mcherry-expression-v1",
    family: "fluorescence",
    summary: "mCherry expression read at 587/610 after a 30 C expression incubation.",
    protocol: protocol({
      protocol_id: "fluor-mcherry-expression",
      version: "1.0.0",
      name: "mCherry expression fluorescence",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 200, culture: "mcherry-strain" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 30, duration_s: 7200 }, max_duration_s: 7260, hazard: "moderate" }),
        step({ id: "measure", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 587, emission_nm: 610, replicate: 2 }, max_duration_s: 30 }),
      ],
      parameters: { fluorophore: "mcherry", temperature_c: 30 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "fluor-sybr-dsdna-v1",
    family: "fluorescence",
    summary: "SYBR Gold dsDNA quantification with a standard-curve transfer and four replicates.",
    protocol: protocol({
      protocol_id: "fluor-sybr-dsdna",
      version: "1.0.0",
      name: "SYBR Gold dsDNA quantification",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, dye: "sybr-gold" }, max_duration_s: 60 }),
        step({ id: "transfer", action: "transfer", instrument: "simulated-liquid-handler", parameters: { volume_ul: 50, destination: "dilution-tube" }, max_duration_s: 60 }),
        step({ id: "measure", action: "measure_fluorescence", instrument: "simulated-plate-reader", parameters: { excitation_nm: 495, emission_nm: 537, replicate: 4 }, max_duration_s: 30 }),
      ],
      parameters: { dye: "sybr-gold", standard_curve: "lambda-dna" },
      hazards: ["low"],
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

  entry({
    catalog_id: "abs-bca-reference-v1",
    family: "absorbance",
    summary: "BCA protein assay incubated at 37 C and read at 562 nm against a BSA curve.",
    protocol: protocol({
      protocol_id: "abs-bca-reference",
      version: "1.0.0",
      name: "Reference BCA protein assay",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 200, reagent: "bca" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 37, duration_s: 1800 }, max_duration_s: 1860, hazard: "moderate" }),
        step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 562, replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { wavelength_nm: 562, standard_curve: "bsa", temperature_c: 37 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "abs-nanodrop-dsdna-v1",
    family: "absorbance",
    summary: "Microvolume dsDNA quantification at 260 nm with a 280 nm purity check.",
    protocol: protocol({
      protocol_id: "abs-nanodrop-dsdna",
      version: "1.0.0",
      name: "Microvolume dsDNA quantification",
      steps: [
        step({ id: "transfer", action: "transfer", instrument: "simulated-liquid-handler", parameters: { volume_ul: 2, destination: "microvolume-pedestal" }, max_duration_s: 60 }),
        step({ id: "measure-a260", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 260, replicate: 2 }, max_duration_s: 30 }),
        step({ id: "measure-a280", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 280, replicate: 2 }, max_duration_s: 30 }),
      ],
      parameters: { wavelength_nm: 260, purity_ratio: "260/280" },
      hazards: ["low"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "abs-elisa-reference-v1-1",
    family: "absorbance",
    summary: "Sandwich ELISA revision with a 300-second incubation and a three-replicate 450 nm read.",
    protocol: protocol({
      protocol_id: "abs-elisa-reference",
      version: "1.1.0",
      name: "Reference sandwich ELISA (fast incubation)",
      steps: [
        step({ id: "coat", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, reagent: "capture-antibody" }, max_duration_s: 60 }),
        step({ id: "transfer", action: "transfer", instrument: "simulated-liquid-handler", parameters: { volume_ul: 50, destination: "well-b" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 25, duration_s: 300 }, max_duration_s: 360, hazard: "moderate" }),
        step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 450, replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { wavelength_nm: 450, incubation_s: 300 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "abs-kinetic-growth-v1-1",
    family: "absorbance",
    summary: "Kinetic growth revision with a 60-minute 37 C incubation and a three-replicate 600 nm read.",
    protocol: protocol({
      protocol_id: "abs-kinetic-growth",
      version: "1.1.0",
      name: "Kinetic growth absorbance (60-minute incubation)",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 200, inoculum_od: 0.05 }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 37, duration_s: 3600 }, max_duration_s: 3660, hazard: "moderate" }),
        step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 600, replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { wavelength_nm: 600, temperature_c: 37, incubation_s: 3600 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "abs-mtt-viability-v1",
    family: "absorbance",
    summary: "MTT viability assay with a 37 C incubation, formazan solubilization, and a 570 nm read.",
    protocol: protocol({
      protocol_id: "abs-mtt-viability",
      version: "1.0.0",
      name: "MTT viability assay",
      steps: [
        step({ id: "add-mtt", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, reagent: "mtt" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 37, duration_s: 14400 }, max_duration_s: 14460, hazard: "moderate" }),
        step({ id: "solubilize", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, reagent: "dmso" }, max_duration_s: 60 }),
        step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 570, replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { wavelength_nm: 570, temperature_c: 37 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "abs-lactate-oxidase-v1",
    family: "absorbance",
    summary: "Lactate oxidase coupled assay read at 540 nm after a 25 C incubation.",
    protocol: protocol({
      protocol_id: "abs-lactate-oxidase",
      version: "1.0.0",
      name: "Lactate oxidase coupled assay",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 150, reagent: "lactate-oxidase-mix" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 25, duration_s: 600 }, max_duration_s: 660, hazard: "moderate" }),
        step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 540, replicate: 2 }, max_duration_s: 30 }),
      ],
      parameters: { wavelength_nm: 540, enzyme: "lactate-oxidase" },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "abs-turbidity-od600-v1",
    family: "absorbance",
    summary: "Cell-density turbidity read at 600 nm with a 37 C outgrowth step.",
    protocol: protocol({
      protocol_id: "abs-turbidity-od600",
      version: "1.0.0",
      name: "Cell-density turbidity",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 200, culture: "cell-suspension" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 37, duration_s: 900 }, max_duration_s: 960, hazard: "moderate" }),
        step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 600, replicate: 3 }, max_duration_s: 30 }),
      ],
      parameters: { wavelength_nm: 600, temperature_c: 37 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "abs-hemoglobin-540-v1",
    family: "absorbance",
    summary: "Hemoglobin cyanide method read at 540 nm after a 15-minute room-temperature incubation.",
    protocol: protocol({
      protocol_id: "abs-hemoglobin-540",
      version: "1.0.0",
      name: "Hemoglobin cyanide method",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 250, reagent: "drabkin" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 25, duration_s: 900 }, max_duration_s: 960, hazard: "moderate" }),
        step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 540, replicate: 2 }, max_duration_s: 30 }),
      ],
      parameters: { wavelength_nm: 540, reagent: "drabkin" },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "qc_failure"],
    }),
  }),
  entry({
    catalog_id: "abs-pnpp-kinetics-v1",
    family: "absorbance",
    summary: "pNPP phosphatase kinetics with a 30 C incubation and a 405 nm endpoint read.",
    protocol: protocol({
      protocol_id: "abs-pnpp-kinetics",
      version: "1.0.0",
      name: "pNPP phosphatase kinetics",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, substrate: "pnpp" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 30, duration_s: 600 }, max_duration_s: 660, hazard: "moderate" }),
        step({ id: "measure", action: "measure_absorbance", instrument: "simulated-plate-reader", parameters: { wavelength_nm: 405, replicate: 5 }, max_duration_s: 30 }),
      ],
      parameters: { wavelength_nm: 405, substrate: "pnpp" },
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

  entry({
    catalog_id: "qpcr-sybr-reference-v1-1",
    family: "amplification",
    summary: "SYBR Green qPCR revision with 45 cycles and a five-replicate amplification read.",
    protocol: protocol({
      protocol_id: "qpcr-sybr-reference",
      version: "1.1.0",
      name: "Reference SYBR Green qPCR (45 cycles)",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, master_mix: "sybr" }, max_duration_s: 60 }),
        step({ id: "amplify", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 45, anneal_c: 60, denature_c: 95 }, max_duration_s: 2700, hazard: "moderate" }),
        step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "sybr", replicate: 5 }, max_duration_s: 60 }),
      ],
      parameters: { cycles: 45, anneal_c: 60 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
    }),
  }),
  entry({
    catalog_id: "qpcr-digital-droplet-v1",
    family: "amplification",
    summary: "Droplet digital PCR with droplet dispensing, 40-cycle amplification, and a droplet read.",
    protocol: protocol({
      protocol_id: "qpcr-digital-droplet",
      version: "1.0.0",
      name: "Droplet digital PCR",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, droplets: 20000, master_mix: "ddpcr" }, max_duration_s: 120 }),
        step({ id: "amplify", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 40, anneal_c: 58, denature_c: 95 }, max_duration_s: 2400, hazard: "moderate" }),
        step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "fam", replicate: 1 }, max_duration_s: 60 }),
      ],
      parameters: { droplets: 20000, cycles: 40 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
    }),
  }),
  entry({
    catalog_id: "qpcr-rt-one-step-v1",
    family: "amplification",
    summary: "One-step RT-qPCR with a 15-minute reverse-transcription hold before 40 cycles.",
    protocol: protocol({
      protocol_id: "qpcr-rt-one-step",
      version: "1.0.0",
      name: "One-step RT-qPCR",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, master_mix: "rt-sybr" }, max_duration_s: 60 }),
        step({ id: "reverse-transcribe", action: "hold", instrument: "simulated-thermocycler", parameters: { temperature_c: 50, duration_s: 900 }, max_duration_s: 960, hazard: "moderate" }),
        step({ id: "amplify", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 40, anneal_c: 60, denature_c: 95 }, max_duration_s: 2400, hazard: "moderate" }),
        step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "sybr", replicate: 3 }, max_duration_s: 60 }),
      ],
      parameters: { rt_c: 50, cycles: 40 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
    }),
  }),
  entry({
    catalog_id: "qpcr-genotyping-v1",
    family: "amplification",
    summary: "SNP genotyping with allele-specific probes and a 40-cycle amplification read.",
    protocol: protocol({
      protocol_id: "qpcr-genotyping",
      version: "1.0.0",
      name: "SNP genotyping qPCR",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, master_mix: "genotyping" }, max_duration_s: 60 }),
        step({ id: "amplify", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 40, anneal_c: 60, denature_c: 95 }, max_duration_s: 2400, hazard: "moderate" }),
        step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "fam", replicate: 3 }, max_duration_s: 60 }),
      ],
      parameters: { assay: "snp-genotyping", cycles: 40 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
    }),
  }),
  entry({
    catalog_id: "qpcr-absolute-quant-v1",
    family: "amplification",
    summary: "Absolute quantification with a five-point standard dilution, amplification, and a probe read.",
    protocol: protocol({
      protocol_id: "qpcr-absolute-quant",
      version: "1.0.0",
      name: "Absolute quantification qPCR",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, master_mix: "probe" }, max_duration_s: 60 }),
        step({ id: "transfer", action: "transfer", instrument: "simulated-liquid-handler", parameters: { volume_ul: 10, destination: "dilution-tube" }, max_duration_s: 60 }),
        step({ id: "amplify", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 40, anneal_c: 58, denature_c: 95 }, max_duration_s: 2400, hazard: "moderate" }),
        step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "vic", replicate: 3 }, max_duration_s: 60 }),
      ],
      parameters: { dilution_series: 5, cycles: 40 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
    }),
  }),
  entry({
    catalog_id: "qpcr-hrm-v1",
    family: "amplification",
    summary: "High-resolution melt-style amplicon read after 40 cycles with a 65 C anneal.",
    protocol: protocol({
      protocol_id: "qpcr-hrm",
      version: "1.0.0",
      name: "High-resolution melt amplicon read",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 20, master_mix: "hrm" }, max_duration_s: 60 }),
        step({ id: "amplify", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 40, anneal_c: 65, denature_c: 95 }, max_duration_s: 2400, hazard: "moderate" }),
        step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "sybr", replicate: 2 }, max_duration_s: 60 }),
      ],
      parameters: { cycles: 40, anneal_c: 65 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
    }),
  }),
  entry({
    catalog_id: "qpcr-isothermal-rpa-v1",
    family: "amplification",
    summary: "Recombinase polymerase amplification with a 39 C isothermal hold and a probe read.",
    protocol: protocol({
      protocol_id: "qpcr-isothermal-rpa",
      version: "1.0.0",
      name: "Isothermal recombinase polymerase amplification",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 25, master_mix: "rpa" }, max_duration_s: 60 }),
        step({ id: "isothermal-hold", action: "hold", instrument: "simulated-thermocycler", parameters: { temperature_c: 39, duration_s: 1200 }, max_duration_s: 1260, hazard: "moderate" }),
        step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "fam", replicate: 3 }, max_duration_s: 60 }),
      ],
      parameters: { temperature_c: 39, duration_s: 1200 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
    }),
  }),
  entry({
    catalog_id: "qpcr-nested-reference-v1",
    family: "amplification",
    summary: "Two-round nested PCR with a 25-cycle outer amplification and a 30-cycle inner read.",
    protocol: protocol({
      protocol_id: "qpcr-nested-reference",
      version: "1.0.0",
      name: "Nested PCR",
      steps: [
        step({ id: "dispense-outer", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 25, master_mix: "outer" }, max_duration_s: 60 }),
        step({ id: "amplify-outer", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 25, anneal_c: 55, denature_c: 95 }, max_duration_s: 1500, hazard: "moderate" }),
        step({ id: "transfer-inner", action: "transfer", instrument: "simulated-liquid-handler", parameters: { volume_ul: 5, destination: "inner-mix" }, max_duration_s: 60 }),
        step({ id: "amplify-inner", action: "amplify", instrument: "simulated-thermocycler", parameters: { cycles: 30, anneal_c: 60, denature_c: 95 }, max_duration_s: 1800, hazard: "moderate" }),
        step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "sybr", replicate: 3 }, max_duration_s: 60 }),
      ],
      parameters: { outer_cycles: 25, inner_cycles: 30 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "amplification_failure"],
    }),
  }),
  entry({
    catalog_id: "qpcr-lamp-v1",
    family: "amplification",
    summary: "Loop-mediated isothermal amplification at 65 C with an amplification read.",
    protocol: protocol({
      protocol_id: "qpcr-lamp",
      version: "1.0.0",
      name: "Loop-mediated isothermal amplification",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 25, master_mix: "lamp" }, max_duration_s: 60 }),
        step({ id: "isothermal-hold", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 65, duration_s: 1800 }, max_duration_s: 1860, hazard: "moderate" }),
        step({ id: "measure", action: "measure_amplification", instrument: "simulated-plate-reader", parameters: { channel: "fam", replicate: 2 }, max_duration_s: 60 }),
      ],
      parameters: { temperature_c: 65, duration_s: 1800 },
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
  entry({
    catalog_id: "xtal-screening-vapor-diffusion-v1-1",
    family: "crystallization",
    summary: "Vapor-diffusion screen revision with a 48-hour incubation and a 20x drop image.",
    protocol: protocol({
      protocol_id: "xtal-screening-vapor-diffusion",
      version: "1.1.0",
      name: "Vapor diffusion crystallization screen (48-hour)",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 2, drop: "sitting", reservoir_ul: 100 }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 20, duration_s: 172800 }, max_duration_s: 172860, hazard: "moderate" }),
        step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 20, exposure_ms: 80 }, max_duration_s: 30 }),
      ],
      parameters: { drop_volume_ul: 2, temperature_c: 20, incubation_s: 172800 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
    }),
  }),
  entry({
    catalog_id: "xtal-hanging-drop-v1",
    family: "crystallization",
    summary: "Hanging-drop vapor diffusion with a 24-hour equilibration and a 10x drop image.",
    protocol: protocol({
      protocol_id: "xtal-hanging-drop",
      version: "1.0.0",
      name: "Hanging-drop vapor diffusion",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 2, drop: "hanging", reservoir_ul: 500 }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 18, duration_s: 86400 }, max_duration_s: 86460, hazard: "moderate" }),
        step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 10, exposure_ms: 50 }, max_duration_s: 30 }),
      ],
      parameters: { drop: "hanging", temperature_c: 18 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
    }),
  }),
  entry({
    catalog_id: "xtal-microbatch-v1",
    family: "crystallization",
    summary: "Microbatch crystallization under oil with a 12-hour incubation and a 10x image.",
    protocol: protocol({
      protocol_id: "xtal-microbatch",
      version: "1.0.0",
      name: "Microbatch crystallization",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 1, drop: "microbatch", oil_ul: 50 }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 20, duration_s: 43200 }, max_duration_s: 43260, hazard: "moderate" }),
        step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 10, exposure_ms: 50 }, max_duration_s: 30 }),
      ],
      parameters: { drop: "microbatch", temperature_c: 20 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
    }),
  }),
  entry({
    catalog_id: "xtal-dialysis-v1",
    family: "crystallization",
    summary: "Dialysis-button crystallization with a 24-hour buffer exchange and a 20x image.",
    protocol: protocol({
      protocol_id: "xtal-dialysis",
      version: "1.0.0",
      name: "Dialysis-button crystallization",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 3, drop: "dialysis-button" }, max_duration_s: 60 }),
        step({ id: "exchange", action: "transfer", instrument: "simulated-liquid-handler", parameters: { volume_ul: 100, destination: "dialysis-buffer" }, max_duration_s: 90 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 20, duration_s: 86400 }, max_duration_s: 86460, hazard: "moderate" }),
        step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 20, exposure_ms: 80 }, max_duration_s: 30 }),
      ],
      parameters: { method: "dialysis", temperature_c: 20 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
    }),
  }),
  entry({
    catalog_id: "xtal-seeding-optimization-v1",
    family: "crystallization",
    summary: "Seeding optimization revision with a 10x seed dilution, 18-hour incubation, and a 20x image.",
    protocol: protocol({
      protocol_id: "xtal-seeding-optimization",
      version: "1.0.0",
      name: "Seeding optimization screen (10x dilution)",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 2, seed_stock: "crushed-crystals", dilution: 10 }, max_duration_s: 60 }),
        step({ id: "spin", action: "spin", instrument: "simulated-centrifuge", parameters: { speed_rpm: 4000, duration_s: 60 }, max_duration_s: 90, hazard: "moderate" }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 20, duration_s: 64800 }, max_duration_s: 64860, hazard: "moderate" }),
        step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 20, exposure_ms: 80 }, max_duration_s: 30 }),
      ],
      parameters: { seed_dilution: 10, temperature_c: 20 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
    }),
  }),
  entry({
    catalog_id: "xtal-additive-screen-v1",
    family: "crystallization",
    summary: "Additive screen of 24 conditions with a 24-hour incubation and a 10x image.",
    protocol: protocol({
      protocol_id: "xtal-additive-screen",
      version: "1.0.0",
      name: "Additive crystallization screen",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 2, additive: "additive-plate", conditions: 24 }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 20, duration_s: 86400 }, max_duration_s: 86460, hazard: "moderate" }),
        step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 10, exposure_ms: 60 }, max_duration_s: 30 }),
      ],
      parameters: { additives: 24, temperature_c: 20 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
    }),
  }),
  entry({
    catalog_id: "xtal-temperature-gradient-v1",
    family: "crystallization",
    summary: "Temperature-gradient crystallization held at 4 C then 25 C before a 10x image.",
    protocol: protocol({
      protocol_id: "xtal-temperature-gradient",
      version: "1.0.0",
      name: "Temperature-gradient crystallization",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 2, drop: "sitting" }, max_duration_s: 60 }),
        step({ id: "incubate-cold", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 4, duration_s: 129600 }, max_duration_s: 129660, hazard: "moderate" }),
        step({ id: "incubate-warm", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 25, duration_s: 3600 }, max_duration_s: 3660, hazard: "moderate" }),
        step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 10, exposure_ms: 50 }, max_duration_s: 30 }),
      ],
      parameters: { temperatures_c: [4, 25] },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
    }),
  }),
  entry({
    catalog_id: "xtal-lcp-membrane-v1",
    family: "crystallization",
    summary: "Lipidic cubic phase setup with a 60-second mix spin and a 24-hour incubation before imaging.",
    protocol: protocol({
      protocol_id: "xtal-lcp-membrane",
      version: "1.0.0",
      name: "Lipidic cubic phase crystallization",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 1, mesophase: "lcp" }, max_duration_s: 60 }),
        step({ id: "spin", action: "spin", instrument: "simulated-centrifuge", parameters: { speed_rpm: 3000, duration_s: 60 }, max_duration_s: 90, hazard: "moderate" }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 20, duration_s: 86400 }, max_duration_s: 86460, hazard: "moderate" }),
        step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 20, exposure_ms: 80 }, max_duration_s: 30 }),
      ],
      parameters: { mesophase: "lcp", temperature_c: 20 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
    }),
  }),
  entry({
    catalog_id: "xtal-cryo-harvest-v1",
    family: "crystallization",
    summary: "Cryoprotectant dispense, 1-hour equilibration at 4 C, and a 20x image of the harvested drop.",
    protocol: protocol({
      protocol_id: "xtal-cryo-harvest",
      version: "1.0.0",
      name: "Cryoprotectant harvest",
      steps: [
        step({ id: "dispense", action: "dispense", instrument: "simulated-liquid-handler", parameters: { volume_ul: 5, cryoprotectant: "glycerol" }, max_duration_s: 60 }),
        step({ id: "incubate", action: "incubate", instrument: "simulated-incubator", parameters: { temperature_c: 4, duration_s: 3600 }, max_duration_s: 3660, hazard: "moderate" }),
        step({ id: "image", action: "image_drop", instrument: "simulated-imaging-station", parameters: { magnification: 20, exposure_ms: 80 }, max_duration_s: 30 }),
      ],
      parameters: { cryoprotectant: "glycerol", temperature_c: 4 },
      hazards: ["low", "moderate"],
      stop_conditions: ["operator_stop", "instrument_fault", "evaporation_exceeded"],
    }),
  }),
];
