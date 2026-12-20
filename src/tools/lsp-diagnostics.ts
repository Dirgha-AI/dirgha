import { resolve } from "node:path";
import type { Tool } from "../tools/registry.js";
import type { ToolResult } from "../kernel/types.js";
import { getLspManager } from "../lsp/index.js";

interface LspDiagnosticsInput {
  filePath?: string;
  filePaths?: string[];
  text?: string;
}

export const lspDiagnosticsTool: Tool = {
  name: "lsp_diagnostics",
  description:
    "Collect bounded, deduped language-server diagnostics formatted as " +
    "file:line:severity:message. Opt-in: requires language servers enabled " +
    "in config or --lsp. Defaults to scanning matching source files in cwd.",
  inputSchema: {
    type: "object",
    properties: {
      filePath: {
        type: "string",
        description: "Optional single file path to check",
      },
      filePaths: {
        type: "array",
        items: { type: "string" },
        description: "Optional list of file paths to check",
      },
      text: {
        type: "string",
        description:
          "Optional in-memory text for the single filePath (sent via didChange)",
      },
    },
  },
  async execute(raw: unknown, ctx): Promise<ToolResult> {
    const input = (raw ?? {}) as LspDiagnosticsInput;
    const lsp = getLspManager();
    if (!lsp.isEnabled()) {
      return {
        content:
          "Language server integration is disabled (opt-in via lsp.enabled in config or --lsp).",
        data: { available: false, diagnostics: [], text: "" },
        isError: false,
      };
    }

    const files = (input.filePaths ?? (input.filePath ? [input.filePath] : []))
      .map((p) => resolve(ctx.cwd, p));

    try {
      const result =
        files.length > 0
          ? await lsp.collectContextDiagnostics(files, {
              relativeTo: ctx.cwd,
              ...(input.text !== undefined && files.length === 1
                ? { texts: { [files[0]]: input.text } }
                : {}),
            })
          : await lsp.collectWorkspaceContext(ctx.cwd);

      if (!result.available) {
        return {
          content: `Language server unavailable: ${result.reason ?? "no server"}. Use search_grep as a fallback.`,
          data: {
            available: false,
            reason: result.reason,
            diagnostics: [],
            text: "",
          },
          isError: false,
        };
      }

      if (!result.text.trim()) {
        return {
          content: "No diagnostics reported.",
          data: {
            available: true,
            text: "",
            total: 0,
            omitted: 0,
            truncated: false,
          },
          isError: false,
        };
      }

      return {
        content: result.text,
        data: {
          available: true,
          text: result.text,
          total: result.total,
          omitted: result.omitted,
          truncated: result.truncated,
        },
        isError: false,
      };
    } catch (err: unknown) {
      return {
        content: `LSP diagnostics failed: ${err instanceof Error ? err.message : String(err)}`,
        data: { available: false, diagnostics: [] },
        isError: true,
      };
    }
  },
};
