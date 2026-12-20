/** Shared deterministic fixtures for workcell twin tests. */

import {
  COMPILED_PROTOCOL_SCHEMA,
  LAB_CAPABILITY_SCHEMA,
  WORKCELL_SCHEMA,
  type CompiledAction,
  type CompiledProtocol,
  type LabCapability,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import { runWorkcellTwin, type TwinConfig, type TwinOptions, type TwinReport } from "../src/index.js";

export const TWIN_SHA = "b".repeat(64);

export function twinAction(overrides: Partial<CompiledAction> = {}): CompiledAction {
  return {
    id: "dispense-a",
    capability: "dispense",
    instrument_id: "lh-1",
    parameters: { sample_id: "sample-a", volume_ul: 20 },
    effect: "physical",
    risk: "moderate",
    reversible: false,
    preconditions: [],
    max_duration_s: 2,
    ...overrides,
  };
}

export function twinCapability(overrides: Partial<LabCapability> = {}): LabCapability {
  return {
    schema: LAB_CAPABILITY_SCHEMA,
    instrument_id: "lh-1",
    kind: "simulated-liquid-handler",
    actions: [
      { name: "dispense", effect: "physical", risk: "moderate", reversible: false },
      { name: "transfer", effect: "physical", risk: "moderate", reversible: false },
      { name: "aspirate", effect: "physical", risk: "moderate", reversible: false },
    ],
    limits: {},
    health: "healthy",
    provenance: "simulated",
    ...overrides,
  };
}

export function twinWorkcell(): LabWorkcell {
  return {
    schema: WORKCELL_SCHEMA,
    workcell_id: "twin-cell-1",
    provenance: "simulated",
    instruments: [
      twinCapability(),
      twinCapability({
        instrument_id: "tc-1",
        kind: "simulated-thermocycler",
        actions: [
          { name: "hold", effect: "physical", risk: "moderate", reversible: false },
          { name: "incubate", effect: "physical", risk: "moderate", reversible: false },
        ],
      }),
      twinCapability({
        instrument_id: "reader-1",
        kind: "simulated-plate-reader",
        actions: [{ name: "measure", effect: "read", risk: "low", reversible: true }],
      }),
    ],
  };
}

export function twinProtocol(actions?: readonly CompiledAction[]): CompiledProtocol {
  const defaultActions: CompiledAction[] = [
    twinAction(),
    twinAction({
      id: "dispense-b",
      parameters: { sample_id: "sample-b", volume_ul: 30 },
    }),
    twinAction({
      id: "transfer-a",
      capability: "transfer",
      parameters: { source_well: "A1", destination_well: "B1", volume_ul: 5 },
    }),
    twinAction({
      id: "hold-1",
      capability: "hold",
      instrument_id: "tc-1",
      parameters: { temperature_c: 37, duration_s: 30 },
      max_duration_s: 60,
    }),
    twinAction({
      id: "measure-1",
      capability: "measure",
      instrument_id: "reader-1",
      effect: "read",
      risk: "low",
      reversible: true,
      parameters: { sample_id: "sample-a" },
      max_duration_s: 1,
    }),
  ];
  const finalActions = actions ?? defaultActions;
  return {
    schema: COMPILED_PROTOCOL_SCHEMA,
    source: { protocol_id: "twin-reference-v1", version: "1.0.0", sha256: TWIN_SHA },
    actions: finalActions,
    required_instruments: ["lh-1", "tc-1", "reader-1"],
    estimated_duration_s: finalActions.reduce((total, entry) => total + (entry.max_duration_s ?? 1), 0),
    warnings: [],
  };
}

export function twinConfig(overrides: Partial<TwinConfig> = {}): TwinConfig {
  return {
    twin_id: "twin-1",
    ambient_temperature_c: 25,
    thermal_rate_c_per_s: 1,
    measurement_noise_c: 0.2,
    plates: [
      {
        plate_id: "plate-1",
        rows: 2,
        columns: 3,
        max_volume_ul: 200,
      },
    ],
    sample_wells: {
      "sample-a": { plate_id: "plate-1", well_id: "A1" },
      "sample-b": { plate_id: "plate-1", well_id: "A2" },
    },
    ...overrides,
  };
}

export function twinOptions(overrides: Partial<TwinOptions> = {}): TwinOptions {
  return { seed: 7, start_time_s: 100, ...overrides };
}

export function goldenTwinReport(): TwinReport {
  return runWorkcellTwin(twinProtocol(), twinWorkcell(), twinConfig(), twinOptions());
}
