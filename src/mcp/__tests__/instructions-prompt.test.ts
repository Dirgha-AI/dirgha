/**
 * M-10: MCP server instructions are injected into the system prompt.
 */

import { describe, expect, it } from "vitest";
import {
  composeSystemPrompt,
  formatMcpInstructionsSection,
} from "../../context/primer.js";

describe("MCP server instructions in the system prompt (M-10)", () => {
  it("formats a section with every server's instructions, sorted by server name", () => {
    const section = formatMcpInstructionsSection({
      zebra: "Use z_search first.",
      alpha: "Call alpha_list before any writes.",
    });
    expect(section).toContain("<mcp_server_instructions>");
    expect(section).toContain("</mcp_server_instructions>");
    expect(section.indexOf("## alpha")).toBeLessThan(section.indexOf("## zebra"));
    expect(section).toContain("Call alpha_list before any writes.");
    expect(section).toContain("Use z_search first.");
  });

  it("drops empty instructions and returns an empty string when none exist", () => {
    expect(formatMcpInstructionsSection({})).toBe("");
    expect(formatMcpInstructionsSection({ blank: "   " })).toBe("");
  });

  it("includes the MCP section in the composed system prompt", () => {
    const prompt = composeSystemPrompt({
      modePreamble: "You are in ACT mode.",
      mcpInstructions: { docs: "Read the docs tool index before searching." },
    });
    expect(prompt).toContain("<mcp_server_instructions>");
    expect(prompt).toContain("## docs");
    expect(prompt).toContain("Read the docs tool index before searching.");
  });

  it("leaves the prompt unchanged when there are no server instructions", () => {
    const withNone = composeSystemPrompt({
      modePreamble: "You are in ACT mode.",
      mcpInstructions: {},
    });
    const bare = composeSystemPrompt({ modePreamble: "You are in ACT mode." });
    expect(withNone).toBe(bare);
    expect(withNone).not.toContain("<mcp_server_instructions>");
  });
});
