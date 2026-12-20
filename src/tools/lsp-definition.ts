import { resolve } from "node:path";
import type { Tool } from "../tools/registry.js";
import type { ToolResult } from "../kernel/types.js";
import { getLspManager } from "../lsp/index.js";

function unavailableContent(
  filePath: string,
  reason: string,
  code: string,
): string {
  if (code === "no-server") {
    return `No language server available for ${filePath}. Install the appropriate LSP server (e.g. typescript-language-server, pyright, rust-analyzer). Use search_grep as a fallback for symbol lookup.`;
  }
  return `Language server unavailable for ${filePath}: ${reason}. Use search_grep as a fallback for symbol lookup.`;
}

export const lspGoToDefinitionTool: Tool = {
  name: "go_to_definition",
  description:
    "Navigate to the definition of a symbol at a given position using LSP. " +
    "Opt-in: requires language servers enabled in config or --lsp. " +
    "Supports TypeScript, JavaScript, and Python files by default.",
  inputSchema: {
    type: "object",
    properties: {
      filePath: {
        type: "string",
        description: "Absolute path to the source file",
      },
      line: { type: "number", description: "1-indexed line number" },
      character: { type: "number", description: "1-indexed character column" },
    },
    required: ["filePath", "line", "character"],
  },
  async execute(raw: unknown): Promise<ToolResult> {
    const input = raw as { filePath: string; line: number; character: number };
    const filePath = resolve(input.filePath);
    const lsp = getLspManager();

    const res = await lsp.getClientForFile(filePath);
    if (!res.ok) {
      return {
        content: unavailableContent(filePath, res.reason, res.code),
        data: { definitions: [], available: false, reason: res.reason },
        isError: false,
      };
    }

    try {
      const locations = await lsp.goToDefinition(
        filePath,
        input.line,
        input.character,
      );

      if (!locations.length) {
        return {
          content: `No definition found at ${filePath}:${input.line}:${input.character}`,
          data: { definitions: [] },
          isError: false,
        };
      }

      const formatted = locations.map(
        (loc) =>
          `${loc.uri}:${loc.range.start.line + 1}:${loc.range.start.character + 1}`,
      );

      return {
        content: `Found ${locations.length} definition(s):\n${formatted.join("\n")}`,
        data: { definitions: locations },
        isError: false,
      };
    } catch (err: unknown) {
      return {
        content: `LSP go_to_definition failed: ${err instanceof Error ? err.message : String(err)}`,
        data: { definitions: [], available: false },
        isError: true,
      };
    }
  },
};
