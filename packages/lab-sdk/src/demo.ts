/**
 * One-command offline demonstration of the complete Dirgha Lab loop.
 *
 * Every stage runs against deterministic simulated instruments in a local
 * directory. Nothing here contacts hardware, the network, or a payment system.
 * Evidence is sealed with an ephemeral Ed25519 key generated for the demo.
 */

import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { runSimulatedDriverConformance } from "../../lab-conformance/src/index.js";
import {
  checkAndCompile,
  initWorkcell,
  loadProtocol,
  loadWorkcell,
  runOptimizationCampaign,
  runShadowRequest,
  runSupervisedRequest,
  simulateProtocol,
  verifyEvidenceFile,
} from "./index.js";
import { scheduleAssays } from "./schedule.js";

export const LAB_DEMO_SCHEMA = "dirgha.lab.demo/1" as const;

export interface LabDemoStage {
  readonly stage: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface LabDemoReport {
  readonly schema: typeof LAB_DEMO_SCHEMA;
  readonly ok: boolean;
  readonly directory: string;
  readonly stages: readonly LabDemoStage[];
}

/** Run init → check → compile → simulate → shadow → verify → supervise → campaign → conformance → schedule. */
export async function runOfflineDemo(directory: string): Promise<LabDemoReport> {
  const stages: LabDemoStage[] = [];
  const add = (stage: string, ok: boolean, detail: string): void => {
    stages.push({ stage, ok, detail });
  };

  const init = await initWorkcell(directory);
  add("init", true, `${init.files.length} template files`);

  const workcell = await loadWorkcell(join(directory, "workcell.json"));
  const protocol = await loadProtocol(join(directory, "protocol.json"));
  add("load", true, `${workcell.instruments.length} instrument(s), ${protocol.steps.length} step(s)`);

  const compiled = checkAndCompile(protocol, workcell);
  add("compile", compiled.ok, compiled.ok ? `${compiled.protocol?.actions.length ?? 0} action(s)` : compiled.errors.join("; "));

  const simulation = simulateProtocol(protocol, workcell);
  add("simulate", simulation.ok, simulation.ok ? `state ${simulation.state?.status ?? "unknown"}` : simulation.errors.join("; "));

  const keys = generateKeyPairSync("ed25519");
  const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const seal = { scheme: "ed25519-v1" as const, key: privateKey, keyId: "demo-ephemeral-key" };

  const shadow = await runShadowRequest({
    campaign_id: "demo-shadow",
    workcell,
    protocol,
    agent: "dirgha-lab-demo",
    seal,
  });
  add("shadow", shadow.ok, shadow.ok ? `evidence ${shadow.evidence?.receipt.scheme ?? "none"}` : shadow.errors.join("; "));

  if (shadow.evidence === null) {
    add("verify", false, "no evidence was produced");
  } else {
    const evidencePath = join(directory, "shadow-evidence.json");
    await writeFile(evidencePath, `${JSON.stringify(shadow.evidence, null, 2)}\n`, "utf8");
    const verified = await verifyEvidenceFile(evidencePath, { publicKey });
    add("verify", verified.ok, verified.ok ? `trust ${verified.trust}` : verified.errors.join("; "));
  }

  const supervised = await runSupervisedRequest({
    campaign_id: "demo-supervised",
    approval_ref: "approval:demo-simulated-001",
    workcell,
    protocol,
    samples: [
      { sample_id: "sample-1", kind: "protein", quantity: 1, unit: "vial" },
    ],
    agent: "dirgha-lab-demo",
    seal,
  });
  add(
    "supervise",
    supervised.ok,
    supervised.ok
      ? `${supervised.observations.length} observation(s), QC ${supervised.assay?.qc.passed === true ? "pass" : "fail"}`
      : supervised.errors.join("; "),
  );

  const campaign = await runOptimizationCampaign({
    campaign_id: "demo-campaign",
    objective: {
      metric: "squared_error",
      direction: "minimize",
      bounds: { x: { min: -2, max: 2 }, y: { min: -2, max: 2 } },
      max_experiments: 9,
    },
    policy: "grid",
    seed: 7,
    seal,
  });
  add("campaign", campaign.ok, campaign.ok ? `best ${campaign.report.best_value}` : "campaign failed");

  const liquid = await runSimulatedDriverConformance("simulated-liquid-handler");
  const reader = await runSimulatedDriverConformance("simulated-plate-reader");
  add("conformance", liquid.passed && reader.passed, `liquid ${liquid.passed ? "pass" : "fail"}, reader ${reader.passed ? "pass" : "fail"}`);

  const schedule = scheduleAssays(workcell, {
    starts_at: "2026-01-01T00:00:00.000Z",
    gap_s: 5,
    assays: [
      { assay_id: "demo-dispense", instrument_id: workcell.instruments[0]!.instrument_id, duration_s: 30 },
      { assay_id: "demo-measure", instrument_id: workcell.instruments[1]!.instrument_id, duration_s: 60 },
    ],
  });
  add("schedule", schedule.ok, `${schedule.reservations.length} reservation(s), ${schedule.conflicts.length} conflict(s)`);

  return {
    schema: LAB_DEMO_SCHEMA,
    ok: stages.every((stage) => stage.ok),
    directory,
    stages,
  };
}

/** Create a fresh demo directory and run the loop there. */
export async function runOfflineDemoIn(directory: string, subdirectory = "demo"): Promise<LabDemoReport> {
  const target = join(directory, subdirectory);
  await mkdir(target, { recursive: true });
  return runOfflineDemo(target);
}
