import { resolve } from "node:path";
import type { Tool } from "../tools/registry.js";
import type { ToolResult } from "../kernel/types.js";
import { getLspManager } from "../lsp/index.js";

interface CodeActionsInput {
  filePath: string;
  line: number;
  character: number;
  endLine?: number;
  endCharacter?: number;
}

export const lspCodeActionsTool: Tool = {
  name: "code_actions",
  description:
    "List language-server code actions (quick fixes / refactors) for a range. " +
    "Opt-in: requires language servers enabled in config or --lsp.",
  inputSchema: {
    type: "object",
    properties: {
      filePath: {
        type: "string",
        description: "Absolute path to the source file",
      },
      line: { type: "number", description: "1-indexed start line" },
      character: { type: "number", description: "1-indexed start column" },
      endLine: { type: "number", description: "Optional 1-indexed end line" },
      endCharacter: {
        type: "number",
        description: "Optional 1-indexed end column",
      },
    },
    required: ["filePath", "line", "character"],
  },
  async execute(raw: unknown): Promise<ToolResult> {
    const input = raw as CodeActionsInput;
    const filePath = resolve(input.filePath);
    const lsp = getLspManager();
    const res = await lsp.getClientForFile(filePath);
    if (!res.ok) {
      const content =
        res.code === "no-server"
          ? `No language server available for ${filePath}. Install the appropriate LSP server (e.g. typescript-language-server, pyright) or enable lsp in config.`
          : `Language server unavailable for ${filePath}: ${res.reason}.`;
      return {
        content,
        data: { actions: [], available: false, reason: res.reason },
        isError: false,
      };
    }
    try {
      const actions = await lsp.codeActions(
        filePath,
        input.line,
        input.character,
        input.endLine,
        input.endCharacter,
      );
      if (!actions.length) {
        return {
          content: `No code actions available at ${filePath}:${input.line}:${input.character}`,
          data: { actions: [] },
          isError: false,
        };
      }
      const lines = actions.map((action, index) => {
        const kind = action.kind ? ` (${action.kind})` : "";
        const preferred = action.isPreferred ? " [preferred]" : "";
        return `${index + 1}. ${action.title}${kind}${preferred}`;
      });
      return {
        content: `Found ${actions.length} code action(s):\n${lines.join("\n")}`,
        data: { actions },
        isError: false,
      };
    } catch (err: unknown) {
      return {
        content: `LSP code_actions failed: ${err instanceof Error ? err.message : String(err)}`,
        data: { actions: [], available: false },
        isError: true,
      };
    }
  },
};
