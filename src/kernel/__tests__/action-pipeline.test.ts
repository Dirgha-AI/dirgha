/**
 * Offline conformance tests for the standalone governed-action adapter.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createModuleHost,
  type ActionContext,
  type ActionResult,
  type DirghaModule,
  type EvidenceReference,
  type ModuleDecision,
  type ModuleEvidence,
  type ModuleHost,
  type ModuleManifest,
} from "../../modules/index.js";
import { canonicalizeJcs, sha256Hex } from "../../safety/lokahi-crypto.js";
import {
  buildActionContext,
  computeActionDigest,
  executeGovernedAction,
  type ActionApproval,
} from "../action-pipeline.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;
const hosts: ModuleHost[] = [];

function makeManifest(name: string): ModuleManifest {
  return {
    name,
    version: "1.0.0",
    apiVersion: 1,
    capabilities: ["policy.evaluate"],
    decisionOwnership: ["policy.evaluate"],
    licenses: ["Apache-2.0"],
    platforms: ["test"],
    isolation: "in-process",
    resources: {
      maxRssMb: 32,
      startupBudgetMs: 1_000,
      decisionBudgetP95Ms: 10,
    },
    artifact: {
      digest: DIGEST,
      signatureRef: "test-signing-key",
    },
  };
}

function makeAction(overrides: Partial<ActionContext> = {}): ActionContext {
  return {
    schema: "dirgha.action-context/1",
    actionId: "act_test_001",
    argumentsDigest: DIGEST,
    timestamp: "2026-12-08T12:00:00Z",
    nonce: "test-nonce",
    principal: { id: "user_test", type: "human" },
    agent: { id: "agent_test", version: "2.1.7" },
    workspace: { id: "ws_test", profile: "enterprise" },
    session: { id: "ses_test", traceId: "test-trace" },
    tool: { id: "shell", version: "1.0.0" },
    target: {
      resource: "workspace:test",
      jurisdiction: "IN",
      dataClass: "internal",
    },
    effect: "write",
    reversibility: "reversible",
    policy: { pack: "test-policy/1", digest: DIGEST },
    approvals: [],
    ...overrides,
  };
}

function makeEvidence(type: string): EvidenceReference {
  return { type, digest: DIGEST, state: "present" };
}

function makeModule(
  decision: ModuleDecision["decision"],
  afterAction?: DirghaModule["afterAction"],
): DirghaModule {
  return {
    manifest: () => makeManifest("policy"),
    init: async () => ({ healthy: true }),
    beforeAction: async () => ({ decision }),
    ...(afterAction !== undefined ? { afterAction } : {}),
  };
}

async function makeHost(
  decision: ModuleDecision["decision"],
  afterAction?: DirghaModule["afterAction"],
): Promise<ModuleHost> {
  const host = createModuleHost({ modules: [makeModule(decision, afterAction)] });
  hosts.push(host);
  expect((await host.initialize()).ok).toBe(true);
  return host;
}

async function makeSequentialHost(
  decisions: readonly ModuleDecision["decision"][],
  afterAction?: DirghaModule["afterAction"],
): Promise<{ host: ModuleHost; beforeAction: ReturnType<typeof vi.fn> }> {
  let index = 0;
  const beforeAction = vi.fn(async (_context: ActionContext) => ({
    decision: decisions[Math.min(index++, decisions.length - 1)]!,
  }));
  const host = createModuleHost({
    modules: [{
      ...makeModule(decisions[0]!, afterAction),
      beforeAction,
    }],
  });
  hosts.push(host);
  expect((await host.initialize()).ok).toBe(true);
  return { host, beforeAction };
}

function makeApproval(action: ActionContext, expiresAt = "2100-01-01T00:00:00.000Z"): ActionApproval {
  return {
    actionDigest: computeActionDigest(action),
    expiresAt,
    approvalId: "approval_test_1",
  };
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
});

describe("executeGovernedAction decisions", () => {
  it("executes an ALLOW action exactly once and returns unsigned receipt inputs", async () => {
    const action = makeAction();
    const obligation = { type: "record", target: "audit-log" };
    const decisionEvidence = makeEvidence("policy.decision");
    const outcomeRef = makeEvidence("executor.outcome");
    const afterEvidence = makeEvidence("executor.attestation");
    const afterAction = vi.fn(async (): Promise<ModuleEvidence> => ({
      evidenceRefs: [afterEvidence],
      observations: [{ written: true }],
    }));
    const host = createModuleHost({
      modules: [{
        ...makeModule("ALLOW", afterAction),
        beforeAction: async () => ({
          decision: "ALLOW",
          obligations: [obligation],
          evidenceRefs: [decisionEvidence],
        }),
      }],
    });
    hosts.push(host);
    await host.initialize();
    const execute = vi.fn(async (): Promise<ActionResult> => ({
      status: "succeeded",
      outcomeRef,
    }));

    const result = await executeGovernedAction(action, host, execute);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(afterAction).toHaveBeenCalledTimes(1);
    expect(result.decision).toBe("ALLOW");
    expect(result.reason).toBe("MODULES_ALLOW");
    expect(result.outcome.status).toBe("succeeded");
    expect(result.afterAction?.ok).toBe(true);
    expect(result.receiptInputs).toMatchObject({
      actionId: action.actionId,
      actionDigest: computeActionDigest(action),
      decision: "ALLOW",
      reasonCode: "MODULES_ALLOW",
      policy: { id: action.policy.pack, digest: action.policy.digest },
      approvals: [],
      obligations: [obligation],
      evidenceRefs: [decisionEvidence, afterEvidence],
      outcomeRef,
    });
    expect(result.receiptInputs).not.toHaveProperty("signature");
    expect(result.receiptInputs).not.toHaveProperty("receiptId");
  });

  it("never executes or calls afterAction for DENY", async () => {
    const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
    const host = await makeHost("DENY", afterAction);
    const execute = vi.fn();

    const result = await executeGovernedAction(makeAction(), host, execute);

    expect(execute).not.toHaveBeenCalled();
    expect(afterAction).not.toHaveBeenCalled();
    expect(result.decision).toBe("DENY");
    expect(result.outcome.status).toBe("unknown");
    expect(result.afterAction).toBeNull();
  });

  it("never executes or calls afterAction for INDETERMINATE", async () => {
    const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
    const host = await makeHost("INDETERMINATE", afterAction);
    const execute = vi.fn();

    const result = await executeGovernedAction(makeAction(), host, execute);

    expect(execute).not.toHaveBeenCalled();
    expect(afterAction).not.toHaveBeenCalled();
    expect(result.decision).toBe("INDETERMINATE");
    expect(result.outcome.status).toBe("unknown");
    expect(result.afterAction).toBeNull();
  });

  it("refuses ESCALATE without approval", async () => {
    const host = await makeHost("ESCALATE");
    const execute = vi.fn();

    const result = await executeGovernedAction(makeAction(), host, execute);

    expect(execute).not.toHaveBeenCalled();
    expect(result.decision).toBe("ESCALATE");
    expect(result.reasonCode).toBe("APPROVAL_REQUIRED");
    expect(result.failures).toContainEqual(expect.objectContaining({ code: "APPROVAL_REQUIRED" }));
  });

  it("re-evaluates ESCALATE to ALLOW after approval and executes exactly once", async () => {
    const action = makeAction();
    const approval = makeApproval(action);
    const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
    const { host, beforeAction } = await makeSequentialHost(["ESCALATE", "ALLOW"], afterAction);
    const execute = vi.fn(async () => ({ content: "approved", isError: false }));

    const result = await executeGovernedAction(action, host, execute, approval);

    expect(beforeAction).toHaveBeenCalledTimes(2);
    const approvedContext = beforeAction.mock.calls[1]?.[0] as ActionContext;
    expect(approvedContext.approvals).toEqual([approval]);
    expect(Object.isFrozen(approvedContext)).toBe(true);
    expect(action.approvals).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(approvedContext);
    expect(afterAction).toHaveBeenCalledTimes(1);
    expect(result.decision).toBe("ALLOW");
    expect(result.reasonCode).toBe("MODULES_ALLOW");
    expect(result.outcome.status).toBe("succeeded");
    expect(result.receiptInputs?.decision).toBe("ALLOW");
    expect(result.receiptInputs?.approvals).toEqual([approval]);
  });

  it("refuses execution when approved re-evaluation remains ESCALATE", async () => {
    const action = makeAction();
    const approval = makeApproval(action);
    const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
    const { host, beforeAction } = await makeSequentialHost(["ESCALATE", "ESCALATE"], afterAction);
    const execute = vi.fn();

    const result = await executeGovernedAction(action, host, execute, approval);

    expect(beforeAction).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    expect(afterAction).not.toHaveBeenCalled();
    expect(result.decision).toBe("ESCALATE");
    expect(result.reasonCode).toBe("MODULES_ESCALATE");
    expect(result.receiptInputs?.decision).toBe("ESCALATE");
    expect(result.receiptInputs?.approvals).toEqual([approval]);
  });

  it("refuses execution when approved re-evaluation becomes DENY", async () => {
    const action = makeAction();
    const approval = makeApproval(action);
    const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
    const { host, beforeAction } = await makeSequentialHost(["ESCALATE", "DENY"], afterAction);
    const execute = vi.fn();

    const result = await executeGovernedAction(action, host, execute, approval);

    expect(beforeAction).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    expect(afterAction).not.toHaveBeenCalled();
    expect(result.decision).toBe("DENY");
    expect(result.reasonCode).toBe("MODULES_DENY");
    expect(result.receiptInputs?.decision).toBe("DENY");
    expect(result.receiptInputs?.approvals).toEqual([approval]);
  });

  it("refuses ESCALATE with an expired approval", async () => {
    const action = makeAction();
    const approval = makeApproval(action, "2000-01-01T00:00:00.000Z");
    const host = await makeHost("ESCALATE");
    const execute = vi.fn();

    const result = await executeGovernedAction(action, host, execute, approval);

    expect(execute).not.toHaveBeenCalled();
    expect(result.decision).toBe("ESCALATE");
    expect(result.reasonCode).toBe("APPROVAL_EXPIRED");
  });

  it("refuses ESCALATE when the approval digest belongs to another action", async () => {
    const action = makeAction();
    const approval = { ...makeApproval(action), actionDigest: OTHER_DIGEST };
    const host = await makeHost("ESCALATE");
    const execute = vi.fn();

    const result = await executeGovernedAction(action, host, execute, approval);

    expect(execute).not.toHaveBeenCalled();
    expect(result.decision).toBe("ESCALATE");
    expect(result.reasonCode).toBe("APPROVAL_DIGEST_MISMATCH");
  });
});

describe("executeGovernedAction execution and evidence", () => {
  it("normalizes a successful ToolResult and invokes afterAction once", async () => {
    const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
    const hostWithEvidence = createModuleHost({
      modules: [makeModule("ALLOW", afterAction)],
    });
    hosts.push(hostWithEvidence);
    await hostWithEvidence.initialize();
    const execute = vi.fn(async () => ({
      content: "ok",
      isError: false,
      value: { answer: 42 },
    }));

    const result = await executeGovernedAction(makeAction(), hostWithEvidence, execute);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(afterAction).toHaveBeenCalledTimes(1);
    expect(result.outcome).toMatchObject({
      status: "succeeded",
      content: "ok",
      value: { answer: 42 },
    });
  });

  it("normalizes a failed ToolResult and still invokes afterAction", async () => {
    const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
    const host = await makeHost("ALLOW", afterAction);
    const execute = vi.fn(async () => ({
      content: "permission denied",
      isError: true,
      error: {
        kind: "permission" as const,
        message: "permission denied",
        retryable: false,
        fatal_to_loop: false,
      },
    }));

    const result = await executeGovernedAction(makeAction(), host, execute);

    expect(afterAction).toHaveBeenCalledTimes(1);
    expect(result.decision).toBe("ALLOW");
    expect(result.outcome).toMatchObject({
      status: "failed",
      error: { code: "permission", message: "permission denied" },
    });
  });

  it("normalizes a timeout ToolResult and still invokes afterAction", async () => {
    const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
    const host = await makeHost("ALLOW", afterAction);
    const execute = vi.fn(async () => ({
      content: "tool timed out",
      isError: true,
      error: {
        kind: "timeout" as const,
        message: "tool timed out",
        retryable: false,
        fatal_to_loop: false,
      },
    }));

    const result = await executeGovernedAction(makeAction(), host, execute);

    expect(afterAction).toHaveBeenCalledTimes(1);
    expect(result.outcome).toMatchObject({
      status: "failed",
      error: { code: "timeout", message: "tool timed out" },
    });
  });

  it("captures a thrown execution error and invokes afterAction once", async () => {
    const afterAction = vi.fn(async () => ({ evidenceRefs: [] }));
    const host = await makeHost("ALLOW", afterAction);
    const execute = vi.fn(async () => {
      throw new Error("executor exploded");
    });

    const result = await executeGovernedAction(makeAction(), host, execute);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(afterAction).toHaveBeenCalledTimes(1);
    expect(result.decision).toBe("ALLOW");
    expect(result.outcome).toMatchObject({
      status: "failed",
      error: { code: "EXECUTION_THREW", message: "executor exploded" },
    });
    expect(result.failures).toContainEqual(expect.objectContaining({ code: "EXECUTION_THREW" }));
  });

  it("keeps afterAction evidence failures separate from a successful execution", async () => {
    const afterAction = vi.fn(async () => {
      throw new Error("evidence sink unavailable");
    });
    const host = await makeHost("ALLOW", afterAction);
    const execute = vi.fn(async () => ({ content: "ok", isError: false }));

    const result = await executeGovernedAction(makeAction(), host, execute);

    expect(result.decision).toBe("ALLOW");
    expect(result.outcome.status).toBe("succeeded");
    expect(result.failures).toEqual([]);
    expect(result.afterAction?.ok).toBe(false);
    expect(result.afterAction?.failures).toContainEqual(
      expect.objectContaining({ code: "MODULE_THREW", operation: "afterAction" }),
    );
  });
});

describe("action snapshots and digests", () => {
  it("builds a validated ActionContext with contract defaults", () => {
    const action = makeAction();
    const built = buildActionContext({
      actionId: action.actionId,
      argumentsDigest: action.argumentsDigest,
      nonce: action.nonce,
      principal: action.principal,
      agent: action.agent,
      workspace: action.workspace,
      session: action.session,
      tool: action.tool,
      target: action.target,
      effect: action.effect,
      reversibility: action.reversibility,
      policy: action.policy,
    });

    expect(built.schema).toBe("dirgha.action-context/1");
    expect(built.approvals).toEqual([]);
    expect(Number.isFinite(Date.parse(built.timestamp))).toBe(true);
    expect(Object.isFrozen(built)).toBe(true);
    expect(Object.isFrozen(built.target)).toBe(true);
  });

  it("binds the digest to the full action but not to its approval list", () => {
    const action = makeAction();
    const withApproval = makeAction({ approvals: [{ approvalId: "existing" }] });
    const changedTarget = makeAction({
      target: { ...action.target, resource: "workspace:other" },
    });

    expect(computeActionDigest(action)).toBe(computeActionDigest(withApproval));
    expect(computeActionDigest(action)).not.toBe(computeActionDigest(changedTarget));
  });

  it("uses Dirgha's shared JCS serializer and SHA-256 primitive", () => {
    const action = makeAction();
    const expected = `sha256:${sha256Hex(canonicalizeJcs({ ...action, approvals: [] }))}`;

    expect(computeActionDigest(action)).toBe(expected);
  });

  it("fails closed for values the shared JCS serializer would collapse", () => {
    const nonJsonObject = { ...makeAction(), extra: new Date("2026-12-08T12:00:00Z") };
    const nonFiniteNumber = { ...makeAction(), extra: Number.NaN };

    expect(() => computeActionDigest(nonJsonObject)).toThrow(/non-JSON object/);
    expect(() => computeActionDigest(nonFiniteNumber)).toThrow(/non-finite numbers/);
  });

  it("fails closed for cyclic action input", () => {
    const action = { ...makeAction() } as ActionContext & { extra?: unknown };
    action.extra = action;

    expect(() => computeActionDigest(action)).toThrow(/cycle/);
  });

  it("freezes a clone for execution without freezing or retaining caller objects", async () => {
    const action = makeAction();
    const host = await makeHost("ALLOW");
    const execute = vi.fn(async (context: Readonly<ActionContext>) => {
      expect(context).not.toBe(action);
      expect(Object.isFrozen(context)).toBe(true);
      expect(Object.isFrozen(context.target)).toBe(true);
      return { content: "ok", isError: false };
    });

    await executeGovernedAction(action, host, execute);

    expect(Object.isFrozen(action)).toBe(false);
    expect(Object.isFrozen(action.target)).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("fails closed for an invalid ActionContext before execution", async () => {
    const host = await makeHost("ALLOW");
    const execute = vi.fn();
    const invalid = { ...makeAction(), schema: "wrong-schema" } as unknown as ActionContext;

    const result = await executeGovernedAction(invalid, host, execute);

    expect(execute).not.toHaveBeenCalled();
    expect(result.decision).toBe("INDETERMINATE");
    expect(result.reasonCode).toBe("INVALID_ACTION_CONTEXT");
    expect(result.receiptInputs).toBeNull();
  });
});
