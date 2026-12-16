/**
 * Test-only workcell fixture.
 *
 * Builds a valid, simulated `LabWorkcell` that provides exactly the requested
 * `instrument_id:action` capabilities. It never touches hardware or network
 * transport.
 */

import {
  LAB_CAPABILITY_SCHEMA,
  WORKCELL_SCHEMA,
  type LabCapability,
  type LabCapabilityAction,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import { parseCapabilityRef } from "../src/index.js";

const READ_ACTIONS = new Set([
  "measure_fluorescence",
  "measure_absorbance",
  "measure_tm",
  "measure_amplification",
  "measure_ellipticity",
  "image_drop",
]);

function capabilityAction(name: string): LabCapabilityAction {
  const read = READ_ACTIONS.has(name);
  return {
    name,
    effect: read ? "read" : "physical",
    risk: read ? "low" : "moderate",
    reversible: read,
    parameters: { sample_id: { type: "string" } },
  };
}

export function buildWorkcellFixture(requiredCapabilities: readonly string[]): LabWorkcell {
  const byInstrument = new Map<string, Set<string>>();
  for (const capability of requiredCapabilities) {
    const parsed = parseCapabilityRef(capability);
    if (parsed === null) {
      throw new Error(`malformed capability: ${JSON.stringify(capability)}`);
    }
    const actions = byInstrument.get(parsed.instrument_id) ?? new Set<string>();
    actions.add(parsed.action);
    byInstrument.set(parsed.instrument_id, actions);
  }

  const instruments: LabCapability[] = [...byInstrument.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([instrumentId, actions]) => ({
      schema: LAB_CAPABILITY_SCHEMA,
      instrument_id: instrumentId,
      kind: instrumentId,
      firmware: "simulated-1",
      actions: [...actions].sort().map(capabilityAction),
      limits: {},
      health: "healthy",
      provenance: "simulated",
    }));

  return {
    schema: WORKCELL_SCHEMA,
    workcell_id: "protocol-library-fixture",
    provenance: "simulated",
    instruments,
    metadata: { safety_boundary: "simulation-only" },
  };
}
