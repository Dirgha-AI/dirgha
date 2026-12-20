/** Offline, hardware-free tests for the Dirgha Lab module. */

import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createModuleHost } from "../../host.js";
import {
  LAB_CAMPAIGN_BUNDLE_SCHEMA,
  LAB_CAMPAIGN_MANIFEST_SCHEMA,
  LAB_CAMPAIGN_RECEIPT_SCHEMA,
  LAB_OUTCOME_EVIDENCE_TYPE,
  createLabModule,
  type LabModuleOptions,
} from "../index.js";
import type { ActionContext, EvidenceBundle } from "../../contracts.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const PROTOCOL_SHA256 = "b".repeat(64);

function action(overrides: Partial<ActionContext> = {}): ActionContext {
  return {
    schema: "dirgha.action-context/1",
    actionId: "act_lab_1",
    argumentsDigest: DIGEST,
    arguments: {},
    timestamp: "2026-12-15T00:00:00Z",
    nonce: "lab-nonce",
    principal: { id: "agent:lab", type: "workload" },
    agent: { id: "agent_1", version: "0.1.0" },
    workspace: { id: "ws_1" },
    session: { id: "ses_1", traceId: "trace-1" },
    tool: { id: "lab.execute", version: "0.1.0" },
    target: { resource: "workcell:cell-1", jurisdiction: "IN", dataClass: "internal" },
    effect: "physical",
    reversibility: "irreversible",
    policy: { pack: "lab-policy/1", digest: DIGEST },
    approvals: [{ approval_id: "approval-1" }],
    ...overrides,
  };
}

function executeArgs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    workcell_id: "cell-1",
    protocol_sha256: PROTOCOL_SHA256,
    instrument_id: "reader-1",
    sample_ids: ["sample-1"],
    approval_ref: "approval-1",
    ...overrides,
  };
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonical(value), "utf8").digest("hex");
}

function campaignBundle(): EvidenceBundle & Record<string, unknown> {
  const manifest = {
    schema: LAB_CAMPAIGN_MANIFEST_SCHEMA,
    campaign_id: "campaign-1",
    protocol: { protocol_id: "assay-1", version: "1.0.0", sha256: PROTOCOL_SHA256 },
    workcell_id: "cell-1",
    created_at: "2026-12-15T00:00:00Z",
    agent: "dirgha-lab",
    provenance: "simulated",
  };
  const manifestHash = hash(manifest);
  const firstBody = {
    seq: 0,
    ts: "2026-12-15T00:00:01Z",
    type: "campaign_started",
    payload: { workcell_id: "cell-1" },
    prev_hash: manifestHash,
  };
  const first = { ...firstBody, hash: hash(firstBody) };
  const secondBody = {
    seq: 1,
    ts: "2026-12-15T00:00:02Z",
    type: "campaign_completed",
    payload: { status: "succeeded" },
    prev_hash: first.hash,
  };
  const second = { ...secondBody, hash: hash(secondBody) };
  return {
    schema: LAB_CAMPAIGN_BUNDLE_SCHEMA,
    actionId: "act_lab_1",
    evidenceRefs: [{ type: LAB_OUTCOME_EVIDENCE_TYPE, state: "present" }],
    manifest,
    events: [first, second],
    receipt: {
      schema: LAB_CAMPAIGN_RECEIPT_SCHEMA,
      campaign_id: "campaign-1",
      manifest_sha256: manifestHash,
      head_hash: second.hash,
      last_seq: 1,
      scheme: "unsigned-dev",
      signature: null,
      issued_at: "2026-12-15T00:00:03Z",
    },
    artifacts: [{ sha256: PROTOCOL_SHA256 }],
  };
}

describe("Lab module lifecycle", () => {
  it("declares the required manifest and has healthy lifecycle hooks", async () => {
    const module = createLabModule();
    expect(module.manifest()).toMatchObject({
      name: "lab",
      version: "0.1.0",
      apiVersion: 1,
      capabilities: ["lab.protocol.validate", "lab.action.physical", "lab.evidence.verify"],
      decisionOwnership: ["lab.physical-policy"],
      isolation: "sidecar",
    });
    const host = createModuleHost({ modules: [module] });
    expect((await host.initialize()).ok).toBe(true);
    expect((await host.health()).healthy).toBe(true);
    expect((await host.shutdown()).ok).toBe(true);
  });
});

describe("Lab beforeAction policy", () => {
  it.each(["lab.stop", "lab.estop"])("always allows %s, including sensitive physical contexts", async (toolId) => {
    const module = createLabModule();
    const result = await module.beforeAction!(action({
      tool: { id: toolId, version: "0.1.0" },
      target: { resource: "workcell:cell-1", jurisdiction: "IN", dataClass: "clinical" },
      arguments: null,
      approvals: [],
    }));
    expect(result).toMatchObject({ decision: "ALLOW", reasonCode: "LAB_SAFETY_STOP_ALLOWED" });
  });

  it.each(["personal", "clinical"])("denies %s data", async (dataClass) => {
    const result = await createLabModule().beforeAction!(action({
      target: { resource: "records", jurisdiction: "IN", dataClass },
    }));
    expect(result).toMatchObject({ decision: "DENY", reasonCode: "LAB_SENSITIVE_DATA_DENIED" });
  });

  it.each(["lab.read", "lab.simulate"])("requires a non-empty workcell_id for %s", async (toolId) => {
    const module = createLabModule();
    for (const args of [undefined, null, [], {}, { workcell_id: "" }, { workcell_id: 1 }]) {
      const result = await module.beforeAction!(action({
        tool: { id: toolId, version: "0.1.0" },
        effect: "read",
        arguments: args,
      }));
      expect(result).toMatchObject({ decision: "DENY", reasonCode: "LAB_WORKCELL_REQUIRED" });
    }
    const allowed = await module.beforeAction!(action({
      tool: { id: toolId, version: "0.1.0" },
      effect: "read",
      arguments: { workcell_id: "cell-1" },
    }));
    expect(allowed.decision).toBe("ALLOW");
  });

  it.each([
    ["protocol_sha256", undefined],
    ["protocol_sha256", "abc"],
    ["protocol_sha256", "A".repeat(64)],
    ["instrument_id", ""],
    ["sample_ids", []],
    ["sample_ids", ["sample-1", ""]],
    ["sample_ids", "sample-1"],
    ["approval_ref", " "],
  ])("denies lab.execute with invalid %s", async (key, value) => {
    const args = executeArgs();
    if (value === undefined) delete args[key];
    else args[key] = value;
    const result = await createLabModule().beforeAction!(action({ arguments: args }));
    expect(result.decision).toBe("DENY");
  });

  it("denies malformed lab.execute arguments instead of raising", async () => {
    for (const args of [undefined, null, [], "args"]) {
      const result = await createLabModule().beforeAction!(action({ arguments: args }));
      expect(result).toMatchObject({ decision: "DENY", reasonCode: "LAB_PROTOCOL_SHA256_REQUIRED" });
    }
  });

  it("escalates a fully specified execution with no approvals", async () => {
    const result = await createLabModule().beforeAction!(action({
      arguments: executeArgs(),
      approvals: [],
    }));
    expect(result).toMatchObject({ decision: "ESCALATE", reasonCode: "LAB_APPROVAL_REQUIRED" });
  });

  it("denies missing approval metadata even when the approvals array is empty", async () => {
    const args = executeArgs();
    delete args.approval_ref;
    const result = await createLabModule().beforeAction!(action({ arguments: args, approvals: [] }));
    expect(result).toMatchObject({ decision: "DENY", reasonCode: "LAB_APPROVAL_REF_REQUIRED" });
  });

  it("allows fully specified, approved, irreversible execution", async () => {
    const result = await createLabModule().beforeAction!(action({ arguments: executeArgs() }));
    expect(result).toMatchObject({ decision: "ALLOW", reasonCode: "LAB_EXECUTION_APPROVED" });
  });

  it("denies reversible physical effects", async () => {
    const result = await createLabModule().beforeAction!(action({
      arguments: executeArgs(),
      reversibility: "reversible",
    }));
    expect(result).toMatchObject({ decision: "DENY", reasonCode: "LAB_PHYSICAL_METADATA_UNSAFE" });
  });

  it.each([
    { risk: "low" },
    { risk: "unknown" },
    { reversible: true },
    { reversibility: "unknown" },
    { physical: { risk: "critical", reversible: true } },
  ])("denies low or unknown physical metadata %j", async (metadata) => {
    const result = await createLabModule().beforeAction!(action({
      arguments: executeArgs(metadata),
    }));
    expect(result).toMatchObject({ decision: "DENY", reasonCode: "LAB_PHYSICAL_METADATA_UNSAFE" });
  });

  it("denies unknown lab tools but abstains for non-lab non-physical tools", async () => {
    const module = createLabModule();
    expect(await module.beforeAction!(action({ tool: { id: "lab.unknown", version: "1" } })))
      .toMatchObject({ decision: "DENY", reasonCode: "LAB_UNKNOWN_TOOL_DENIED" });
    expect(await module.beforeAction!(action({
      tool: { id: "files.read", version: "1" },
      effect: "read",
    }))).toMatchObject({ decision: "ALLOW", reasonCode: "LAB_NOT_APPLICABLE" });
  });

  it("denies non-lab physical tools even with safe-looking metadata", async () => {
    const result = await createLabModule().beforeAction!(action({
      tool: { id: "robot.move", version: "1" },
      arguments: { risk: "high", reversible: false },
    }));
    expect(result).toMatchObject({ decision: "DENY", reasonCode: "LAB_NON_LAB_PHYSICAL_DENIED" });
  });
});

describe("Lab afterAction evidence", () => {
  it.each([
    ["succeeded", "present"],
    ["failed", "invalid"],
    ["unknown", "missing"],
  ] as const)("records lab.outcome for %s results", async (status, state) => {
    const result = await createLabModule().afterAction!(action(), { status });
    expect(result.reasonCode).toBe("LAB_OUTCOME_RECORDED");
    expect(result.evidenceRefs).toEqual([{ type: LAB_OUTCOME_EVIDENCE_TYPE, state }]);
  });

  it("preserves a supplied outcome reference", async () => {
    const outcomeRef = { type: "instrument.outcome", digest: DIGEST, state: "present" as const };
    const result = await createLabModule().afterAction!(action(), { status: "succeeded", outcomeRef });
    expect(result.evidenceRefs).toEqual([
      { type: LAB_OUTCOME_EVIDENCE_TYPE, state: "present" },
      outcomeRef,
    ]);
  });

  it("fails closed on a malformed outcome reference without raising", async () => {
    const result = await createLabModule().afterAction!(action(), {
      status: "succeeded",
      outcomeRef: { type: "" },
    });
    expect(result.reasonCode).toBe("LAB_OUTCOME_REF_INVALID");
    expect(result.evidenceRefs).toEqual([{ type: LAB_OUTCOME_EVIDENCE_TYPE, state: "invalid" }]);
  });
});

describe("Lab campaign evidence verification", () => {
  it("rejects unsigned-dev evidence by default", async () => {
    const result = await createLabModule().verifyEvidence!(campaignBundle());
    expect(result).toMatchObject({ valid: false, reasonCode: "LAB_UNSIGNED_EVIDENCE_REJECTED" });
  });

  it("verifies schema, campaign, sequence, and the SHA-256 hash chain with explicit unsigned opt-in", async () => {
    const result = await createLabModule({ allowUnsigned: true }).verifyEvidence!(campaignBundle());
    expect(result.valid).toBe(true);
    expect(result.reasonCode).toBe("LAB_EVIDENCE_VERIFIED");
    expect(result.checks).toContainEqual({ check: "event_hash_chain", passed: true });
  });

  it("rejects a wrong bundle schema", async () => {
    const result = await createLabModule({ allowUnsigned: true }).verifyEvidence!({ ...campaignBundle(), schema: "other/1" });
    expect(result).toMatchObject({ valid: false, reasonCode: "LAB_BUNDLE_SCHEMA_INVALID" });
  });

  it("rejects manifest/receipt campaign mismatches", async () => {
    const bundle = campaignBundle();
    (bundle.receipt as Record<string, unknown>).campaign_id = "campaign-2";
    expect(await createLabModule({ allowUnsigned: true }).verifyEvidence!(bundle))
      .toMatchObject({ valid: false, reasonCode: "LAB_CAMPAIGN_MISMATCH" });
  });

  it("rejects missing, duplicated, and out-of-order event sequences", async () => {
    for (const seq of [2, 0, -1]) {
      const bundle = campaignBundle();
      (bundle.events[1] as Record<string, unknown>).seq = seq;
      expect(await createLabModule({ allowUnsigned: true }).verifyEvidence!(bundle))
        .toMatchObject({ valid: false, reasonCode: "LAB_EVENT_CHAIN_INVALID" });
    }
  });

  it("rejects a tampered previous-hash link", async () => {
    const bundle = campaignBundle();
    (bundle.events[1] as Record<string, unknown>).prev_hash = "0".repeat(64);
    expect(await createLabModule({ allowUnsigned: true }).verifyEvidence!(bundle))
      .toMatchObject({ valid: false, reasonCode: "LAB_EVENT_CHAIN_INVALID" });
  });

  it("rejects a tampered event payload", async () => {
    const bundle = campaignBundle();
    ((bundle.events[0] as Record<string, unknown>).payload as Record<string, unknown>).workcell_id = "cell-2";
    expect(await createLabModule({ allowUnsigned: true }).verifyEvidence!(bundle))
      .toMatchObject({ valid: false, reasonCode: "LAB_EVENT_HASH_MISMATCH" });
  });

  it("rejects manifest and receipt-chain tampering", async () => {
    const manifestTamper = campaignBundle();
    (manifestTamper.manifest as Record<string, unknown>).agent = "someone-else";
    expect(await createLabModule({ allowUnsigned: true }).verifyEvidence!(manifestTamper))
      .toMatchObject({ valid: false, reasonCode: "LAB_MANIFEST_HASH_MISMATCH" });

    const receiptTamper = campaignBundle();
    (receiptTamper.receipt as Record<string, unknown>).head_hash = "0".repeat(64);
    expect(await createLabModule({ allowUnsigned: true }).verifyEvidence!(receiptTamper))
      .toMatchObject({ valid: false, reasonCode: "LAB_RECEIPT_CHAIN_MISMATCH" });
  });

  it("never raises on malformed or cyclic evidence", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const bundle of [null, undefined, [], {}, { schema: LAB_CAMPAIGN_BUNDLE_SCHEMA }, cyclic]) {
      const result = await createLabModule({ allowUnsigned: true }).verifyEvidence!(bundle as unknown as EvidenceBundle);
      expect(result.valid).toBe(false);
    }
  });

  it("uses a supplied verifier callback and forwards its abort signal", async () => {
    const controller = new AbortController();
    const verifyBundle = vi.fn(async () => true);
    const module = createLabModule({ verifyBundle });
    const result = await module.verifyEvidence!(
      campaignBundle(),
      { signal: controller.signal, timeoutMs: 100 },
    );
    expect(result).toMatchObject({ valid: true, reasonCode: "LAB_CALLBACK_VERIFIED" });
    expect(verifyBundle).toHaveBeenCalledWith(expect.any(Object), controller.signal);
  });

  it("fails closed when the verifier callback rejects, throws, or returns a non-boolean", async () => {
    const verifiers: LabModuleOptions["verifyBundle"][] = [
      () => false,
      () => { throw new Error("verifier unavailable"); },
      () => "yes" as unknown as boolean,
    ];
    const reasons = ["LAB_CALLBACK_REJECTED", "LAB_CALLBACK_FAILED", "LAB_CALLBACK_INVALID"];
    for (let index = 0; index < verifiers.length; index += 1) {
      const result = await createLabModule({ verifyBundle: verifiers[index] }).verifyEvidence!(campaignBundle());
      expect(result).toMatchObject({ valid: false, reasonCode: reasons[index] });
    }
  });
});
