/**
 * Offline unit tests for Savvy sidecar intent classification (P0-1).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { extractToolIntent } from "../lokahi-runtime.js";
import { DefaultPermissionEngine } from "../../tools/permission.js";

const cwd = "/workspace/app";

function intent(name: string, input: unknown) {
  return extractToolIntent({ id: "t1", name, input }, cwd);
}

describe("extractToolIntent: savvy_* classification", () => {
  it("classifies savvy_observe as a non-critical read of cwd", () => {
    const res = intent("savvy_observe", { scope: "screen" });
    expect(res.check).toEqual({
      tool: "savvy_observe",
      action: "read",
      target: cwd,
    });
    expect(res.isS2Critical).toBe(false);
  });

  it("classifies savvy_plan, savvy_decide and savvy_stop as non-critical reads", () => {
    for (const name of ["savvy_plan", "savvy_decide", "savvy_stop"]) {
      const res = intent(name, { intent: "open the settings page" });
      expect(res.check.tool).toBe(name);
      expect(res.check.action).toBe("read");
      expect(res.check.target).toBe(cwd);
      expect(res.isS2Critical).toBe(false);
    }
  });

  it("classifies a destructive savvy_act as S2-critical exec with the action payload as target", () => {
    const res = intent("savvy_act", {
      action: { kind: "click", text: "Delete file" },
    });
    expect(res.check.action).toBe("exec");
    expect(res.check.target).toContain("Delete file");
    expect(res.isS2Critical).toBe(true);
  });

  it("classifies a benign savvy_act as non-critical exec", () => {
    const res = intent("savvy_act", {
      action: { kind: "click", text: "Open settings" },
    });
    expect(res.check.action).toBe("exec");
    expect(res.check.target).toContain("Open settings");
    expect(res.isS2Critical).toBe(false);
  });

  it("classifies savvy_replay as exec targeting the workflow id", () => {
    const res = intent("savvy_replay", { workflow_id: "wf_1" });
    expect(res.check.action).toBe("exec");
    expect(res.check.target).toBe("wf_1");
  });

  it("no longer routes savvy_observe through the exec fallback (no approval needed)", () => {
    const res = intent("savvy_observe", { scope: "screen" });
    const engine = new DefaultPermissionEngine(cwd);
    expect(engine.check(res.check)).toMatchObject({
      allowed: true,
      requiresApproval: false,
    });
    // Contrast: the exec fallback classification would have asked for approval.
    expect(
      engine.check({ tool: "savvy_observe", action: "exec", target: cwd })
        .requiresApproval,
    ).toBe(true);
  });
});
