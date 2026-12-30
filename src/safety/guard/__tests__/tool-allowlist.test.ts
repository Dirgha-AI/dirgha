import { describe, expect, it } from "vitest";
import {
  DEFAULT_GUARD_TOOL_ALLOWLIST,
  GUARD_UNKNOWN_TOOL_RULE,
  isAllowedGuardTool,
} from "../tool-allowlist.js";

describe("Guard tool allowlist", () => {
  it("exposes the frozen synthetic rule id for unknown tools", () => {
    expect(GUARD_UNKNOWN_TOOL_RULE).toBe("guard.unknown_tool");
  });

  it("lists unique, non-blank tool names", () => {
    expect(DEFAULT_GUARD_TOOL_ALLOWLIST.length).toBeGreaterThan(0);
    expect(new Set(DEFAULT_GUARD_TOOL_ALLOWLIST).size).toBe(DEFAULT_GUARD_TOOL_ALLOWLIST.length);
    for (const tool of DEFAULT_GUARD_TOOL_ALLOWLIST) {
      expect(tool.trim(), tool).toBe(tool);
      expect(tool.length, tool).toBeGreaterThan(0);
    }
  });

  it("allows every shipped tool, trimming surrounding whitespace", () => {
    for (const tool of DEFAULT_GUARD_TOOL_ALLOWLIST) {
      expect(isAllowedGuardTool(tool), tool).toBe(true);
      expect(isAllowedGuardTool(`  ${tool}  `), tool).toBe(true);
    }
  });

  it("denies unknown tools, blank names and non-strings by default", () => {
    expect(isAllowedGuardTool("unknown_tool")).toBe(false);
    expect(isAllowedGuardTool("")).toBe(false);
    expect(isAllowedGuardTool("   ")).toBe(false);
    expect(isAllowedGuardTool(null)).toBe(false);
    expect(isAllowedGuardTool(undefined)).toBe(false);
    expect(isAllowedGuardTool(42)).toBe(false);
    expect(isAllowedGuardTool({ tool: "shell" })).toBe(false);
  });

  it("honours a caller-supplied allowlist instead of the default", () => {
    expect(isAllowedGuardTool("shell", ["shell", "fs_read"])).toBe(true);
    expect(isAllowedGuardTool("fs_read", ["shell"])).toBe(false);
    expect(isAllowedGuardTool("anything", [])).toBe(false);
  });
});
