import { describe, expect, it } from "vitest";
import {
  createOptimizer,
  GridPolicy,
  KernelUCBPolicy,
  RandomPolicy,
  type OptimizationPolicyBase,
} from "../src/index.js";
import { objective, result } from "./helpers.js";

const policyNames = ["random", "grid", "kernel-ucb"] as const;

function builtIns(): OptimizationPolicyBase[] {
  return [new RandomPolicy({ seed: 2 }), new GridPolicy(), new KernelUCBPolicy({ seed: 2 })];
}

describe("shared policy contracts", () => {
  it.each(policyNames)("%s accepts empty history", (name) => {
    const proposal = createOptimizer(name, 4).propose(objective(), []);
    expect(proposal.proposal_id).toBeTruthy();
    expect(proposal.rationale).toBeTruthy();
    expect(Number.isFinite(proposal.parameters.x)).toBe(true);
  });

  it.each(policyNames)("%s rejects an invalid objective", (name) => {
    expect(() => createOptimizer(name).propose(objective({ max_experiments: 0 }), [])).toThrow(/max_experiments/);
  });

  it.each(policyNames)("%s rejects invalid history", (name) => {
    const malformed = { ...result("bad", { x: 0.5 }), raw_sha256: "not-a-hash" };
    expect(() => createOptimizer(name).propose(objective(), [malformed])).toThrow(/history\[0\]/);
  });

  it.each(policyNames)("%s clamps every proposal to finite bounds", (name) => {
    const target = objective({ bounds: { x: { min: -2, max: 3 } } });
    const policy = createOptimizer(name, 5);
    for (let index = 0; index < 4; index += 1) {
      const value = policy.propose(target, []).parameters.x!;
      expect(value).toBeGreaterThanOrEqual(-2);
      expect(value).toBeLessThanOrEqual(3);
    }
  });

  it.each(policyNames)("%s produces unique proposal ids", (name) => {
    const policy = createOptimizer(name, 5);
    const ids = Array.from({ length: 5 }, () => policy.propose(objective(), []).proposal_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("rejects history with missing, extra, or out-of-bounds parameters", () => {
    for (const policy of builtIns()) {
      expect(() => policy.propose(objective(), [result("missing", {})])).toThrow(/exactly match/);
      expect(() => policy.propose(objective(), [result("extra", { x: 0.5, y: 1 })])).toThrow(/exactly match/);
      expect(() => policy.propose(objective(), [result("outside", { x: 2 })])).toThrow(/outside bounds/);
    }
  });

  it("rejects duplicate experiment ids in history", () => {
    for (const policy of builtIns()) {
      const history = [result("same", { x: 0.2 }), result("same", { x: 0.8 })];
      expect(() => policy.propose(objective(), history)).toThrow(/duplicate experiment_id/);
    }
  });

  it("supports explicit proposal ids and rejects their reuse", () => {
    for (const policy of builtIns()) {
      expect(policy.propose(objective(), [], { proposal_id: "caller-1" }).proposal_id).toBe("caller-1");
      expect(() => policy.propose(objective(), [], { proposal_id: "caller-1" })).toThrow(/already been used/);
    }
  });
});

describe("createOptimizer", () => {
  it("constructs each built-in policy", () => {
    expect(createOptimizer("random")).toBeInstanceOf(RandomPolicy);
    expect(createOptimizer("grid")).toBeInstanceOf(GridPolicy);
    expect(createOptimizer("kernel-ucb")).toBeInstanceOf(KernelUCBPolicy);
  });

  it("forwards the seed to random policy generation", () => {
    const target = objective();
    const factoryProposal = createOptimizer("random", 123).propose(target, []);
    const directProposal = new RandomPolicy({ seed: 123 }).propose(target, []);
    expect(factoryProposal).toEqual(directProposal);
  });

  it("returns a supplied custom policy unchanged", () => {
    const custom: OptimizationPolicyBase = {
      propose: () => ({ proposal_id: "custom-1", parameters: { x: 0.25 }, rationale: "custom" }),
    };
    expect(createOptimizer(custom)).toBe(custom);
  });

  it("rejects unknown policies and invalid seeds", () => {
    expect(() => createOptimizer("unknown" as "random")).toThrow(/unknown optimization policy/);
    expect(() => createOptimizer("random", -1)).toThrow(/seed/);
    expect(() => createOptimizer("random", 1.5)).toThrow(/seed/);
  });
});
