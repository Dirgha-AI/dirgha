/**
 * Offline unit tests for Savvy MCP tool intent classification.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { extractToolIntent } from "../lokahi-runtime.js";

const CWD = "/workspace/app";

function intent(name: string, input: Record<string, unknown> = {}) {
  return extractToolIntent({ id: name, name, input }, CWD);
}

describe("extractToolIntent: savvy_* MCP tools", () => {
  it.each(["savvy_observe", "savvy_decide", "savvy_plan"])(
    "classifies %s as read-only",
    (name) => {
      const result = intent(name, { scope: "screen" });
      expect(result.check).toEqual({ tool: name, action: "read", target: CWD });
      expect(result.isS2Critical).toBe(false);
    },
  );

  it("classifies savvy_stop as read-only so emergency stop never waits behind approval", () => {
    const result = intent("savvy_stop", { reason: "user abort" });
    expect(result.check).toEqual({ tool: "savvy_stop", action: "read", target: CWD });
    expect(result.isS2Critical).toBe(false);
  });

  it.each(["savvy_act", "savvy_replay"])(
    "classifies %s as exec",
    (name) => {
      const result = intent(name, { action: { kind: "click", text: "Open settings" } });
      expect(result.check.tool).toBe(name);
      expect(result.check.action).toBe("exec");
      expect(result.isS2Critical).toBe(false);
    },
  );

  it("extracts savvy exec targets from target, workflow_id, command, then JSON/cwd", () => {
    expect(intent("savvy_act", { target: "Open settings" }).check.target).toBe("Open settings");
    expect(intent("savvy_replay", { workflow_id: "wf-42" }).check.target).toBe("wf-42");
    expect(intent("savvy_act", { command: "click:ok" }).check.target).toBe("click:ok");
    expect(intent("savvy_act", { action: "click" }).check.target).toBe(
      JSON.stringify({ action: "click" }),
    );
    expect(intent("savvy_act", {}).check.target).toBe(CWD);
  });

  it("leaves non-savvy tools unchanged", () => {
    expect(intent("fs_read", { path: "README.md" }).check).toEqual({
      tool: "fs_read",
      action: "read",
      target: "README.md",
    });
    expect(intent("shell", { command: "echo hi" }).check).toEqual({
      tool: "shell",
      action: "exec",
      target: "echo hi",
    });

    const unknown = intent("some_other_mcp_tool", { target: "x" });
    expect(unknown.check.tool).toBe("some_other_mcp_tool");
    expect(unknown.check.action).toBe("exec");
    expect(unknown.check.target).toBe("x");
  });
});
