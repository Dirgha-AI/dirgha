import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  exportSessionHtml,
  exportSessionJsonl,
  redactSecrets,
  redactValue,
} from "../../observability/session-export.js";
import type { SlashCommand } from "./types.js";

const VALID_FORMATS = ["markdown", "json", "jsonl", "html"] as const;
type ExportFormat = (typeof VALID_FORMATS)[number];

function exportsDir(): string {
  const d = join(homedir(), ".dirgha", "exports");
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
  return d;
}

function extractText(content: unknown): string {
  if (typeof content === "string") {
    try {
      const p = JSON.parse(content);
      if (Array.isArray(p)) {
        return (
          p
            .filter(
              (b: unknown) => (b as Record<string, unknown>)?.type === "text",
            )
            .map((b: unknown) => (b as Record<string, string>)?.text ?? "")
            .join("\n") || content
        );
      }
    } catch {
      /* not JSON */
    }
    return content;
  }
  if (Array.isArray(content)) {
    return (content as Array<unknown>)
      .filter((b: unknown) => (b as Record<string, unknown>)?.type === "text")
      .map((b: unknown) => (b as Record<string, string>)?.text ?? "")
      .join("\n");
  }
  return JSON.stringify(content);
}

export const exportCommand: SlashCommand = {
  name: "export",
  description: "Export session as markdown, JSON, or HTML",
  async execute(args, ctx) {
    const redact = !args.includes("--no-redact");
    const positional = args.filter((a) => !a.startsWith("--"));
    const fmtRaw = positional[0]?.toLowerCase();
    const format: ExportFormat =
      fmtRaw && VALID_FORMATS.includes(fmtRaw as ExportFormat)
        ? (fmtRaw as ExportFormat)
        : "markdown";

    const extMap: Record<ExportFormat, string> = {
      markdown: "md",
      json: "json",
      jsonl: "jsonl",
      html: "html",
    };
    const ext = extMap[format];

    const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const defaultName = `dirgha-export-${ts}.${ext}`;
    const outPath = positional[1]
      ? join(process.cwd(), positional[1])
      : join(exportsDir(), defaultName);

    const session = ctx.getSession();
    // Entries feed the reimportable/HTML archives; messages feed the prose
    // formats. Reads are gated by default; `--no-redact` is the explicit
    // private-archive opt-out and takes the raw entry stream.
    const needsEntries = format === "jsonl" || format === "html";
    const entries =
      session && needsEntries
        ? redact
          ? await session.replayAll()
          : await session.replayAllTrusted()
        : [];
    const msgs =
      session && !needsEntries
        ? await session.messages()
        : entries
            .filter(
              (entry): entry is Extract<typeof entry, { type: "message" }> =>
                entry.type === "message",
            )
            .map((entry) => entry.message);

    let output: string;
    if (format === "jsonl") {
      // Archival format: raw session entries, one per line, reimportable
      // with `dirgha import-session`.
      output = exportSessionJsonl(entries, { redact });
    } else if (format === "html") {
      output = exportSessionHtml(entries, {
        sessionId: ctx.sessionId,
        model: ctx.model,
      });
    } else if (format === "json") {
      const data = {
        sessionId: ctx.sessionId,
        model: ctx.model,
        exportedAt: new Date().toISOString(),
        messageCount: msgs.length,
        messages: msgs.map((m) => ({
          role: m.role,
          content: extractText(m.content),
        })),
      };
      output = JSON.stringify(redact ? redactValue(data) : data, null, 2);
    } else {
      const sections = msgs
        .map((m) => {
          const role = String(m.role ?? "");
          const raw = extractText(m.content);
          const content = redact ? redactSecrets(raw) : raw;
          return `### ${role}\n\n${content}`;
        })
        .join("\n\n---\n\n");

      output = `# Dirgha Session Export

**Session**: ${ctx.sessionId}

**Model**: ${ctx.model}

**Messages**: ${msgs.length}

**Exported**: ${new Date().toISOString()}

---

${sections}
`;
    }

    writeFileSync(outPath, output, "utf8");

    return [
      `Exported ${format === "jsonl" ? entries.length : msgs.length} ${format === "jsonl" ? "entries" : "messages"}`,
      `  Format: ${format}${redact ? "" : " (redaction off)"}`,
      `  Path:   ${outPath}`,
    ].join("\n");
  },
};
