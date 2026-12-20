import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  LAB_CAPABILITY_SCHEMA,
  LAB_PROTOCOL_AUTHORING_SCHEMA,
  type LabCapability,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import {
  compileProtocolAuthoring,
  verifyCompiledProtocolV2,
  type AuthoringCompilationResult,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const goldenPath = join(here, "golden", "authoring-melt.plan.json");

function capability(
  instrumentId: string,
  actions: readonly { name: string; effect: "read" | "physical"; risk: "low" | "moderate"; parameters?: Record<string, unknown> }[],
): LabCapability {
  return {
    schema: LAB_CAPABILITY_SCHEMA,
    instrument_id: instrumentId,
    kind: instrumentId,
    actions: actions.map((action) => ({
      name: action.name,
      effect: action.effect,
      risk: action.risk,
      reversible: action.effect === "read",
      ...(action.parameters === undefined ? {} : { parameters: action.parameters }),
    })),
    limits: {},
    health: "healthy",
    provenance: "simulated",
  };
}

function workcell(): LabWorkcell {
  return {
    schema: "dirgha.lab.workcell/1",
    workcell_id: "authoring-fixture-cell",
    provenance: "simulated",
    instruments: [
      capability("simulated-liquid-handler", [
        { name: "dispense", effect: "physical", risk: "moderate", parameters: { volume_ul: { min: 1, max: 1000 } } },
      ]),
      capability("simulated-thermocycler", [
        {
          name: "hold",
          effect: "physical",
          risk: "moderate",
          parameters: { temperature_c: { min: 0, max: 120 }, duration_s: { min: 1, max: 3600 } },
        },
      ]),
      capability("simulated-plate-reader", [
        { name: "measure_tm", effect: "read", risk: "low", parameters: { replicate: { min: 1, max: 10 } } },
      ]),
    ],
  };
}

function authoringDoc(): Record<string, unknown> {
  return {
    schema: LAB_PROTOCOL_AUTHORING_SCHEMA,
    protocol_id: "authoring-melt-v1",
    version: "1.0.0",
    name: "Authoring v2 minimal melt",
    parameters: {
      sample_volume: { type: "volume", value: 20, unit: "uL", min: 1, max: 100 },
      melt_target: { type: "temperature", value: 95, unit: "C", min: 0, max: 120 },
      hold_time: { type: "time", value: 5, unit: "min", min: 0.1, max: 600 },
      replicate_count: { type: "number", value: 3, min: 1, max: 10 },
      sample_id: { type: "string", value: "sample-a", enum: ["sample-a", "sample-b"] },
    },
    preconditions: ["workcell is simulated and healthy", "sample-a is registered"],
    hazards: ["low", "moderate"],
    stop_conditions: ["operator_stop", "instrument_fault"],
    metadata: { safety_boundary: "simulation-only" },
    steps: [
      {
        id: "dispense",
        action: "dispense",
        instrument: "simulated-liquid-handler",
        parameters: { sample_id: { $ref: "sample_id" }, volume_ul: { $ref: "sample_volume" } },
        max_duration_s: 60,
        hazard: "low",
      },
      {
        id: "hold",
        action: "hold",
        instrument: "simulated-thermocycler",
        parameters: {
          sample_id: { $ref: "sample_id" },
          temperature_c: { $quantity: { type: "temperature", value: 368.15, unit: "K" } },
          duration_s: { $ref: "hold_time" },
        },
        preconditions: ["dispense succeeded"],
        max_duration_s: 600,
        hazard: "moderate",
      },
      {
        id: "measure-tm",
        action: "measure_tm",
        instrument: "simulated-plate-reader",
        parameters: { sample_id: { $ref: "sample_id" }, replicate: { $ref: "replicate_count" } },
        max_duration_s: 30,
        hazard: "low",
      },
    ],
  };
}

function compileInvalid(doc: unknown): AuthoringCompilationResult {
  return compileProtocolAuthoring(doc, workcell());
}

describe("compileProtocolAuthoring", () => {
  it("compiles typed parameters, units, preconditions, and stop conditions", () => {
    const result = compileProtocolAuthoring(authoringDoc(), workcell());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.plan).not.toBeNull();
    expect(result.plan?.schema).toBe("dirgha.lab.compiled-protocol/2");
    expect(result.plan?.units).toEqual({ volume: "uL", temperature: "C", time: "s" });
    expect(result.plan?.preconditions).toEqual(["workcell is simulated and healthy", "sample-a is registered"]);
    expect(result.plan?.stop_conditions).toEqual(["operator_stop", "instrument_fault"]);
    expect(result.plan?.actions).toHaveLength(3);
    expect(result.plan?.actions[0]?.parameters).toEqual({ sample_id: "sample-a", volume_ul: 20 });
    expect(result.plan?.actions[1]?.parameters).toEqual({ sample_id: "sample-a", temperature_c: 95, duration_s: 300 });
    expect(result.plan?.actions[1]?.preconditions).toEqual([
      "workcell is simulated and healthy",
      "sample-a is registered",
      "dispense succeeded",
    ]);
    expect(result.plan?.estimated_duration_s).toBe(690);
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.plan?.plan_sha256).toBe(result.sha256);
    expect(verifyCompiledProtocolV2(result.plan)).toEqual({ ok: true, errors: [] });
  });

  it("produces byte-identical canonical plans and sha256 across runs and key order", () => {
    const first = compileProtocolAuthoring(authoringDoc(), workcell());
    const second = compileProtocolAuthoring(authoringDoc(), workcell());
    expect(second.canonical_json).toBe(first.canonical_json);
    expect(second.sha256).toBe(first.sha256);

    const doc = authoringDoc();
    const reordered = {
      stop_conditions: doc.stop_conditions,
      steps: doc.steps,
      hazards: doc.hazards,
      preconditions: doc.preconditions,
      parameters: doc.parameters,
      name: doc.name,
      version: doc.version,
      protocol_id: doc.protocol_id,
      schema: doc.schema,
      metadata: doc.metadata,
    };
    const third = compileProtocolAuthoring(reordered, workcell());
    expect(third.canonical_json).toBe(first.canonical_json);
    expect(third.sha256).toBe(first.sha256);
  });

  it("matches the committed golden snapshot", () => {
    const result = compileProtocolAuthoring(authoringDoc(), workcell());
    expect(result.ok).toBe(true);
    const golden = readFileSync(goldenPath, "utf8");
    expect(`${result.canonical_json}\n`).toBe(golden);
    expect(result.sha256).toBe(result.plan?.plan_sha256);
  });

  it("detects plan tampering through plan_sha256", () => {
    const result = compileProtocolAuthoring(authoringDoc(), workcell());
    const plan = JSON.parse(JSON.stringify(result.plan));
    plan.actions[0].parameters.volume_ul = 200;
    const verification = verifyCompiledProtocolV2(plan);
    expect(verification.ok).toBe(false);
    expect(verification.errors.join(" ")).toContain("PLAN_HASH_MISMATCH");
  });

  it("fails closed on malformed documents without throwing", () => {
    expect(() => compileInvalid(null)).not.toThrow();
    expect(compileInvalid(null).errors.join(" ")).toContain("INVALID_AUTHORING");
    expect(compileInvalid({ ...authoringDoc(), schema: "dirgha.lab.protocol-authoring/9" }).errors.join(" ")).toContain("INVALID_SCHEMA");
    expect(compileInvalid({ ...authoringDoc(), unknown_field: true }).errors.join(" ")).toContain("UNKNOWN_FIELD");
  });

  it("fails closed on invalid or mismatched units", () => {
    const doc = authoringDoc();
    (doc.parameters as Record<string, Record<string, unknown>>).sample_volume.unit = "furlong";
    expect(compileInvalid(doc).errors.join(" ")).toContain("UNKNOWN_UNIT");

    const mismatch = authoringDoc();
    (mismatch.parameters as Record<string, Record<string, unknown>>).melt_target.unit = "min";
    expect(compileInvalid(mismatch).errors.join(" ")).toContain("UNIT_MISMATCH");

    const stepMismatch = authoringDoc();
    const steps = stepMismatch.steps as Array<Record<string, unknown>>;
    steps[1] = {
      ...steps[1],
      parameters: {
        sample_id: "sample-a",
        temperature_c: { $quantity: { type: "temperature", value: 20, unit: "uL" } },
        duration_s: 300,
      },
    };
    expect(compileInvalid(stepMismatch).errors.join(" ")).toContain("UNIT_MISMATCH");
  });

  it("fails closed on ambiguous and invalid parameter expressions", () => {
    const ambiguous = authoringDoc();
    const steps = ambiguous.steps as Array<Record<string, unknown>>;
    steps[0] = {
      ...steps[0],
      parameters: {
        sample_id: { $ref: "sample_id", $quantity: { type: "volume", value: 1, unit: "uL" } },
        volume_ul: { $ref: "sample_volume" },
      },
    };
    expect(compileInvalid(ambiguous).errors.join(" ")).toContain("AMBIGUOUS_PARAMETER_VALUE");

    const mixed = authoringDoc();
    const mixedSteps = mixed.steps as Array<Record<string, unknown>>;
    mixedSteps[0] = {
      ...mixedSteps[0],
      parameters: {
        sample_id: "sample-a",
        volume_ul: { $ref: "sample_volume", extra: 1 },
      },
    };
    expect(compileInvalid(mixed).errors.join(" ")).toContain("AMBIGUOUS_PARAMETER_VALUE");

    const unknownRef = authoringDoc();
    const refSteps = unknownRef.steps as Array<Record<string, unknown>>;
    refSteps[0] = {
      ...refSteps[0],
      parameters: { sample_id: "sample-a", volume_ul: { $ref: "missing_param" } },
    };
    expect(compileInvalid(unknownRef).errors.join(" ")).toContain("UNKNOWN_PARAMETER_REF");
  });

  it("fails closed on contract, bounds, and capability errors with named diagnostics", () => {
    const duplicate = authoringDoc();
    const steps = duplicate.steps as Array<Record<string, unknown>>;
    steps[1] = { ...steps[1], id: "dispense" };
    expect(compileInvalid(duplicate).errors.join(" ")).toContain("DUPLICATE_STEP_ID");

    const missing = authoringDoc();
    const missingSteps = missing.steps as Array<Record<string, unknown>>;
    missingSteps[2] = { ...missingSteps[2], parameters: { sample_id: "sample-a" } };
    expect(compileInvalid(missing).errors.join(" ")).toContain("MISSING_PARAMETER");

    const outOfRange = authoringDoc();
    const rangeSteps = outOfRange.steps as Array<Record<string, unknown>>;
    rangeSteps[2] = {
      ...rangeSteps[2],
      parameters: { sample_id: "sample-a", replicate: 99 },
    };
    expect(compileInvalid(outOfRange).errors.join(" ")).toContain("PARAMETER_OUT_OF_RANGE");

    const ambiguousCapability = authoringDoc();
    const capSteps = ambiguousCapability.steps as Array<Record<string, unknown>>;
    delete capSteps[2]?.instrument;
    const cell = workcell();
    const duplicateReader = capability("other-reader", [
      { name: "measure_tm", effect: "read", risk: "low", parameters: { replicate: { min: 1, max: 10 } } },
    ]);
    const result = compileProtocolAuthoring(ambiguousCapability, { ...cell, instruments: [...cell.instruments, duplicateReader] });
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("AMBIGUOUS_CAPABILITY");
  });

  it("fails closed on non-JSON parameter values", () => {
    const doc = authoringDoc();
    const steps = doc.steps as Array<Record<string, unknown>>;
    steps[0] = {
      ...steps[0],
      parameters: {
        sample_id: "sample-a",
        volume_ul: { $ref: "sample_volume" },
        invalid: Number.NaN,
      },
    };
    expect(compileInvalid(doc).errors.join(" ")).toContain("INVALID_PARAMETER_VALUE");
  });
});
