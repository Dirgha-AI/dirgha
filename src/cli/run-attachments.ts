/**
 * `dirgha run --file <path>` attachments (F-04).
 *
 * Each file is read from disk (or the run's cwd) and prepended to the prompt
 * as a `<file path="...">…</file>` block so headless scripts can attach
 * context without a shell pipeline. Per-file size is capped; binaries are
 * read as UTF-8 text.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export interface RunAttachment {
  path: string;
  content: string;
}

export type AttachmentLoadResult =
  | { ok: true; files: RunAttachment[]; prefix: string }
  | { ok: false; error: string };

export const MAX_ATTACHMENT_BYTES = 1_000_000;

export function loadRunAttachments(
  paths: readonly string[],
  cwd: string,
  maxBytes: number = MAX_ATTACHMENT_BYTES,
): AttachmentLoadResult {
  const files: RunAttachment[] = [];
  for (const raw of paths) {
    const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
    let stats;
    try {
      stats = statSync(abs);
    } catch {
      return { ok: false, error: `--file: cannot read ${raw} (no such file)` };
    }
    if (!stats.isFile()) {
      return { ok: false, error: `--file: ${raw} is not a file` };
    }
    if (stats.size > maxBytes) {
      return { ok: false, error: `--file: ${raw} is larger than ${maxBytes} bytes` };
    }
    const label = (relative(cwd, abs).split(sep).join("/") || raw).replace(/"/g, "'");
    files.push({ path: label, content: readFileSync(abs, "utf8") });
  }
  const prefix = files
    .map((file) => `<file path="${file.path}">\n${file.content.replace(/\s+$/, "")}\n</file>`)
    .join("\n\n");
  return { ok: true, files, prefix };
}

/** Prepend the attachment blocks to a prompt (unchanged when there are none). */
export function withAttachments(prefix: string, prompt: string): string {
  return prefix.trim() === "" ? prompt : `${prefix}\n\n${prompt}`;
}
