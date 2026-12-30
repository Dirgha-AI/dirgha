import { describe, expect, it } from "vitest";
import { buildMaskedCallInputs } from "../call-inputs.js";
import type { GuardCall } from "../types.js";

const CALL: GuardCall = {
  id: "call-1",
  tool: "shell",
  action: "exec",
  target: "rm -rf build",
  actor: "agent-1",
  inputs: { command: "echo Bearer secret-token", apiKey: "plain-key" },
  metadata: { surface: "cli" },
};

describe("buildMaskedCallInputs", () => {
  it("keeps the canonical call fields and masks the inputs", () => {
    const { inputs, masking } = buildMaskedCallInputs(CALL, {});
    expect(inputs.tool).toBe("shell");
    expect(inputs.action).toBe("exec");
    expect(inputs.target).toBe("rm -rf build");
    expect(inputs.actor).toBe("agent-1");
    expect(inputs.metadata).toEqual({ surface: "cli" });
    expect(inputs.input).toEqual({ apiKey: "[MASKED]", command: "echo Bearer [MASKED]" });
    expect(masking.applied).toBe(true);
    expect(masking.redactions).toBeGreaterThanOrEqual(2);
  });

  it("omits optional fields that the call does not carry", () => {
    const minimal: GuardCall = { tool: "fs_read", action: "read", target: "/tmp/a" };
    const { inputs, masking } = buildMaskedCallInputs(minimal, {});
    expect(inputs).toEqual({ tool: "fs_read", action: "read", target: "/tmp/a" });
    expect(masking).toEqual({ applied: false, redactions: 0 });
  });

  it("folds the s2_critical flag into metadata when supplied", () => {
    const { inputs } = buildMaskedCallInputs(CALL, {}, true);
    expect(inputs.metadata).toEqual({ s2_critical: true, surface: "cli" });

    const withoutMetadata: GuardCall = { tool: "fs_read", action: "read", target: "/tmp/a" };
    const flagged = buildMaskedCallInputs(withoutMetadata, {}, false);
    expect(flagged.inputs.metadata).toEqual({ s2_critical: false });
  });

  it("stringifies missing call fields instead of dropping them", () => {
    const sparse = { tool: undefined, action: 42, target: null } as unknown as GuardCall;
    const { inputs } = buildMaskedCallInputs(sparse, {});
    expect(inputs).toEqual({ tool: "", action: "42", target: "" });
  });

  it("honours extra mask key patterns", () => {
    const { inputs, masking } = buildMaskedCallInputs(CALL, { maskKeys: ["surface"] });
    expect(inputs.metadata).toEqual({ surface: "[MASKED]" });
    expect(masking.applied).toBe(true);
  });
});
