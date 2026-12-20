import { resolve } from "node:path";
import type { Tool } from "../tools/registry.js";
import type { ToolResult } from "../kernel/types.js";
import {
  getLspManager,
  symbolKindLabel,
  type DocumentSymbol,
  type SymbolInfo,
} from "../lsp/index.js";

function isDocumentSymbol(
  sym: DocumentSymbol | SymbolInfo,
): sym is DocumentSymbol {
  return "selectionRange" in sym && !("location" in sym);
}

function formatSymbol(sym: DocumentSymbol | SymbolInfo, indent = 0): string {
  const prefix = "  ".repeat(indent);
  const kind = symbolKindLabel(sym.kind);
  const line = isDocumentSymbol(sym)
    ? `${prefix}${kind} ${sym.name} [L${sym.range.start.line + 1}:C${sym.range.start.character + 1}]`
    : `${prefix}${kind} ${sym.name}`;

  if (isDocumentSymbol(sym) && sym.children?.length) {
    return (
      line +
      "\n" +
      sym.children.map((c) => formatSymbol(c, indent + 1)).join("\n")
    );
  }
  return line;
}

export const lspDocumentSymbolsTool: Tool = {
  name: "document_symbols",
  description:
    "List all symbols in a document using LSP (classes, functions, variables, etc.). " +
    "Opt-in: requires language servers enabled in config or --lsp. " +
    "Supports TypeScript, JavaScript, and Python files by default.",
  inputSchema: {
    type: "object",
    properties: {
      filePath: {
        type: "string",
        description: "Absolute path to the source file",
      },
    },
    required: ["filePath"],
  },
  async execute(raw: unknown): Promise<ToolResult> {
    const input = raw as { filePath: string };
    const filePath = resolve(input.filePath);
    const lsp = getLspManager();

    const res = await lsp.getClientForFile(filePath);
    if (!res.ok) {
      const content =
        res.code === "no-server"
          ? `No symbols for ${filePath}. Install the appropriate LSP server (e.g. typescript-language-server, pyright, rust-analyzer). Use search_grep as a fallback for symbol lookup.`
          : `No symbols for ${filePath}. Language server unavailable: ${res.reason}. Use search_grep as a fallback for symbol lookup.`;
      return {
        content,
        data: { symbols: [], available: false, reason: res.reason },
        isError: false,
      };
    }

    try {
      const symbols = await lsp.documentSymbols(filePath);

      if (!symbols.length) {
        return {
          content: `No symbols found in ${filePath}`,
          data: { symbols: [] },
          isError: false,
        };
      }

      const formatted = symbols.map((s) => formatSymbol(s)).join("\n");

      return {
        content: `Symbols in ${filePath}:\n${formatted}`,
        data: { symbols },
        isError: false,
      };
    } catch (err: unknown) {
      return {
        content: `LSP document_symbols failed: ${err instanceof Error ? err.message : String(err)}`,
        data: { symbols: [], available: false },
        isError: true,
      };
    }
  },
};
