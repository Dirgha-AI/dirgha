/**
 * File exports for the enterprise surfaces.
 *
 * The export name is built from the workspace name, which is server data, so
 * it is sanitized before it becomes a filename: path separators, control
 * characters and reserved device names never survive. CSV cells are quoted per
 * RFC 4180, and text that a spreadsheet would evaluate as a formula is
 * neutralized with a leading apostrophe.
 */

export type ExportKind = "audit-log" | "activity";
export type ExportFormat = "json" | "csv";

export interface ExportFile {
  filename: string;
  mimeType: string;
  content: string;
}

const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * A safe single path segment. Everything outside `[A-Za-z0-9._-]` becomes a
 * dash, leading/trailing dots and dashes are dropped, reserved Windows device
 * names are prefixed, and the result is capped so no filesystem rejects it.
 */
export function sanitizeFilename(raw: string, fallback = "dirgha-export"): string {
  let name = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[.-]+/, "")
    .replace(/[.-]+$/, "");

  if (!name) name = fallback;
  if (RESERVED_NAMES.test(name.split(".")[0] ?? "")) name = `_${name}`;
  if (name.length > 96) name = name.slice(0, 96).replace(/[.-]+$/, "");
  return name || fallback;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text =
    typeof value === "object" ? JSON.stringify(value) : String(value);
  // Spreadsheet formula injection: a leading = + - @ (or tab/CR) is executed
  // by Excel and Sheets. Prefixing an apostrophe keeps the text literal.
  // Real numbers are already inert and keep their sign.
  const neutralized =
    typeof value === "number" ? text : /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]|^\s|\s$/.test(neutralized)
    ? `"${neutralized.replace(/"/g, '""')}"`
    : neutralized;
}

/** Header plus one line per row, in the given column order. */
export function toCsv(rows: ReadonlyArray<Record<string, unknown>>, columns: readonly string[]): string {
  const lines = [columns.map(csvCell).join(",")];
  for (const row of rows) {
    lines.push(columns.map((column) => csvCell(row[column])).join(","));
  }
  return `${lines.join("\n")}\n`;
}

export const EXPORT_COLUMNS: Record<ExportKind, readonly string[]> = {
  "audit-log": [
    "id",
    "createdAt",
    "source",
    "traceId",
    "entryCount",
    "valid",
    "verificationReason",
    "chainHead",
  ],
  activity: ["id", "createdAt", "title", "outcome", "createdBy", "traceId"],
};

function stamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(
    date.getUTCHours(),
  )}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

/**
 * One export file. `workspaceName` is untrusted server data, which is exactly
 * why the whole name goes through `sanitizeFilename`.
 */
export function buildExport(
  kind: ExportKind,
  format: ExportFormat,
  rows: ReadonlyArray<Record<string, unknown>>,
  options: { workspaceName: string; generatedAt: Date },
): ExportFile {
  const extension = format === "json" ? "json" : "csv";
  const filename = sanitizeFilename(
    `dirgha-${kind}-${options.workspaceName}-${stamp(options.generatedAt)}`,
    `dirgha-${kind}`,
  );
  const content =
    format === "json"
      ? `${JSON.stringify(
          {
            schemaVersion: "dirgha.export.v1",
            kind,
            generatedAt: options.generatedAt.toISOString(),
            rowCount: rows.length,
            rows,
          },
          null,
          2,
        )}\n`
      : toCsv(rows, EXPORT_COLUMNS[kind]);
  return {
    filename: `${filename}.${extension}`,
    mimeType: format === "json" ? "application/json" : "text/csv",
    content,
  };
}

/** Hand the file to the browser. Tests inject their own writer instead. */
export function saveExportFile(file: ExportFile): void {
  if (typeof document === "undefined") return;
  const blob = new Blob([file.content], { type: `${file.mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = file.filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
