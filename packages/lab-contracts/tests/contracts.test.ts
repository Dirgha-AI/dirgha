/** Offline conformance tests for the frozen Dirgha Lab contracts. */

import { describe, expect, it } from "vitest";
import {
  LAB_CAPABILITY_SCHEMA,
  LAB_EXPERIMENT_SCHEMA,
  LAB_OBSERVATION_SCHEMA,
  LAB_OUTCOME_SCHEMA,
  LAB_PROTOCOL_SCHEMA,
  COMPILED_PROTOCOL_SCHEMA,
  WORKCELL_SCHEMA,
  CAMPAIGN_MANIFEST_SCHEMA,
  CAMPAIGN_RECEIPT_SCHEMA,
  CAMPAIGN_BUNDLE_SCHEMA,
  validateCampaignBundle,
  validateAssayResult,
  validateCampaignObjective,
  validateOptimizationReport,
  validateCalibrationRecord,
  validateDriverHealth,
  validateDriverIdentity,
  validateCapability,
  validateCompiledProtocol,
  validateWorkcell,
  validateExperiment,
  validateObservation,
  validateOutcome,
  validateProtocol,
} from "../src/index.js";

const SHA = "a".repeat(64);

function protocol() {
  return {
    schema: LAB_PROTOCOL_SCHEMA,
    protocol_id: "dsf-v2",
    version: "2.0.0",
    name: "Thermostability screen",
    steps: [
      {
        id: "dispense",
        action: "liquid_handler.dispense",
        instrument: "opentrons-01",
        parameters: { volume_ul: 20 },
        hazard: "moderate",
      },
      {
        id: "read",
        action: "plate_reader.measure",
        instrument: "reader-01",
        parameters: { mode: "fluorescence" },
      },
    ],
    parameters: { replicates: 3 },
    hazards: ["moderate"],
    stop_conditions: ["instrument_health_unavailable", "budget_exceeded"],
  };
}

function experiment() {
  return {
    schema: LAB_EXPERIMENT_SCHEMA,
    experiment_id: "exp-001",
    hypothesis_id: "hyp-001",
    protocol: { protocol_id: "dsf-v2", version: "2.0.0", sha256: SHA },
    samples: [{ sample_id: "sample-001", kind: "protein" }],
    instruments: ["opentrons-01", "reader-01"],
    budget: { max_cost_cents: 50000, max_duration_s: 3600, max_experiments: 10 },
    approvals: [],
    status: "draft",
    provenance: "simulated",
  };
}

function observation() {
  return {
    schema: LAB_OBSERVATION_SCHEMA,
    observation_id: "obs-001",
    experiment_id: "exp-001",
    sample_id: "sample-001",
    instrument_id: "reader-01",
    occurred_at: "2026-12-15T00:00:00Z",
    unit: "C",
    value: 62.4,
    raw_artifact: { sha256: SHA, media_type: "application/json" },
    qc: "pass",
    provenance: "simulated",
  };
}

function outcome() {
  return {
    schema: LAB_OUTCOME_SCHEMA,
    outcome_id: "out-001",
    experiment_id: "exp-001",
    status: "succeeded",
    reason: "assay completed within limits",
    artifacts: [{ sha256: SHA }],
  };
}

function capability() {
  return {
    schema: LAB_CAPABILITY_SCHEMA,
    instrument_id: "opentrons-01",
    kind: "liquid_handler",
    firmware: "10.0.0",
    actions: [
      { name: "status", effect: "read", risk: "low", reversible: true },
      { name: "dispense", effect: "physical", risk: "moderate", reversible: false },
      { name: "stop", effect: "safety", risk: "low", reversible: true },
    ],
    limits: { max_volume_ul: 1000, max_cartesian_velocity_ms: 0.25 },
    health: "healthy",
    provenance: "simulated",
  };
}

describe("Dirgha Lab contracts", () => {
  it("accepts the canonical positive vectors", () => {
    expect(validateProtocol(protocol())).toEqual([]);
    expect(validateExperiment(experiment())).toEqual([]);
    expect(validateObservation(observation())).toEqual([]);
    expect(validateOutcome(outcome())).toEqual([]);
    expect(validateCapability(capability())).toEqual([]);
  });

  it("rejects non-object and wrong-schema inputs", () => {
    expect(validateProtocol(null)).toEqual(["protocol must be an object"]);
    expect(validateExperiment([])).toEqual(["experiment must be an object"]);
    expect(validateObservation({ ...observation(), schema: "other" })).toContain(
      `schema must be ${LAB_OBSERVATION_SCHEMA}`,
    );
  });

  it("requires unique protocol steps and at least one stop condition", () => {
    const value = protocol();
    value.steps[1].id = value.steps[0].id;
    value.stop_conditions = [];
    const errors = validateProtocol(value);
    expect(errors).toContain("steps[1].id must be unique");
    expect(errors).toContain("stop_conditions must be a non-empty string array");
  });

  it("rejects duplicate samples, bad protocol hashes and negative budgets", () => {
    const value = experiment();
    value.samples.push({ ...value.samples[0] });
    value.protocol.sha256 = "ABC";
    value.budget.max_cost_cents = -1;
    const errors = validateExperiment(value);
    expect(errors).toContain("samples[1].sample_id must be unique");
    expect(errors).toContain("protocol.sha256 must be lowercase sha256 hex");
    expect(errors).toContain("budget.max_cost_cents must be a non-negative number");
  });

  it("requires finite observations and raw-artifact hashes", () => {
    const value = observation();
    value.value = Number.NaN;
    value.raw_artifact.sha256 = "";
    const errors = validateObservation(value);
    expect(errors).toContain("value must be a finite number");
    expect(errors).toContain("raw_artifact.sha256 must be lowercase sha256 hex");
  });

  it("rejects unknown outcomes and malformed artifacts", () => {
    const value = outcome();
    value.status = "maybe";
    value.artifacts = [{ sha256: "not-a-hash" }];
    const errors = validateOutcome(value);
    expect(errors).toContain("status is unknown");
    expect(errors).toContain("artifacts[0].sha256 must be lowercase sha256 hex");
  });

  it("fail-closes physical capability declarations", () => {
    const value = capability();
    value.actions[0].effect = "unknown";
    value.actions[1].risk = "low";
    value.limits.max_cartesian_velocity_ms = -0.1;
    const errors = validateCapability(value);
    expect(errors).toContain("actions[0].effect is unknown");
    expect(errors).toContain("actions[1].physical actions require moderate or higher risk");
    expect(errors).toContain("limits must be an object of non-negative numbers");
  });

  it("keeps real and simulated provenance explicit", () => {
    const value = experiment();
    value.provenance = "physical";
    expect(validateExperiment(value)).toContain("provenance must be real or simulated");
  });

  it("validates campaign objectives and optimization reports", () => {
    const objective = {
      metric: "yield",
      direction: "maximize",
      bounds: { temperature: { min: 20, max: 80 } },
      target: 0.9,
      max_experiments: 10,
      max_cost_cents: 10000,
    };
    expect(validateCampaignObjective(objective)).toEqual([]);
    expect(validateCampaignObjective({ ...objective, max_experiments: 0 })).toContain("max_experiments must be a positive integer");
    const report = {
      policy: "random",
      experiments: [{ experiment_id: "e1", parameters: { temperature: 50 }, value: 0.8, cost_cents: 100, raw_sha256: SHA }],
      best_value: 0.8,
      best_parameters: { temperature: 50 },
      total_cost_cents: 100,
      stopped_reason: "budget_experiments",
    };
    expect(validateOptimizationReport(report)).toEqual([]);
  });

  it("validates assay results and QC reports", () => {
    const result = {
      schema: "dirgha.lab.assay-result/1",
      assay_id: "assay-1",
      campaign_id: "campaign-1",
      protocol_sha256: SHA,
      kind: "thermostability",
      samples: [{ sample_id: "sample-1", value: 62.4, unit: "C", replicates: [62.1, 62.4, 62.7], raw_artifact: { sha256: SHA }, qc: "pass" }],
      controls: [{ control_id: "control-1", expected: "pass", observed: "pass", passed: true }],
      qc: { passed: true, checks: [{ name: "identity", passed: true, details: "sample matched" }] },
      provenance: "simulated",
    };
    expect(validateAssayResult(result)).toEqual([]);
    expect(validateAssayResult({ ...result, samples: [] })).toContain("samples must be a non-empty array");
  });

  it("validates driver identity, health and calibration records", () => {
    expect(validateDriverIdentity({ instrument_id: "ot2-1", kind: "liquid_handler", firmware: "10.0.0" })).toEqual([]);
    expect(validateDriverHealth({ state: "healthy", checked_at: "2026-12-15T00:00:00Z", message: "ok" })).toEqual([]);
    expect(validateCalibrationRecord({ instrument_id: "ot2-1", status: "valid", valid_until: "2027-01-01T00:00:00Z" })).toEqual([]);
    expect(validateDriverIdentity({ instrument_id: "", kind: "liquid_handler" })).toContain("instrument_id must be a non-empty string");
    expect(validateCalibrationRecord({ instrument_id: "ot2-1", status: "unknown" })).toContain("status is unknown");
  });

  it("validates campaign evidence envelopes", () => {
    const bundle = {
      schema: CAMPAIGN_BUNDLE_SCHEMA,
      manifest: {
        schema: CAMPAIGN_MANIFEST_SCHEMA,
        campaign_id: "campaign-1",
        protocol: { protocol_id: "dsf-v2", version: "2.0.0", sha256: SHA },
        workcell_id: "cell-1",
        created_at: "2026-12-15T00:00:00Z",
        agent: "dirgha-science",
        provenance: "simulated",
      },
      events: [{
        seq: 0,
        ts: "2026-12-15T00:00:01Z",
        type: "campaign_started",
        payload: {},
        prev_hash: SHA,
        hash: SHA,
      }],
      receipt: {
        schema: CAMPAIGN_RECEIPT_SCHEMA,
        campaign_id: "campaign-1",
        manifest_sha256: SHA,
        head_hash: SHA,
        last_seq: 0,
        scheme: "unsigned-dev",
        signature: null,
        issued_at: "2026-12-15T00:00:02Z",
      },
      artifacts: [{ sha256: SHA }],
    };
    expect(validateCampaignBundle(bundle)).toEqual([]);
    expect(validateCampaignBundle({ ...bundle, receipt: { ...bundle.receipt, campaign_id: "other" } }))
      .toContain("manifest and receipt campaign_id must match");
    expect(validateCampaignBundle({ ...bundle, receipt: { ...bundle.receipt, scheme: "ed25519-v1" } }))
      .toContain("receipt: signed schemes require a signature");
  });

  it("validates compiled protocols and workcells", () => {
    const compiled = {
      schema: COMPILED_PROTOCOL_SCHEMA,
      source: { protocol_id: "dsf-v2", version: "2.0.0", sha256: SHA },
      actions: [{
        id: "dispense",
        capability: "dispense",
        instrument_id: "opentrons-01",
        parameters: { volume_ul: 20 },
        effect: "physical",
        risk: "moderate",
        reversible: false,
        preconditions: ["deck_ready"],
      }],
      required_instruments: ["opentrons-01"],
      estimated_duration_s: 30,
      warnings: [],
    };
    expect(validateCompiledProtocol(compiled)).toEqual([]);
    expect(validateCompiledProtocol({ ...compiled, actions: [] })).toContain("actions must be a non-empty array");

    const workcell = {
      schema: WORKCELL_SCHEMA,
      workcell_id: "cell-01",
      instruments: [capability()],
      provenance: "simulated",
    };
    expect(validateWorkcell(workcell)).toEqual([]);
    expect(validateWorkcell({ ...workcell, workcell_id: "" })).toContain("workcell_id must be a non-empty string");
  });
});
