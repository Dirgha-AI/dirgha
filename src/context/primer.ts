/**
 * Project primer loader.
 *
 * At boot, walk up from cwd looking for DIRGHA.md (or CLAUDE.md as a
 * compat fallback). The first one found becomes the project primer
 * stitched into the system prompt. Capped at PRIMER_CAP_BYTES so an
 * accidentally-huge file doesn't blow the model's context.
 *
 * The loader is intentionally synchronous-ish (one stat per parent
 * dir, capped at a small depth). Callers wire its output into
 * `applyMode(systemPrompt, mode)` so the boot context is:
 *
 *   ┌─ mode preamble (PLAN / ACT / VERIFY)
 *   ├─ project primer (DIRGHA.md, capped)
 *   └─ caller-supplied --system text (rare)
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import { maybeInitKb } from "./kb-init.js";
import { PROJECT_MEMORY_FILES as PRIMER_FILES } from "./project-memory.js";
import { buildWorkflowPromptSection } from "./workflow-prompt.js";

const PRIMER_CAP_BYTES = 8_000;
const MAX_PARENT_WALK = 6;

export interface PrimerResult {
  primer: string;
  source: string | null;
  truncated: boolean;
}

function capPrimer(content: string): { content: string; truncated: boolean } {
  let truncated = false;
  const buf = Buffer.from(content, "utf8");
  if (buf.length > PRIMER_CAP_BYTES) {
    let end = PRIMER_CAP_BYTES;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    content =
      buf.slice(0, end).toString("utf8") +
      "\n\n[...primer truncated to 8 KB...]";
    truncated = true;
  }
  return { content, truncated };
}

function stripFrontmatter(raw: string): string {
  const text = raw.replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return text;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      return lines.slice(i + 1).join("\n");
    }
  }
  return text;
}

function readCursorRules(
  dir: string,
): { primer: string; source: string } | null {
  const rulesDir = join(dir, ".cursor", "rules");
  try {
    if (statSync(rulesDir).isDirectory()) {
      const files = readdirSync(rulesDir)
        .filter((name) => name.endsWith(".mdc"))
        .sort();
      const sections: string[] = [];
      for (const name of files) {
        try {
          const path = join(rulesDir, name);
          if (!statSync(path).isFile()) continue;
          const body = stripFrontmatter(readFileSync(path, "utf8")).trim();
          if (!body) continue;
          sections.push(`## ${name}\n${body}`);
        } catch {
          /* skip unreadable rule */
        }
      }
      if (sections.length > 0) {
        return { primer: sections.join("\n\n"), source: rulesDir };
      }
    }
  } catch {
    /* no .cursor/rules directory */
  }
  const legacyPath = join(dir, ".cursorrules");
  try {
    if (statSync(legacyPath).isFile()) {
      const content = readFileSync(legacyPath, "utf8");
      if (content.trim()) {
        return { primer: content, source: legacyPath };
      }
    }
  } catch {
    /* no .cursorrules file */
  }
  return null;
}

/**
 * Walk up from `startDir` looking for a primer file. Returns the
 * first match, capped to PRIMER_CAP_BYTES. Returns an empty primer
 * with source=null when nothing is found.
 */
// NOTE: sync statSync/readFileSync is intentional — this is called during
// sync system-prompt composition at boot. Consider an async variant for
// callers that can tolerate a deferred primer load.
export function loadProjectPrimer(startDir: string): PrimerResult {
  let dir = resolve(startDir);
  for (let i = 0; i < MAX_PARENT_WALK; i++) {
    for (const name of PRIMER_FILES) {
      const path = join(dir, name);
      try {
        const info = statSync(path);
        if (info.isFile()) {
          const content = readFileSync(path, "utf8");
          const capped = capPrimer(content);
          void maybeInitKb(dir).catch((err) => {
            console.error("[dirgha] KB init failed:", err);
          });
          return { primer: capped.content, source: path, truncated: capped.truncated };
        }
      } catch {
        /* not present, keep walking */
      }
    }
    const cursor = readCursorRules(dir);
    if (cursor) {
      const capped = capPrimer(cursor.primer);
      void maybeInitKb(dir).catch((err) => {
        console.error("[dirgha] KB init failed:", err);
      });
      return { primer: capped.content, source: cursor.source, truncated: capped.truncated };
    }
    const next = parse(dir).dir;
    if (!next || next === dir) break;
    dir = next;
  }
  if (process.env.DIRGHA_DEBUG_PRIMER) {
    process.stderr.write(`[primer] no project primer found from ${startDir} upward\n`);
  }
  return { primer: "", source: null, truncated: false };
}

/**
 * First-turn-only addendum that asks the model to emit a session
 * title marker on the first line of its first response. The TUI
 * parser strips the line from display and updates the OSC 0
 * terminal title + persists the value to the session JSONL.
 *
 * Format chosen for parser stability:
 *   `[session-title] Three to five word summary`
 *
 * Plain text (no XML/JSON), one line, distinctive prefix that real
 * model output rarely starts with. Strict regex match in the
 * projection — malformed marker is treated as no-op (model output
 * passes through unchanged).
 */
export function sessionTitleInstruction(): string {
  return [
    "## Session title (first response only)",
    "",
    "This is the user's first message in the session. Begin your reply",
    "with EXACTLY one line in this format, followed by a blank line,",
    "followed by your normal answer:",
    "",
    "    [session-title] <three to five word summary of the user's request>",
    "",
    "The marker line is metadata for the user's session list and the",
    "terminal title. It will be hidden from the rendered transcript. Do",
    "not include the brackets in the summary itself, do not use emojis,",
    "do not exceed five words, do not add quote marks. After the blank",
    "line, write your normal response.",
  ].join("\n");
}

/**
 * Compose the full boot system prompt. Order:
 *
 *   1. soul          — who dirgha is and how it should behave
 *   2. modePreamble  — act/plan/verify/ask gates
 *   3. project primer — DIRGHA.md / CLAUDE.md / AGENTS.md
 *   4. autoMemory    — opt-in cross-session notes (when enabled)
 *   5. ledgerContext — cross-session memory (digest + recent entries)
 *   6. kbContext     — top-K KB articles relevant to the current turn
 *   7. gitState      — workspace snapshot (interactive only)
 *   8. workflow      — recommended workflow guidance (default on; pass false to omit)
 *   9. userSystem    — caller-supplied --system flag (escape hatch)
 *  10. firstTurn     — session title instruction (only on first turn)
 *
 * Empty sections drop out — no leading/trailing blank lines.
 */
/**
 * Render MCP server instructions (the `instructions` string from each server's
 * initialize reply) as one system-prompt section. Empty when no server sent any.
 */
export function formatMcpInstructionsSection(
  instructions: Record<string, string> | undefined,
): string {
  if (!instructions) return "";
  const entries = Object.entries(instructions)
    .filter(([, text]) => typeof text === "string" && text.trim().length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "";
  const lines: string[] = [
    "<mcp_server_instructions>",
    "Instructions from connected MCP servers. Follow them when using those servers' tools.",
    "",
  ];
  for (const [name, text] of entries) {
    lines.push(`## ${name}`, text.trim(), "");
  }
  lines.push("</mcp_server_instructions>");
  return lines.join("\n");
}

export function composeSystemPrompt(parts: {
  soul?: string;
  modePreamble: string;
  primer?: string;
  autoMemoryContext?: string;
  ledgerContext?: string;
  kbContext?: string;
  lspContext?: string;
  mcpInstructions?: Record<string, string>;
  gitState?: string;
  /** Workflow guidance; defaults to the built-in prompt (env can disable). */
  workflowPrompt?: string | false;
  userSystem?: string | undefined;
  firstTurn?: boolean;
}): string {
  if (!parts.modePreamble?.trim()) {
    throw new Error("modePreamble is required and must be non-empty");
  }
  const sections: string[] = [];
  if (parts.soul && parts.soul.trim()) {
    sections.push(parts.soul.trim());
  }
  sections.push(parts.modePreamble.trim());
  if (parts.primer && parts.primer.trim()) {
    sections.push(
      `<project_primer>\n${parts.primer.trim()}\n</project_primer>`,
    );
  }
  if (parts.autoMemoryContext && parts.autoMemoryContext.trim()) {
    sections.push(parts.autoMemoryContext.trim());
  }
  if (parts.ledgerContext && parts.ledgerContext.trim()) {
    sections.push(parts.ledgerContext.trim());
  }
  if (parts.kbContext && parts.kbContext.trim()) {
    sections.push(parts.kbContext.trim());
  }
  if (parts.lspContext && parts.lspContext.trim()) {
    sections.push(parts.lspContext.trim());
  }
  if (parts.mcpInstructions) {
    const mcpSection = formatMcpInstructionsSection(parts.mcpInstructions);
    if (mcpSection) sections.push(mcpSection);
  }
  if (parts.gitState && parts.gitState.trim()) {
    sections.push(parts.gitState.trim());
  }
  const workflow =
    parts.workflowPrompt === false
      ? ""
      : (parts.workflowPrompt ?? buildWorkflowPromptSection());
  if (workflow.trim()) {
    sections.push(workflow.trim());
  }
  if (parts.userSystem && parts.userSystem.trim()) {
    sections.push(parts.userSystem.trim());
  }
  if (parts.firstTurn) {
    sections.push(sessionTitleInstruction());
  }
  return sections.filter((s) => s.length > 0).join("\n\n");
}
