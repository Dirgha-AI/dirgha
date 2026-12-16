import { describe, expect, it } from "vitest";
import {
  executePlan,
  type ComputerUseAdapter,
} from "../adapter.js";
import { DryRunAdapter } from "../dryRunAdapter.js";
import {
  COMPUTER_USE_ENV,
  COMPUTER_USE_KILL_SWITCH_ENV,
  PlannerError,
  computePlanDigest,
  createComputerUsePolicy,
  planComputerUse,
  validatePlan,
  type ActionKind,
  type ApprovalToken,
  type ObserverSnapshot,
  type Plan,
  type PlannerGoal,
} from "../planner.js";

const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const FUTURE = "2026-12-16T12:01:00.000Z";
const PAST = "2026-12-16T11:59:59.000Z";

function snapshot(overrides: Partial<ObserverSnapshot> = {}): ObserverSnapshot {
  return {
    digest: `sha256:${"1".repeat(64)}`,
    targets: [
      {
        id: "save-button",
        digest: `sha256:${"a".repeat(64)}`,
        label: "Save",
        aliases: ["save"],
      },
      {
        id: "cancel-button",
        digest: `sha256:${"b".repeat(64)}`,
        label: "Cancel",
      },
    ],
    ...overrides,
  };
}

function clickPlan(): Plan {
  return planComputerUse({ action: "click", target: "Save" }, snapshot());
}

function approvalFor(plan: Plan, expiresAt = FUTURE): ApprovalToken {
  return {
    planDigest: plan.digest,
    expiresAt,
    approvedBy: "test-approver",
  };
}

function enabledPolicy(killSwitch?: () => boolean) {
  return createComputerUsePolicy({
    env: { [COMPUTER_USE_ENV]: "1" },
    now: () => NOW,
    ...(killSwitch ? { killSwitch } : {}),
  });
}

describe("computer-use planner", () => {
  it("builds a deterministic observe-then-click plan with complete step metadata", () => {
    const first = clickPlan();
    const second = clickPlan();

    expect(first).toEqual(second);
    expect(first.schema).toBe("dirgha.computer-use-plan/1");
    expect(first.steps.map((step) => step.action.kind)).toEqual(["observe", "click"]);
    expect(first.steps[0].requiresApproval).toBe(false);
    expect(first.steps[1].requiresApproval).toBe(true);
    expect(first.steps[1].target.digest).toBe(`sha256:${"a".repeat(64)}`);
    expect(first.steps[1].rationale).toMatch(/Click target "Save"/);
    expect(first.steps[1].risk).toBe("medium");
    expect(first.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("fails closed when the target is unknown", () => {
    try {
      planComputerUse({ action: "click", target: "Missing" }, snapshot());
      expect.unreachable("planner should reject an unknown target");
    } catch (error) {
      expect(error).toBeInstanceOf(PlannerError);
      expect((error as PlannerError).code).toBe("UNKNOWN_TARGET");
    }
  });

  it("fails closed when the target is ambiguous", () => {
    const ambiguous = snapshot({
      targets: [
        { id: "save-primary", digest: `sha256:${"a".repeat(64)}`, label: "Save" },
        { id: "save-secondary", digest: `sha256:${"b".repeat(64)}`, label: "Save" },
      ],
    });

    try {
      planComputerUse({ action: "click", target: "Save" }, ambiguous);
      expect.unreachable("planner should reject an ambiguous target");
    } catch (error) {
      expect(error).toBeInstanceOf(PlannerError);
      expect((error as PlannerError).code).toBe("AMBIGUOUS_TARGET");
    }
  });

  it("uses exact matching rather than guessing from partial labels", () => {
    expect(() => planComputerUse({ action: "click", target: "Sav" }, snapshot()))
      .toThrow(/unknown target/i);
  });

  it("normalizes goals to contract fields before digesting", () => {
    const goal = { action: "click", target: "Save" } as PlannerGoal & { extra?: unknown };
    goal.extra = goal;

    const plan = planComputerUse(goal, snapshot());

    expect(plan.goal).toEqual({ action: "click", target: "Save" });
    expect(() => validatePlan(plan)).not.toThrow();
  });

  const actionCases: Array<{ goal: PlannerGoal; kind: ActionKind; steps: number }> = [
    { goal: { action: "observe", target: "save" }, kind: "observe", steps: 1 },
    { goal: { action: "move", target: "save" }, kind: "move", steps: 2 },
    { goal: { action: "click", target: "save", button: "right" }, kind: "click", steps: 2 },
    { goal: { action: "type", target: "save", text: "hello" }, kind: "type", steps: 2 },
    { goal: { action: "key", target: "save", keys: ["CTRL", "S"] }, kind: "key", steps: 2 },
    { goal: { action: "scroll", target: "save", deltaX: 0, deltaY: 120 }, kind: "scroll", steps: 2 },
  ];

  it.each(actionCases)("plans the $kind action", ({ goal, kind, steps }) => {
    const plan = planComputerUse(goal, snapshot());
    expect(plan.steps).toHaveLength(steps);
    expect(plan.steps.at(-1)?.action.kind).toBe(kind);
  });

  it("rejects a tampered plan digest", () => {
    const plan = clickPlan();
    const tampered = {
      ...plan,
      goal: { ...plan.goal, target: "cancel-button" },
    };

    expect(() => validatePlan(tampered)).toThrow(/plan digest mismatch/i);
  });

  it("rejects a non-observe step that clears requiresApproval even with a recomputed digest", () => {
    const plan = clickPlan();
    const unsigned = {
      schema: plan.schema,
      goal: plan.goal,
      snapshotDigest: plan.snapshotDigest,
      steps: plan.steps.map((step, index) =>
        index === 1 ? { ...step, requiresApproval: false } : step),
    };
    const invalid = { ...unsigned, digest: computePlanDigest(unsigned) };

    expect(() => validatePlan(invalid)).toThrow(/non-observe steps must require approval/i);
  });
});

describe("computer-use policy", () => {
  it("denies non-observe steps by default", () => {
    const plan = clickPlan();
    const policy = createComputerUsePolicy({ env: {}, now: () => NOW });

    expect(policy.evaluate(plan, plan.steps[1])).toMatchObject({
      allowed: false,
      reason: "disabled",
    });
  });

  it("requires the exact DIRGHA_COMPUTER_USE=1 opt-in", () => {
    const plan = clickPlan();
    const policy = createComputerUsePolicy({
      env: { [COMPUTER_USE_ENV]: "true" },
      now: () => NOW,
    });

    expect(policy.evaluate(plan, plan.steps[1], approvalFor(plan))).toMatchObject({
      allowed: false,
      reason: "disabled",
    });
  });

  it("requires approval after opt-in", () => {
    const plan = clickPlan();

    expect(enabledPolicy().evaluate(plan, plan.steps[1])).toMatchObject({
      allowed: false,
      reason: "approval_required",
    });
  });

  it("rejects a stale approval", () => {
    const plan = clickPlan();

    expect(enabledPolicy().evaluate(plan, plan.steps[1], approvalFor(plan, PAST))).toMatchObject({
      allowed: false,
      reason: "approval_expired",
    });
  });

  it("rejects an approval bound to another plan digest", () => {
    const plan = clickPlan();
    const otherPlan = planComputerUse({ action: "click", target: "Cancel" }, snapshot());

    expect(enabledPolicy().evaluate(plan, plan.steps[1], approvalFor(otherPlan))).toMatchObject({
      allowed: false,
      reason: "approval_digest_mismatch",
    });
  });

  it("rejects malformed approval expiry", () => {
    const plan = clickPlan();

    expect(enabledPolicy().evaluate(plan, plan.steps[1], approvalFor(plan, "not-a-date")))
      .toMatchObject({ allowed: false, reason: "approval_malformed" });
  });

  it("rejects timezone-naive approval expiry", () => {
    const plan = clickPlan();

    expect(enabledPolicy().evaluate(plan, plan.steps[1], approvalFor(plan, "2026-12-16T12:01:00")))
      .toMatchObject({ allowed: false, reason: "approval_malformed" });
  });

  it("fails closed when the approval clock is non-finite", () => {
    const plan = clickPlan();
    const policy = createComputerUsePolicy({
      env: { [COMPUTER_USE_ENV]: "1" },
      now: () => Number.NaN,
    });

    expect(policy.evaluate(plan, plan.steps[1], approvalFor(plan))).toMatchObject({
      allowed: false,
      reason: "clock_unavailable",
    });
  });

  it("honors the environment kill switch before actuation", () => {
    const plan = clickPlan();
    const policy = createComputerUsePolicy({
      env: {
        [COMPUTER_USE_ENV]: "1",
        [COMPUTER_USE_KILL_SWITCH_ENV]: "1",
      },
      now: () => NOW,
    });

    expect(policy.evaluate(plan, plan.steps[1], approvalFor(plan))).toMatchObject({
      allowed: false,
      reason: "kill_switch",
    });
  });

  it("checks the injected kill switch on every non-observe evaluation", () => {
    const plan = clickPlan();
    let killed = false;
    let checks = 0;
    const policy = enabledPolicy(() => {
      checks += 1;
      return killed;
    });

    expect(policy.evaluate(plan, plan.steps[1], approvalFor(plan)).allowed).toBe(true);
    killed = true;
    expect(policy.evaluate(plan, plan.steps[1], approvalFor(plan))).toMatchObject({
      allowed: false,
      reason: "kill_switch",
    });
    expect(checks).toBe(2);
  });

  it("fails closed when the kill-switch check throws", () => {
    const plan = clickPlan();
    const policy = enabledPolicy(() => {
      throw new Error("switch unavailable");
    });

    expect(policy.evaluate(plan, plan.steps[1], approvalFor(plan))).toMatchObject({
      allowed: false,
      reason: "kill_switch_unavailable",
    });
  });

  it("allows observe without actuation opt-in or approval", () => {
    const plan = clickPlan();
    const policy = createComputerUsePolicy({ env: {}, now: () => NOW });

    expect(policy.evaluate(plan, plan.steps[0])).toEqual({
      allowed: true,
      reason: "observe_allowed",
    });
  });

  it("rejects a step that is not part of the approved plan", () => {
    const plan = clickPlan();
    const otherPlan = planComputerUse({ action: "click", target: "Cancel" }, snapshot());

    expect(enabledPolicy().evaluate(plan, otherPlan.steps[1], approvalFor(plan))).toMatchObject({
      allowed: false,
      reason: "invalid_step",
    });
  });
});

describe("computer-use dry-run execution", () => {
  it("records a fully approved plan and returns only simulated results", async () => {
    const plan = clickPlan();
    const adapter = new DryRunAdapter();

    const report = await executePlan(plan, adapter, {
      policy: enabledPolicy(),
      approvalToken: approvalFor(plan),
    });

    expect(report.completed).toBe(true);
    expect(report.steps.map((entry) => entry.decision.reason)).toEqual([
      "observe_allowed",
      "approved",
    ]);
    expect(report.steps.every((entry) => entry.result?.status === "simulated")).toBe(true);
    expect(adapter.executions).toHaveLength(2);
    expect(adapter.executions[0].approvalPlanDigest).toBeNull();
    expect(adapter.executions[1].approvalPlanDigest).toBe(plan.digest);
    expect(adapter.executions[1].step.target.digest).toBe(`sha256:${"a".repeat(64)}`);
  });

  it("stops at the first default-denied step without invoking the adapter for it", async () => {
    const plan = clickPlan();
    const adapter = new DryRunAdapter();

    const report = await executePlan(plan, adapter, {
      policy: createComputerUsePolicy({ env: {}, now: () => NOW }),
      approvalToken: approvalFor(plan),
    });

    expect(report.completed).toBe(false);
    expect(report.steps).toHaveLength(2);
    expect(report.steps[1].decision).toMatchObject({ allowed: false, reason: "disabled" });
    expect(adapter.executions).toHaveLength(1);
    expect(adapter.executedSteps[0].action.kind).toBe("observe");
  });

  it("does not invoke the adapter for a non-observe step when the kill switch is engaged", async () => {
    const plan = clickPlan();
    const adapter = new DryRunAdapter();

    const report = await executePlan(plan, adapter, {
      policy: enabledPolicy(() => true),
      approvalToken: approvalFor(plan),
    });

    expect(report.completed).toBe(false);
    expect(report.steps[1].decision).toMatchObject({ allowed: false, reason: "kill_switch" });
    expect(adapter.executions).toHaveLength(1);
  });

  it("does not invoke the adapter for a non-observe step with stale approval", async () => {
    const plan = clickPlan();
    const adapter = new DryRunAdapter();

    const report = await executePlan(plan, adapter, {
      policy: enabledPolicy(),
      approvalToken: approvalFor(plan, PAST),
    });

    expect(report.completed).toBe(false);
    expect(report.steps[1].decision).toMatchObject({ allowed: false, reason: "approval_expired" });
    expect(adapter.executions).toHaveLength(1);
  });

  it("marks direct dry-run adapter calls as simulated", async () => {
    const plan = clickPlan();
    const adapter = new DryRunAdapter();

    const result = await adapter.execute(plan.steps[1], approvalFor(plan));

    expect(result).toMatchObject({
      stepId: plan.steps[1].id,
      status: "simulated",
      simulated: true,
    });
    expect(adapter.executions[0].approvalPlanDigest).toBe(plan.digest);
  });

  it("stops when an adapter reports failure", async () => {
    const plan = clickPlan();
    const adapter: ComputerUseAdapter = {
      name: "test-failure",
      execute: async (step) => ({
        stepId: step.id,
        status: "failed",
        simulated: false,
        content: "failure",
        error: { code: "TEST_FAILURE", message: "expected test failure" },
      }),
    };

    const report = await executePlan(plan, adapter, {
      policy: enabledPolicy(),
      approvalToken: approvalFor(plan),
    });

    expect(report.completed).toBe(false);
    expect(report.steps.at(-1)?.result?.status).toBe("failed");
  });
});
