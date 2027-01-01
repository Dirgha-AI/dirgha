/**
 * `-f/--file` attachments for headless `dirgha run`.
 *
 * Attached files are inlined into the prompt as `<file path="…">` blocks so
 * every provider receives the same text. Binary files and oversized inputs
 * are rejected with a usage error instead of being silently mangled.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { relative, resolve } from "node:path";

export const MAX_ATTACHMENT_BYTES = 256 * 1024;

export interface AttachmentResult {
  block: string;
}

function expandAttachmentPath(raw: string, cwd: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return resolve(homedir(), raw.slice(2));
  }
  return resolve(cwd, raw);
}

export function loadFileAttachments(
  paths: string[],
  cwd: string,
): AttachmentResult | { error: string } {
  if (paths.length === 0) return { block: "" };
  const blocks: string[] = [];
  for (const raw of paths) {
    const abs = expandAttachmentPath(raw, cwd);
    let size: number;
    try {
      const info = statSync(abs);
      if (!info.isFile()) {
        return { error: `--file: "${raw}" is not a regular file` };
      }
      size = info.size;
    } catch {
      return { error: `--file: cannot read "${raw}": no such file` };
    }
    if (size > MAX_ATTACHMENT_BYTES) {
      return {
        error: `--file: "${raw}" is ${size} bytes; limit is ${MAX_ATTACHMENT_BYTES} bytes`,
      };
    }
    const buffer = readFileSync(abs);
    if (buffer.includes(0)) {
      return { error: `--file: "${raw}" looks binary; only text files are supported` };
    }
    const label = relative(cwd, abs) || raw;
    blocks.push(`<file path="${label}">\n${buffer.toString("utf8")}\n</file>`);
  }
  return { block: blocks.join("\n\n") };
}

export function withAttachments(prompt: string, block: string): string {
  return block ? `${block}\n\n${prompt}` : prompt;
}
