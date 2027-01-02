/**
 * Session export / reimport with secret redaction.
 *
 * JSONL is the archival format: one `SessionEntry` per line, in order.
 * `importSessionJsonl(exportSessionJsonl(entries))` returns the same
 * records, so an exported session can be loaded back into the store
 * without losing usage entries, titles, branches or system events.
 *
 * Redaction is applied by default because exports are made to be shared.
 * It is intentionally irreversible: a redacted export is not byte-lossless
 * for the secret values it removed. Pass `{ redact: false }` for a private,
 * lossless archive.
 */

import { homedir } from 'node:os';
import type { SessionEntry } from '../context/session.js';

export interface SessionExportMeta {
  sessionId?: string;
  model?: string;
  exportedAt?: string;
}

export interface JsonlExportOptions {
  /** Scrub secret-looking values. Default true. */
  redact?: boolean;
}

const REDACTED = '[REDACTED]';

/**
 * High-confidence secret shapes. Deliberately conservative: false
 * positives only cost readability of an export, but a missed key is a
 * leak, so known provider prefixes are all covered.
 */
const SECRET_PATTERNS: RegExp[] = [
  // PEM private key blocks (multi-line).
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  // OpenAI / Anthropic style keys: sk-..., sk-ant-..., sk-proj-...
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  // GitHub tokens.
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  // AWS access key ids.
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  // Slack tokens.
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  // Google API keys.
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  // npm / Hugging Face tokens.
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bhf_[A-Za-z0-9]{30,}\b/g,
  // JWTs.
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  // Authorization headers keep their scheme, lose the credential.
  /\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi,
  /\b(Basic\s+)[A-Za-z0-9+/=]{16,}/gi,
  // key=value / key: value pairs with a secret-looking name.
  /((?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|authorization)\s*[:=]\s*["']?)[^\s"',;]{8,}/gi,
];

export const SECRET_PATTERN_SOURCES: ReadonlyArray<{ source: string; flags: string }> = SECRET_PATTERNS.map((pattern) => ({
  source: pattern.source,
  flags: pattern.flags,
}));

export const EXPORT_ENVELOPE_SCHEMA = "dirgha.export-envelope/v1" as const;

const SECRET_KEY =
  /^(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|authorization|auth|cookie|set-cookie|private[_-]?key|session[_-]?token|bearer)$/i;

/** Scrub secret-looking substrings from a piece of text. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix: string | undefined) =>
      typeof prefix === 'string' && prefix.length > 0
        ? `${prefix}${REDACTED}`
        : REDACTED,
    );
  }
  return out;
}

/** Candidate opaque tokens: long base64/hex-ish runs with no valid prefixes. */
const OPAQUE_TOKEN = /[A-Za-z0-9+/_=-]{32,}/g;
const MIN_OPAQUE_ENTROPY = 3.5;

function shannonEntropy(token: string): number {
  const counts = new Map<string, number>();
  for (const char of token) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / token.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isOpaqueSecret(token: string): boolean {
  if (token.length < 32) return false;
  // Absolute Unix paths share the token alphabet; they are not credentials.
  if (token.startsWith('/')) return false;
  if (!/[a-z]/.test(token) || !/[A-Z]/.test(token) || !/[0-9]/.test(token)) return false;
  return shannonEntropy(token) >= MIN_OPAQUE_ENTROPY;
}

/**
 * Scrub unlabelled high-entropy credentials (e.g. a bare AWS secret access
 * key or a random API secret) that carry no provider prefix.
 */
export function redactOpaqueSecrets(text: string): string {
  return text.replace(OPAQUE_TOKEN, (token) => (isOpaqueSecret(token) ? REDACTED : token));
}

/** Replace the user's home directory with `~` so exports carry no absolute paths. */
export function redactHomePath(text: string): string {
  const home = homedir();
  if (home.length < 2) return text;
  return text.split(home).join('~');
}

/** Full public-export scrub: home paths first, then known and opaque secrets. */
export function redactExportText(text: string): string {
  return redactOpaqueSecrets(redactSecrets(redactHomePath(text)));
}

/**
 * Deep redaction for JSON-shaped values: strings go through
 * `redactExportText`, and values under secret-looking keys are dropped
 * wholesale (covers opaque credentials no pattern would recognise).
 */
export function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactExportText(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] =
        SECRET_KEY.test(key) && item !== null && item !== undefined
          ? REDACTED
          : redactValue(item);
    }
    return out;
  }
  return value;
}

/**
 * Export session entries as JSONL. With `redact: false` the output is
 * lossless: `importSessionJsonl` returns records deep-equal to the input.
 */
export function exportSessionJsonl(
  entries: readonly SessionEntry[],
  options: JsonlExportOptions = {},
): string {
  const redact = options.redact ?? true;
  if (entries.length === 0) return '';
  const lines = entries.map((entry) =>
    JSON.stringify(redact ? redactValue(entry) : entry),
  );
  return lines.join('\n') + '\n';
}

/**
 * Parse exported JSONL back into session entries. Blank lines and
 * records without an entry `type` are skipped; a malformed line throws
 * so a corrupt archive is never silently half-imported.
 */
export function importSessionJsonl(text: string): SessionEntry[] {
  const out: SessionEntry[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(
        `invalid JSONL at line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
      continue;
    }
    out.push(parsed as SessionEntry);
  }
  return out;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function messageText(content: unknown): string {
  if (typeof content === 'string') {
    try {
      const parsed: unknown = JSON.parse(content);
      if (Array.isArray(parsed)) return messageText(parsed);
    } catch {
      /* plain text */
    }
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (!block || typeof block !== 'object') return '';
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') return b.text;
        if (b.type === 'tool_use') return `[tool_use ${String(b.name ?? '')}]`;
        if (b.type === 'tool_result') return '[tool_result]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return JSON.stringify(content);
}

/**
 * Render a self-contained, shareable HTML export. Content is always
 * redacted and HTML-escaped.
 */
export function exportSessionHtml(
  entries: readonly SessionEntry[],
  meta: SessionExportMeta = {},
): string {
  const exportedAt = meta.exportedAt ?? new Date().toISOString();
  const title = meta.sessionId
    ? `Dirgha Session Export — ${escapeHtml(meta.sessionId)}`
    : 'Dirgha Session Export';

  const blocks: string[] = [];
  for (const entry of entries) {
    if (entry.type === 'message') {
      const role = String(entry.message.role ?? 'unknown');
      const cls = role === 'user' ? 'user' : role === 'assistant' ? 'assistant' : 'system';
      const text = escapeHtml(redactExportText(messageText(entry.message.content)));
      blocks.push(
        `<div class="msg ${cls}"><span class="role">${escapeHtml(role)}</span><div class="body">${text.replace(/\n/g, '<br>')}</div></div>`,
      );
    } else if (entry.type === 'usage') {
      const u = entry.usage;
      blocks.push(
        `<div class="usage">usage · in=${u.inputTokens} out=${u.outputTokens} cached=${u.cachedTokens} · ${escapeHtml(entry.ts)}</div>`,
      );
    } else if (entry.type === 'title') {
      blocks.push(`<div class="event">title · ${escapeHtml(redactExportText(entry.title))}</div>`);
    } else if (entry.type === 'model_change') {
      blocks.push(
        `<div class="event">model · ${escapeHtml(redactExportText(entry.from))} → ${escapeHtml(redactExportText(entry.to))}</div>`,
      );
    }
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
*,*::before,*::after{box-sizing:border-box}
body{background:#0d1117;color:#c9d1d9;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;max-width:900px;margin:40px auto;padding:0 24px;line-height:1.6}
h1{color:#58a6ff;font-size:1.3em;border-bottom:1px solid #21262d;padding-bottom:12px}
.meta{color:#8b949e;font-size:.85em;margin-bottom:24px}
.msg{margin:16px 0;padding:12px 16px;border-radius:6px;border-left:3px solid}
.msg.user{background:#161b22;border-color:#58a6ff}
.msg.assistant{background:#0d1117;border-color:#3fb950}
.msg.system{background:#161b22;border-color:#8b949e}
.role{font-size:.7em;color:#8b949e;text-transform:uppercase;letter-spacing:.08em;margin-bottom:6px;display:block}
.body{white-space:pre-wrap;word-break:break-word}
.usage,.event{color:#8b949e;font-size:.8em;margin:4px 0 4px 8px}
</style>
</head>
<body>
<h1>${title}</h1>
<div class="meta">model: ${escapeHtml(redactExportText(meta.model ?? 'unknown'))} · exported: ${escapeHtml(exportedAt)} · entries: ${entries.length}</div>
${blocks.join('\n')}
</body>
</html>
`;
}
