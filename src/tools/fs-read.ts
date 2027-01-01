/**
 * Read a file from disk with optional offset/limit windowing. Binary
 * files are rejected with a clear message; line-based windowing uses
 * cat -n style numbering so the model can cite line numbers reliably.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Tool } from "./registry.js";
import type { ToolResult } from "../kernel/types.js";
import { isValidCwdPath, isBinary } from "../utils/fs.js";

interface Input {
  path?: string;
  /** Alias for `path` — LSP tools use `filePath`; fs tools accept both. */
  filePath?: string;
  offset?: number;
  limit?: number;
}

const MAX_BYTES = 2 * 1024 * 1024;

/** Resolve the canonical path from `filePath` or `path`, failing if neither is set. */
function resolvePath(raw: Record<string, unknown>): string {
  const filePath = typeof raw.filePath === "string" ? raw.filePath : undefined;
  const path = typeof raw.path === "string" ? raw.path : undefined;
  const resolved = path ?? filePath;
  if (!resolved) throw new Error("fs_read requires 'path' or 'filePath'");
  return resolved;
}

export const fsReadTool: Tool = {
  name: "fs_read",
  description:
    "Read a text file from disk. Returns contents with 1-based line numbers. Use offset/limit to page through large files. When given a directory, lists its entries instead.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Absolute or cwd-relative path to the file.",
      },
      filePath: {
        type: "string",
        description: "Alias for `path`. Use path or filePath interchangeably.",
      },
      offset: {
        type: "integer",
        minimum: 1,
        description: "Line number to start from (1-based).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        description: "Maximum number of lines to return.",
      },
    },
    // Either path or filePath must be present; the execute handler validates.
    required: [],
  },
  async execute(
    rawInput: unknown,
    ctx,
  ): Promise<ToolResult<{ lines: number; truncated: boolean }>> {
    const input = rawInput as Input;
    const resolvedPath = resolvePath(rawInput as Record<string, unknown>);
    const check = isValidCwdPath(ctx.cwd, resolvedPath, { allowOutside: ctx.autoApprove === true && (ctx.sandboxMode === 'off' || ctx.sandboxMode == null), extraRoots: ctx.writableRoots });
    if (!check.valid) return { content: check.error, isError: true };
    const abs = check.resolved;

    const info = await stat(abs).catch(() => undefined);
    if (!info) return { content: `No such file: ${resolvedPath}`, isError: true };
    if (info.isDirectory()) {
      const names = await readdir(abs);
      names.sort();
      const rows: string[] = [];
      for (const name of names) {
        if (name.startsWith(".")) continue;
        const child = await stat(resolve(abs, name)).catch(() => undefined);
        if (!child) continue;
        if (child.isDirectory()) rows.push(`dir   ${name}/`);
        else if (child.isFile()) rows.push(`file  ${name}\t${child.size}`);
        else rows.push(`other ${name}`);
      }
      return {
        content: rows.length > 0 ? rows.join("\n") : "(empty directory)",
        data: { lines: rows.length, truncated: false },
        isError: false,
      };
    }
    if (!info.isFile())
      return { content: `Not a file or directory: ${resolvedPath}`, isError: true };
    if (info.size > MAX_BYTES) {
      return {
        content: `File too large (${info.size} bytes, max ${MAX_BYTES}). Use offset/limit.`,
        isError: true,
      };
    }

    const buffer = await readFile(abs);
    if (isBinary(buffer))
      return {
        content: `File appears to be binary: ${resolvedPath}`,
        isError: true,
      };

    const text = buffer.toString("utf8");
    const lines = text.split("\n");
    const offset = (input.offset ?? 1) - 1;
    const limit = input.limit ?? lines.length;
    const window = lines.slice(offset, offset + limit);
    const numbered = window
      .map((line, idx) => `${String(offset + idx + 1).padStart(6)}\t${line}`)
      .join("\n");
    const truncated = offset + window.length < lines.length;

    return {
      content: numbered,
      data: { lines: window.length, truncated },
      isError: false,
      metadata: { totalLines: lines.length, offset: offset + 1, limit },
    };
  },
};
