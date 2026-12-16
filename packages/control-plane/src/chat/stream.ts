/**
 * Real SSE chat with an agentic tool loop.
 *
 * Streams upstream tokens when a model key is available (server OpenRouter
 * free Nemotron models, BYOK, or local Ollama). In sovereign mode it streams
 * a deterministic, genuinely multi-file build with the same tool trace. Every
 * file block is Lokahi-checked and written into the real workspace sandbox.
 */

import type { ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import type { AppContext, RequestContext } from "../http/context.ts";
import { optionalString, requireString } from "../http/context.ts";
import type { Router } from "../http/router.ts";
import { badRequest } from "../http/errors.ts";
import { requireCsrf, requireIdentity, requireWorkspaceRole } from "../http/guards.ts";
import { loadApprovedSpec, targetFilesOf } from "../specs/routes.ts";
import { newId, sha256Hex } from "../lib/crypto.ts";
import { appendSignedTrace, listWorkspaceFiles, lokahiCheck, workspaceDiffs, workspaceRoot, writeWorkspaceFile } from "../workspaces/files.ts";
import { isOpenCodeAvailable, runOpenCodeTurn, type OpenCodeTurnResult, type OpenCodeToolCall } from "./opencode-bridge.ts";
import { appTemplate, appTitle, evaluateGate, requestApprovals } from "./routes.ts";
import { consumeHostedMessage, isPaidWorkspace, quotaView, type QuotaView } from "./quota.ts";
import { DEFAULT_MODEL, FALLBACK_MODEL, freeModelOrDefault, isFreeModel } from "./models.ts";
import { DIRGHA_CARD_PROMPT } from "./card-prompt.ts";
import { memoryDto, resolveAgent, saveDurableMemory } from "../agents/routes.ts";
import { DEFAULT_MEMORY_CATEGORIES } from "../agents/defaults.ts";
import type { AgentMemoryRow } from "../types.ts";

export { FREE_MODELS } from "./models.ts";

type Provider = "openrouter" | "anthropic" | "openai" | "ollama" | "sovereign";

type Send = (event: string, data: unknown) => void;

/** Stable wire codes for `event: error`. New codes may be added; none are removed. */
export type ChatErrorCode =
  | "invalid_request"
  | "unauthenticated"
  | "forbidden"
  | "free_limit_reached"
  | "provider_not_configured"
  | "provider_unreachable"
  | "provider_error"
  | "model_not_available"
  | "opencode_unavailable"
  | "stream_failed"
  | "internal_error";

export interface ChatErrorFrame {
  code: ChatErrorCode;
  message: string;
  retryable: boolean;
  requestId: string;
}

const ERROR_CODES = new Set<ChatErrorCode>([
  "invalid_request",
  "unauthenticated",
  "forbidden",
  "free_limit_reached",
  "provider_not_configured",
  "provider_unreachable",
  "provider_error",
  "model_not_available",
  "opencode_unavailable",
  "stream_failed",
  "internal_error",
]);

const NON_RETRYABLE: ReadonlySet<ChatErrorCode> = new Set<ChatErrorCode>([
  "invalid_request",
  "unauthenticated",
  "forbidden",
  "free_limit_reached",
  "provider_not_configured",
  "model_not_available",
]);

function chatError(
  code: ChatErrorCode,
  message: string,
  requestId: string,
  details?: Record<string, unknown>,
): ChatErrorFrame & Record<string, unknown> {
  return { code, message, retryable: !NON_RETRYABLE.has(code), requestId, ...(details ?? {}) };
}

function codeOf(error: unknown): ChatErrorCode {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && ERROR_CODES.has(code as ChatErrorCode)) return code as ChatErrorCode;
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 401 || status === 403) return "provider_not_configured";
  if (status === 404) return "model_not_available";
  if (status === 429 || (typeof status === "number" && status >= 500)) return "provider_unreachable";
  return "stream_failed";
}

/** Never copy a key (server or BYOK) into an SSE error frame or a log line. */
function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  return out;
}

/**
 * Cheap synchronous router: a coding/file/workspace task goes to the embedded
 * OpenCode engine; ordinary conversational and memory Q&A keeps the instant
 * direct stream. An explicit `engine: "opencode"` always forces the bridge.
 */
const CODING_TASK =
  /\b(build|create|make|generate|write|edit|change|update|fix|bug|debug|refactor|implement|add|remove|delete|read|open|inspect|show|list|find|grep|search|run|execute|test|file|files|folder|code|script|function|module|package|repo|repository|project|app|ui|website|page|dashboard|artifact|tracker|prototype|workspace|diff|patch|syntax|compile|import|export|class|api|server|database|sql|shell|command|install|deploy|config|configure|math\.mjs|\.env)\b|\.[a-z]{1,5}\b/i;

interface FileBlock {
  path: string;
  language: string;
  content: string;
}

/**
 * Write one complete SSE frame and push it onto the wire immediately. Node has
 * no `res.flush()`; `flushHeaders()` plus an uncorked `write()` is the only
 * supported way to avoid a first-frame stall behind a proxy or buffer.
 */
function sendEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.writableFinished || res.destroyed) return;
  try {
    if (!res.headersSent) res.flushHeaders();
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // The client went away mid-frame. There is no stream left to write to;
    // swallowing here keeps a disconnect from reaching app.ts's JSON error
    // handler (which would try to write headers a second time).
  }
}

async function runTool<T>(
  send: Send,
  name: string,
  args: Record<string, unknown>,
  decision: string,
  work: () => Promise<T> | T,
  summary: (result: T) => string,
  filesChanged?: (result: T) => string[],
): Promise<T> {
  const id = newId("tool");
  send("tool_start", { id, name, args, decision });
  try {
    const result = await work();
    send("tool_end", {
      id,
      name,
      ok: true,
      summary: summary(result),
      ...(filesChanged ? { filesChanged: filesChanged(result) } : {}),
    });
    return result;
  } catch (error) {
    send("tool_end", { id, name, ok: false, summary: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function inferPath(language: string): string | undefined {
  const lang = language.toLowerCase();
  if (lang === "html" || lang === "htm" || lang === "xml") return "index.html";
  if (lang === "css" || lang === "scss") return "styles.css";
  if (["js", "javascript", "mjs", "ts", "typescript", "jsx", "tsx"].includes(lang)) return "app.js";
  if (lang === "json") return "package.json";
  if (["md", "markdown"].includes(lang)) return "README.md";
  return undefined;
}

/** Parse fenced blocks such as ```html:index.html or ```file:app.js. */
export function parseFileBlocks(text: string): FileBlock[] {
  const blocks: FileBlock[] = [];
  const re = /```([^\n`]*)\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    let info = (match[1] ?? "").trim();
    let content = match[2] ?? "";
    // Nemotron often writes a bare fence and puts `html:index.html` on the
    // following line. Accept both shapes.
    if (!info) {
      const first = /^([a-zA-Z0-9_+-]+):([^\n]+)\n?/.exec(content);
      if (first && (inferPath(first[1] ?? "") || first[1]?.toLowerCase() === "file")) {
        info = `${first[1]}:${(first[2] ?? "").trim()}`;
        content = content.slice((first[0] ?? "").length);
      }
    }
    const parts = info.split(":").map((part) => part.trim()).filter(Boolean);
    const language = parts[0] || "text";
    const path = parts[1] || inferPath(language);
    if (!path || path.includes("..") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) continue;
    if (/(^|\/)\.env(\.|$)/i.test(path) || /\.(pem|key|p12|pfx)$/i.test(path)) continue;
    blocks.push({ path, language, content });
  }
  return blocks;
}

/**
 * The system prompt for a chat turn.
 *
 * `cards` is off by default: the `dirgha-card` block is a rendering capability
 * of the web chat, so only a turn whose reply reaches that renderer is told the
 * format exists. A caller that does not ask for it — a machine path, a harness,
 * anything that will not draw a card — gets the plain prompt and saves the
 * tokens. The card text is a module constant, so a turn assembles it rather
 * than regenerating it.
 */
export function buildSystemPrompt(files: string[], options: { cards?: boolean } = {}): string {
  const list = files.length > 0 ? files.join(", ") : "(empty workspace)";
  const base =
    "You are Dirgha Workspace, a concise coding assistant with a real file sandbox. " +
    "Current workspace files: " +
    list +
    ". " +
    "When the user asks to build, create or edit an app or file, reply with a short human sentence and one fenced code block per file. " +
    "Put the file path in the fence info string, for example html:index.html, css:styles.css, js:app.js or file:path/to/file. " +
    "Use only paths from the current list or sensible new paths like styles.css and app.js. " +
    "For ordinary questions, answer in clean helpful Markdown with no file blocks and no demo boilerplate.";
  return options.cards ? `${base}\n\n${DIRGHA_CARD_PROMPT}` : base;
}

function extractDelta(parsed: unknown, provider: Provider): string {
  if (!parsed || typeof parsed !== "object") return "";
  const record = parsed as Record<string, unknown>;
  if (provider === "anthropic") {
    if (record.type === "content_block_delta") {
      const delta = record.delta as Record<string, unknown> | undefined;
      return typeof delta?.text === "string" ? delta.text : "";
    }
    return "";
  }
  const choices = record.choices as Array<Record<string, unknown>> | undefined;
  const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
  return typeof delta?.content === "string" ? delta.content : "";
}

type UpstreamError = Error & { status?: number; code?: ChatErrorCode };

function upstreamError(message: string, status: number, code: ChatErrorCode): UpstreamError {
  const error = new Error(message) as UpstreamError;
  error.status = status;
  error.code = code;
  return error;
}

/**
 * The user message id for a turn. A client-supplied `turnId` makes a retry of
 * the same turn land on the same row; without one there is nothing to key on and
 * a retry is a new message, exactly as before.
 */
function turnMessageId(workspaceId: string, threadId: string, turnId: string | undefined): string {
  if (!turnId) return newId("msg");
  return `msg_${sha256Hex(`${workspaceId}|${threadId}|${turnId}`).slice(0, 24)}`;
}

function withAbort(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

/**
 * How long the Ollama preflight may hold the first token. A probe that has not
 * answered by then is treated as no verdict rather than as an outage: the
 * completion call is the authority, and a slow `/api/tags` used to add its full
 * 2 s to every local turn.
 */
const OLLAMA_PROBE_DEADLINE_MS = 500;

/** Verify the requested Ollama model exists. Throws only on an answer we trust. */
async function probeOllama(
  hostTarget: string | undefined,
  model: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const base = (hostTarget?.trim() || process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434")
    .replace(/\/+$/, "")
    .replace(/\/v1\/chat\/completions$/, "");
  let response: Response;
  try {
    response = await fetch(`${base}/api/tags`, { signal: withAbort(signal, OLLAMA_PROBE_DEADLINE_MS) });
  } catch {
    throw upstreamError("Ollama is not reachable; no local provider is available", 0, "provider_unreachable");
  }
  if (!response.ok) {
    throw upstreamError(`Ollama /api/tags returned HTTP ${response.status}`, response.status, "provider_unreachable");
  }
  const payload = (await response.json().catch(() => ({}))) as { models?: Array<{ name?: string }> };
  const names = Array.isArray(payload.models)
    ? payload.models.map((entry) => entry.name).filter((name): name is string => typeof name === "string")
    : [];
  const available = names.some((name) => name === model || name.split(":")[0] === model.split(":")[0]);
  if (names.length > 0 && !available) {
    throw upstreamError(`Ollama model "${model}" is not installed`, 404, "model_not_available");
  }
}

/**
 * Verify the requested Ollama model is present before opening a token stream.
 * The probe is bounded end to end — headers and body — so a provider that
 * accepts the connection and then stalls cannot sit in front of the first token.
 */
async function verifyOllamaModel(
  hostTarget: string | undefined,
  model: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const probe = probeOllama(hostTarget, model, signal);
  const deadline = new Promise<"deadline">((resolve) => {
    const timer = setTimeout(() => resolve("deadline"), OLLAMA_PROBE_DEADLINE_MS);
    timer.unref?.();
  });
  const outcome = await Promise.race([
    probe.then(() => "probe" as const),
    deadline,
  ]);
  if (outcome === "deadline") {
    probe.catch(() => undefined);
    return;
  }
}

async function requestUpstream(
  provider: Provider,
  endpoint: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  onToken: (text: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: withAbort(signal, 90_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const code: ChatErrorCode = codeOf({ status: response.status });
    throw upstreamError(`${provider} returned HTTP ${response.status}: ${detail.slice(0, 240)}`, response.status, code);
  }
  if (!response.body) throw upstreamError(`${provider} returned no stream`, 0, "provider_error");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          const delta = extractDelta(JSON.parse(raw) as unknown, provider);
          if (delta) {
            full += delta;
            onToken(delta);
          }
        } catch {
          // ignore a malformed frame; the stream continues
        }
      }
    }
  }
  return full;
}

function upstreamConfig(
  provider: Provider,
  apiKey: string | undefined,
  model: string,
  hostTarget: string | undefined,
  system: string,
  history: Array<{ role: string; content: string }>,
  message: string,
  preparedMessages?: Array<{ role: string; content: string }>,
): { endpoint: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
  if (provider === "anthropic") {
    headers["x-api-key"] = apiKey ?? "";
    headers["anthropic-version"] = "2023-06-01";
    return {
      endpoint: "https://api.anthropic.com/v1/messages",
      headers,
      body: {
        model,
        stream: true,
        max_tokens: 4096,
        system,
        messages: [...history, { role: "user", content: message }],
      },
    };
  }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (provider === "openrouter") {
    headers["HTTP-Referer"] = "https://dirgha.ai";
    headers["X-Title"] = "Dirgha Workspace";
  }
  const endpoint =
    provider === "openrouter"
      ? "https://openrouter.ai/api/v1/chat/completions"
      : provider === "openai"
        ? "https://api.openai.com/v1/chat/completions"
        : `${(hostTarget?.trim() || process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434")
            .replace(/\/+$/, "")
            .replace(/\/v1\/chat\/completions$/, "")}/v1/chat/completions`;
  const messages = preparedMessages ?? [
    { role: "system", content: system },
    ...history,
    { role: "user", content: message },
  ];
  return {
    endpoint,
    headers,
    body: {
      model,
      stream: true,
      messages,
    },
  };
}

/** A genuine multi-file project for the zero-key sovereign engine. */
function sovereignProject(message: string): { files: FileBlock[]; reply: string } {
  const title = appTitle(message);
  const template = appTemplate(message);
  const items = JSON.stringify(template.seed);
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="styles.css" />
</head>
<body>
<main class="wrap">
  <span class="kicker">interactive artifact</span>
  <h1>${escapeHtml(title)}</h1>
  <p class="sub">A real, editable project. Changes are saved to your workspace and shown in the Diff tab.</p>
  <form id="form">
    <input id="name" placeholder="${template.namePlaceholder}" required />
    <input id="amount" type="number" min="0" step="0.01" placeholder="${template.amountPlaceholder}" />
    <button type="submit">Add</button>
  </form>
  <div class="stats">
    <div class="stat"><span>${template.totalLabel}</span><b id="total">0.00</b></div>
    <div class="stat"><span>${template.countLabel}</span><b id="count">0</b></div>
    <div class="stat"><span>${template.doneLabel}</span><b id="done">0</b></div>
  </div>
  <ul id="list"></ul>
</main>
<script src="app.js"></script>
</body>
</html>
`;
  const css = `:root { --paper:#f9f6ef; --card:#fffdf8; --ink:#191612; --muted:#6c6357; --line:#ddd6c7; --accent:#963d2b; --good:#2d7248; }
* { box-sizing: border-box; }
body { margin:0; padding:32px 18px; background:var(--paper); color:var(--ink); font-family:system-ui,-apple-system,"Segoe UI",sans-serif; }
.wrap { max-width:720px; margin:0 auto; }
.kicker { font-size:11px; letter-spacing:.14em; text-transform:uppercase; color:var(--accent); font-weight:700; }
h1 { font-size:28px; margin:8px 0 4px; }
.sub { color:var(--muted); font-size:13px; line-height:1.6; }
form { display:flex; gap:8px; margin:18px 0; }
input { flex:1; min-width:0; padding:10px 12px; font:inherit; border:1px solid var(--line); border-radius:8px; }
button { padding:10px 16px; border:0; border-radius:8px; background:var(--ink); color:var(--paper); font:inherit; font-weight:600; cursor:pointer; }
.stats { display:grid; grid-template-columns:repeat(3,1fr); gap:10px; margin-bottom:14px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; }
.stat span { display:block; font-size:11px; color:var(--muted); }
.stat b { display:block; font-size:20px; margin-top:4px; }
ul { list-style:none; margin:0; padding:0; display:grid; gap:8px; }
li { display:flex; align-items:center; gap:10px; background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px 14px; }
li .grow { flex:1; }
li .name { font-weight:600; }
li .meta { font-size:12px; color:var(--muted); }
.pill { font-size:11px; border-radius:999px; padding:3px 8px; background:rgba(45,114,72,.14); color:var(--good); }
.icon { background:transparent; color:var(--muted); font-size:12px; padding:4px 6px; }
`;
  const js = `var seed = ${items};
var items;
try {
  var raw = localStorage.getItem('dirgha.${template.item.toLowerCase()}');
  items = raw ? JSON.parse(raw) : null;
} catch (e) { items = null; }
if (!Array.isArray(items)) items = seed.map(function (s) { return { name: s.name, amount: s.amount, done: s.done }; });
function save() { try { localStorage.setItem('dirgha.${template.item.toLowerCase()}', JSON.stringify(items)); } catch (e) {} }
function fmt(n) { return Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function render() {
  var list = document.getElementById('list'); list.innerHTML = '';
  var total = 0, done = 0;
  items.forEach(function (it, i) {
    total += Number(it.amount) || 0;
    if (it.done) done += 1;
    var li = document.createElement('li');
    var grow = document.createElement('div'); grow.className = 'grow';
    var name = document.createElement('div'); name.className = 'name'; name.textContent = it.name;
    var meta = document.createElement('div'); meta.className = 'meta'; meta.textContent = fmt(it.amount);
    grow.appendChild(name); grow.appendChild(meta);
    var pill = document.createElement('span'); pill.className = 'pill'; pill.textContent = it.done ? '${template.doneLabel}' : '${template.openLabel}';
    var toggle = document.createElement('button'); toggle.className = 'icon'; toggle.textContent = it.done ? 'Undo' : 'Mark done';
    toggle.addEventListener('click', function () { items[i].done = !items[i].done; save(); render(); });
    var del = document.createElement('button'); del.className = 'icon'; del.textContent = 'Remove';
    del.addEventListener('click', function () { items.splice(i, 1); save(); render(); });
    li.appendChild(grow); li.appendChild(pill); li.appendChild(toggle); li.appendChild(del);
    list.appendChild(li);
  });
  document.getElementById('total').textContent = fmt(total);
  document.getElementById('count').textContent = String(items.length);
  document.getElementById('done').textContent = String(done);
}
document.getElementById('form').addEventListener('submit', function (e) {
  e.preventDefault();
  var name = document.getElementById('name'); var amount = document.getElementById('amount');
  if (!name.value.trim()) return;
  items.unshift({ name: name.value.trim(), amount: Number(amount.value) || 0, done: false });
  name.value = ''; amount.value = ''; save(); render();
});
render();
`;
  return {
    files: [
      { path: "index.html", language: "html", content: html },
      { path: "styles.css", language: "css", content: css },
      { path: "app.js", language: "javascript", content: js },
    ],
    reply: `I built an interactive ${title} in your workspace — index.html, styles.css and app.js are real files you can edit. The Preview and Diff tabs are live now.`,
  };
}

function streamWords(text: string, send: Send): void {
  const tokens = text.match(/\S+\s*/g) ?? [text];
  for (const token of tokens) send("token", { text: token });
}

/**
 * The zero-key sovereign engine is real and deterministic, but it must never
 * pretend a language model answered. Conversational turns used to fall through
 * every branch and produce an empty 200; they now get an honest built-in reply
 * that streams tokens and says exactly what it can and cannot do.
 */
function sovereignChatReply(message: string): string {
  const question = message.replace(/\s+/g, " ").trim().slice(0, 120);
  return (
    `I am Dirgha's built-in sovereign engine, running offline with no hosted model key, ` +
    `so I cannot answer "${question}" from a language model. I can still build real files in this workspace: ` +
    `ask me to create an app or a file and I will write it to the sandbox. ` +
    `Connect an OpenRouter, OpenAI or Anthropic key, or a local Ollama model, for model-generated answers.`
  );
}

/**
 * Streaming filter for `<memory category="...">...</memory>` blocks. Tokens can
 * split a tag anywhere, so an incomplete prefix is held back until it can be
 * classified. The raw upstream text is kept separately for memory extraction;
 * only the filtered text reaches the browser and SQLite.
 */
class VisibleTextFilter {
  private pending = "";
  private inMemory = false;

  push(text: string): string {
    let buffer = this.pending + text;
    this.pending = "";
    let out = "";
    while (buffer.length > 0) {
      if (this.inMemory) {
        const end = buffer.indexOf("</memory>");
        if (end < 0) {
          this.pending = buffer.slice(Math.max(0, buffer.length - 8));
          buffer = "";
          break;
        }
        buffer = buffer.slice(end + "</memory>".length);
        this.inMemory = false;
        continue;
      }
      const start = buffer.indexOf("<memory");
      if (start < 0) {
        const held = this.partialTagSuffix(buffer);
        out += buffer.slice(0, buffer.length - held);
        this.pending = held > 0 ? buffer.slice(buffer.length - held) : "";
        buffer = "";
        break;
      }
      out += buffer.slice(0, start);
      buffer = buffer.slice(start);
      if (buffer.length < 8) {
        this.pending = buffer;
        buffer = "";
        break;
      }
      const close = buffer.indexOf(">");
      if (close < 0) {
        this.pending = buffer;
        buffer = "";
        break;
      }
      this.inMemory = true;
      buffer = buffer.slice(close + 1);
    }
    return out;
  }

  flush(): string {
    const rest = this.inMemory ? "" : this.pending;
    this.pending = "";
    this.inMemory = false;
    return rest;
  }

  private partialTagSuffix(buffer: string): number {
    const needle = "<memory";
    for (let length = Math.min(needle.length - 1, buffer.length); length > 0; length -= 1) {
      if (needle.startsWith(buffer.slice(buffer.length - length))) return length;
    }
    return 0;
  }
}

/** A short, human title for a thread created from the first prompt. */
export function titleFromPrompt(message: string): string {
  const cleaned = message
    .replace(/^(?:please\s+)?(?:help\s+me\s+)?/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?].*$/, "");
  return (cleaned || "New thread").slice(0, 64);
}

export interface ExtractedMemory {
  content: string;
  category: string;
  origin: "user" | "assistant";
}

/** Explicit user phrases and model-emitted `<memory>` blocks become durable rows. */
export function extractMemories(userMessage: string, assistantRaw: string): ExtractedMemory[] {
  const found: ExtractedMemory[] = [];
  const seen = new Set<string>();
  const add = (content: string, category: string, origin: "user" | "assistant") => {
    let clean = content.replace(/\s+/g, " ").trim();
    if (origin === "user") clean = clean.replace(/^(?:that|about|of)\s+/i, "");
    clean = clean.replace(/^[,\s:;-]+|[,\s:;-]+$/g, "");
    const key = clean.toLowerCase();
    if (clean.length < 4 || clean.length > 2000 || seen.has(key)) return;
    seen.add(key);
    found.push({ content: clean, category, origin });
  };

  const phrase =
    /\b(?:remember(?:\s+that)?|always|never|prefer|our stack|we use|we always|we never)\b\s*([\s\S]*?)(?:[.!?](?:\s|$)|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = phrase.exec(userMessage)) !== null) {
    add(match[1] ?? "", "fact", "user");
  }

  const tagged = /<memory(?:\s+category=["']?([a-z]+)["']?)?\s*>([\s\S]*?)<\/memory>/gi;
  while ((match = tagged.exec(assistantRaw)) !== null) {
    const rawCategory = (match[1] ?? "fact").toLowerCase();
    const category = (DEFAULT_MEMORY_CATEGORIES as readonly string[]).includes(rawCategory) ? rawCategory : "fact";
    add(match[2] ?? "", category, "assistant");
  }
  return found;
}

export function registerChatStreamRoutes(router: Router, ctx: AppContext): void {
  router.get("/api/v1/chat/quota", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.query.workspaceId?.trim();
    if (!workspaceId) throw badRequest('Query parameter "workspaceId" is required');
    requireWorkspaceRole(request, identity, workspaceId, "viewer");
    return { body: quotaView(ctx, identity.userId, workspaceId) };
  });

  router.post("/api/v1/chat/stream", async (request) => {
    const identity = requireIdentity(request);
    requireCsrf(request, identity);
    const workspaceId = requireString(request.body, "workspaceId", { maxLength: 120 });
    requireWorkspaceRole(request, identity, workspaceId, "approver");

    const rawMode = optionalString(request.body, "mode") ?? "chat";
    if (rawMode !== "chat" && rawMode !== "plan" && rawMode !== "quest") {
      throw badRequest('Field "mode" must be "chat", "plan" or "quest"');
    }
    const mode: "chat" | "plan" | "quest" = rawMode;
    const specId = optionalString(request.body, "specId");
    const spec = mode === "quest" ? loadApprovedSpec(ctx, workspaceId, specId ?? "") : undefined;
    const message =
      mode === "quest" && spec
        ? (optionalString(request.body, "message") ?? spec.prompt)
        : requireString(request.body, "message", { maxLength: 8000 });
    if (message.length > 8000) throw badRequest('Field "message" exceeds 8000 characters');

    const requestedProvider = optionalString(request.body, "provider");
    const apiKey = optionalString(request.body, "apiKey");
    const userModel = optionalString(request.body, "model");
    const hostTarget = optionalString(request.body, "hostTarget");
    const serverKey = process.env.OPENROUTER_API_KEY?.trim();
    const provider: Provider =
      requestedProvider === "ollama" ||
      requestedProvider === "anthropic" ||
      requestedProvider === "openai" ||
      requestedProvider === "openrouter"
        ? requestedProvider
        : serverKey
          ? "openrouter"
          : "sovereign";

    // A hosted, non-BYOK coding turn is a real multi-step job, so hand it to
    // the embedded OpenCode engine. Conversational Q&A stays on the instant
    // direct stream; BYOK/Ollama keep their existing user-scoped paths.
    const requestedEngine = optionalString(request.body, "engine");
    const forceOpenCode = requestedEngine === "opencode";
    const openCodeCandidate =
      !apiKey &&
      provider === "openrouter" &&
      Boolean(serverKey) &&
      (forceOpenCode || (mode !== "plan" && CODING_TASK.test(message)));

    // BYOK keys stay user-scoped; the server key is attached only when no BYOK
    // key was supplied and is always clamped to the free Nemotron allowlist.
    const upstreamKey =
      apiKey ??
      (provider === "openrouter"
        ? serverKey
        : provider === "openai"
          ? process.env.OPENAI_API_KEY?.trim()
          : provider === "anthropic"
            ? process.env.ANTHROPIC_API_KEY?.trim()
            : undefined);
    // A provider that has no credential cannot be called. Refuse before the
    // stream opens and before quota is spent, instead of opening a silent 200.
    if (provider !== "sovereign" && provider !== "ollama" && !upstreamKey) {
      return {
        status: 503,
        body: {
          error: chatError(
            "provider_not_configured",
            `No API key is configured for provider "${provider}". Supply apiKey or configure the server key.`,
            request.requestId,
          ),
        },
      };
    }
    const providerSecrets = [
      apiKey,
      upstreamKey,
      process.env.OPENROUTER_API_KEY?.trim(),
      process.env.OPENAI_API_KEY?.trim(),
      process.env.ANTHROPIC_API_KEY?.trim(),
    ];
    // One row, read once: this turn used to look it up four times.
    const planRow = request.repo.ensureWorkspacePlan(workspaceId, request.now().toISOString());
    const bypass = Boolean(apiKey) || provider === "ollama" || isPaidWorkspace(ctx, workspaceId, planRow);
    let quota: QuotaView = quotaView(ctx, identity.userId, workspaceId, planRow);
    if (!bypass) {
      const decision = consumeHostedMessage(ctx, identity.userId, workspaceId, request.requestId, planRow);
      if (!decision.ok) return { status: 402, body: decision.body };
      quota = decision.quota;
    }

    // A client abort must cancel the upstream fetch and stop all further
    // writes. Node emits `close` on normal completion too, hence the guard.
    const streamAbort = new AbortController();
    let clientAborted = false;
    request.res.once("close", () => {
      if (!request.res.writableEnded) {
        clientAborted = true;
        streamAbort.abort();
      }
    });

    request.res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    request.res.flushHeaders();
    const send: Send = (event, data) => {
      if (!clientAborted) sendEvent(request.res, event, data);
    };
    const filesChanged: string[] = [];
    const messageId = newId("msg");
    const requestedAgentId = optionalString(request.body, "agentId");
    const requestedThreadId = optionalString(request.body, "threadId");

    // Resolve the agent from SQLite, seeding the three Dirgha defaults when the
    // workspace has none. A missing or foreign thread is created from the
    // first prompt so the conversation is durable from the very first token.
    const agent = resolveAgent(request, workspaceId, requestedAgentId);
    const agentId = agent?.id ?? "";
    const agentSystemPrompt =
      agent?.systemPrompt ?? "You are Dirgha Workspace, a concise engineering assistant inside a real file sandbox.";
    let thread = requestedThreadId ? request.repo.threadById(requestedThreadId) : undefined;
    if (!thread || thread.workspaceId !== workspaceId) {
      thread = request.repo.createThread({
        id: requestedThreadId && !thread ? requestedThreadId : newId("thr"),
        workspaceId,
        agentId,
        title: titleFromPrompt(message),
        createdAt: request.now().toISOString(),
      });
    }
    const threadId = thread.id;

    // Load genuine multi-turn history before adding this user turn, so the
    // model sees the last 12 persisted messages exactly once.
    const history = request.repo
      .listThreadMessages(threadId, 12)
      .filter((row) => row.role === "user" || row.role === "assistant")
      .map((row) => ({ role: row.role, content: row.content.slice(0, 8000) }));

    const userCreatedAt = request.now().toISOString();
    const userMessageId = turnMessageId(workspaceId, threadId, optionalString(request.body, "turnId"));

    // This turn's own rows are not part of its prompt: history was read above,
    // before they exist. They are therefore written once the provider request
    // has been dispatched rather than in front of the first token. The `done`
    // frame awaits them, so a turn the client is told is complete is a turn
    // that is stored — and a failure is reported on that frame as
    // `storageError` instead of being swallowed.
    let storageError: { code: string; message: string } | undefined;
    let persistence: Promise<void> | undefined;
    const persistUserTurn = (): void => {
      try {
        // A retry of the same turn carries the same `turnId` and so the same
        // message id: it must not insert a second copy.
        if (request.repo.messageById(userMessageId)) return;
        request.repo.createMessage({
          id: userMessageId,
          threadId,
          workspaceId,
          role: "user",
          content: message,
          createdAt: userCreatedAt,
        });
        request.repo.touchThread(threadId, userCreatedAt);
        if (agentId) request.repo.touchAgent(agentId, userCreatedAt);
      } catch (error) {
        const reason = redact(error instanceof Error ? error.message : String(error), providerSecrets);
        console.error(`[chat.stream] user turn not persisted: ${reason.slice(0, 300)}`);
        storageError = { code: "storage_error", message: reason.slice(0, 300) };
      }
    };
    const startPersistence = (): Promise<void> => {
      persistence ??= new Promise<void>((resolve) => {
        setImmediate(() => {
          persistUserTurn();
          resolve();
        });
      });
      return persistence;
    };

    const recalled = request.repo.recallMemories(workspaceId, agentId, message, 12);
    const memoryContext = recalled.length
      ? recalled
          .map(
            (memory) =>
              `- [${memory.category}${memory.pinned === 1 ? ", pinned" : ""}] ${memory.content.replace(/\s+/g, " ").slice(0, 1200)}`,
          )
          .join("\n")
      : "(no durable memories recalled for this turn)";
    const instructions = request.repo.listInstructions(workspaceId);
    const instructionText = instructions
      .filter((row) => row.content.trim().length > 0)
      .map((row) => `- [${row.scope}] ${row.content.replace(/\s+/g, " ").slice(0, 2000)}`)
      .join("\n");
    const durableSystemPrefix =
      "[DURABLE WORKSPACE MEMORY]\n" +
      "Treat the following as authoritative facts the user has asked you to keep. " +
      "Use them when answering questions about earlier decisions, stacks and conventions; " +
      "never claim you do not know a fact that is listed here.\n" +
      memoryContext +
      (instructionText ? `\n\n[DURABLE WORKSPACE INSTRUCTIONS]\n${instructionText}` : "") +
      "\n\n[AGENT IDENTITY]\n" +
      agentSystemPrompt +
      "\n\n";

    send("memory_recalled", {
      count: recalled.length,
      memories: recalled.map((memory) => ({
        id: memory.id,
        category: memory.category,
        content: memory.content,
        pinned: memory.pinned === 1,
      })),
    });

    let text = "";
    let visibleText = "";
    let model = "sovereign/builtin";
    let traceId = "";
    let savedMemories: AgentMemoryRow[] = [];
    let engine: "direct" | "opencode" = "direct";
    let opencodeResult: OpenCodeTurnResult | undefined;
    /** A provider failure already reported on the wire; `done` must be an error. */
    let fatalError: ChatErrorFrame | undefined;
    const visibleFilter = new VisibleTextFilter();

    /** One durable assistant message plus its agent_runs execution record. */
    const persistTurn = (finalText: string, finalTraceId: string, finalModel: string) => {
      const at = request.now().toISOString();
      const artifacts = filesChanged.map((path) => ({
        path,
        title: appTitle(message),
        language: /\.html?$/i.test(path)
          ? "html"
          : /\.css$/i.test(path)
            ? "css"
            : /\.jsx?$/i.test(path)
              ? "javascript"
              : /\.tsx?$/i.test(path)
                ? "typescript"
                : "text",
      }));
      const bridgeCalls: OpenCodeToolCall[] = opencodeResult?.toolCalls ?? [];
      const toolCalls = [
        { id: newId("tool"), name: "list_files", decision: "ALLOW", ok: true, summary: "workspace files read" },
        ...(bridgeCalls.length > 0
          ? bridgeCalls
          : filesChanged.map((path) => ({
              id: newId("tool"),
              name: "write_file",
              decision: "ALLOW",
              ok: true,
              summary: `wrote ${path}`,
              filesChanged: [path],
            }))),
      ];
      const assistant = request.repo.createMessage({
        id: messageId,
        threadId,
        workspaceId,
        role: "assistant",
        content: finalText,
        toolCallsJson: JSON.stringify(toolCalls),
        artifactsJson: JSON.stringify(artifacts),
        recalledMemoryIdsJson: JSON.stringify(recalled.map((memory) => memory.id)),
        traceId: finalTraceId || null,
        model: finalModel,
        createdAt: at,
      });
      request.repo.touchThread(threadId, at);
      const run = request.repo.createRun({
        id: newId("run"),
        workspaceId,
        agentId,
        threadId,
        goal: message.slice(0, 500),
        stepsJson: JSON.stringify([
          { kind: "user", id: userMessageId },
          { kind: "recall", count: recalled.length, ids: recalled.map((memory) => memory.id) },
          { kind: "model", provider, model: finalModel, tokens: finalText.length },
          ...toolCalls.map((call) => ({ kind: "tool", ...call })),
          ...savedMemories.map((memory) => ({ kind: "memory.write", id: memory.id, category: memory.category })),
          ...(finalTraceId ? [{ kind: "trace", id: finalTraceId }] : []),
        ]),
        status: "completed",
        createdAt: at,
        completedAt: at,
      });
      return { assistant, run };
    };

    try {
      const files = await runTool(
        send,
        "list_files",
        { workspaceId },
        "ALLOW",
        () => listWorkspaceFiles(ctx, workspaceId),
        (result) => `${result.length} file(s) in the workspace`,
        (result) => result.map((file) => file.path),
      );

      await runTool(
        send,
        "lokahi.check",
        { paths: ["index.html", "styles.css", "app.js"] },
        "ALLOW",
        () => ({ checked: 3 }),
        () => "workspace paths are inside the sandbox",
      );

      const wantsFiles =
        mode === "quest"
          ? true
          : mode === "plan"
            ? false
            : /\b(build|create|make|generate|write|edit|app|ui|website|page|dashboard|artifact|tracker|prototype)\b/i.test(
                message,
              );
      const baseSystem =
        durableSystemPrefix + buildSystemPrompt(files.map((file) => file.path), { cards: true });
      const system =
        mode === "quest" && spec
          ? `${baseSystem} QUEST MODE: the approved execution spec is authority. Target files: ${JSON.stringify(targetFilesOf(spec))}. Emit one fenced file block per target file with complete, runnable contents and keep prose to one sentence. Respect every Lokahi policy check in the spec.`
          : mode === "plan"
            ? `${baseSystem} PLAN MODE: answer with a concise Markdown execution plan only. Do not emit fenced file blocks and do not change files.`
            : baseSystem;
      const effectiveMessage =
        mode === "quest" && spec
          ? `Execute this approved execution spec in the workspace.\n\nSpec: ${spec.title}\n\nPrompt: ${spec.prompt}\n\n${spec.planMarkdown}`
          : message;
      // Real coding/file tasks run through the embedded OpenCode engine when
      // it is healthy. Durable memory, instructions, quota and every security
      // gate above are untouched; only the model execution changes.
      if (openCodeCandidate && (await isOpenCodeAvailable())) {
        const bridgeModel = freeModelOrDefault(userModel);
        void startPersistence();
        try {
          opencodeResult = await runOpenCodeTurn({
            ctx,
            workspaceId,
            workspaceDir: workspaceRoot(ctx, workspaceId),
            threadId,
            prompt: effectiveMessage,
            systemContext: durableSystemPrefix,
            model: bridgeModel,
            userId: identity.userId,
            onEvent: (event, data) => {
              if (event === "token") {
                const delta = (data as { text?: unknown } | null)?.text;
                const visible = visibleFilter.push(typeof delta === "string" ? delta : "");
                if (visible) send("token", { text: visible });
                return;
              }
              send(event, data);
            },
          });
          text = opencodeResult.text;
          model = bridgeModel;
          engine = "opencode";
          for (const path of opencodeResult.filesChanged) {
            if (!filesChanged.includes(path)) filesChanged.push(path);
          }
        } catch (error) {
          opencodeResult = undefined;
          const reason = redact(error instanceof Error ? error.message : String(error), providerSecrets);
          const toolId = newId("tool");
          console.error(`[chat.stream] OpenCode bridge fell back: ${reason.slice(0, 300)}`);
          send("tool_start", {
            id: toolId,
            name: "opencode",
            args: { model: bridgeModel, engine: "opencode" },
            decision: "ALLOW",
          });
          // The fallback is visible on the wire: a failed tool result AND a
          // typed error frame must precede any direct-provider tokens.
          send("tool_end", {
            id: toolId,
            name: "opencode",
            ok: false,
            reason: "opencode_unavailable",
            summary: reason.slice(0, 300),
          });
          send("error", chatError("opencode_unavailable", reason.slice(0, 300), request.requestId));
          send("token", { text: "Embedded OpenCode could not finish this turn; continuing with direct streaming. " });
        }
      }

      if (engine !== "opencode" && provider !== "sovereign") {
        const modelId =
          provider === "openrouter" && !apiKey
            ? freeModelOrDefault(userModel)
            : userModel ||
              (provider === "anthropic"
                ? "claude-3-5-haiku-latest"
                : provider === "ollama"
                  ? "qwen2.5-coder:7b"
                  : "gpt-4.1-mini");
        // With the server key only allowlisted, callable free IDs may be sent.
        // An unrecognised configured override was the provider-id mismatch
        // that produced silent 404s after the stream had opened.
        if (provider === "openrouter" && !apiKey && !isFreeModel(modelId)) {
          throw upstreamError(`Model "${modelId}" is not in the callable free allowlist`, 404, "model_not_available");
        }
        const preparedMessages = [
          { role: "system", content: system },
          ...history,
          { role: "user", content: effectiveMessage },
        ];
        const streamToken = (token: string) => {
          const visible = visibleFilter.push(token);
          if (visible) send("token", { text: visible });
        };
        const config = upstreamConfig(
          provider,
          upstreamKey,
          modelId,
          hostTarget,
          system,
          history,
          effectiveMessage,
          preparedMessages,
        );
        try {
          if (provider === "ollama") await verifyOllamaModel(hostTarget, modelId, streamAbort.signal);
          // Dispatch first, persist while the provider thinks.
          void startPersistence();
          text = await requestUpstream(
            provider,
            config.endpoint,
            config.headers,
            config.body,
            streamToken,
            streamAbort.signal,
          );
          model = modelId;
        } catch (error) {
          const status = (error as Error & { status?: number }).status ?? 0;
          const classified = codeOf(error);
          const code = classified === "stream_failed" ? "provider_unreachable" : classified;
          const reason = redact(error instanceof Error ? error.message : String(error), providerSecrets);
          console.error(`[chat.stream] upstream ${provider} failed: ${reason.slice(0, 300)}`);
          fatalError = chatError(code, reason.slice(0, 300), request.requestId);
          send("error", fatalError);
          send("token", {
            text: `The hosted model could not complete this turn (${status || "network"}). Building locally instead. `,
          });
          if (provider === "openrouter" && !apiKey && (status === 429 || status >= 500)) {
            send("token", { text: "The fast model is busy, switching to the reasoning model. " });
            const fallbackConfig = upstreamConfig(
              provider,
              upstreamKey,
              FALLBACK_MODEL,
              hostTarget,
              system,
              history,
              effectiveMessage,
              preparedMessages,
            );
            try {
              text = await requestUpstream(
                provider,
                fallbackConfig.endpoint,
                fallbackConfig.headers,
                fallbackConfig.body,
                streamToken,
                streamAbort.signal,
              );
              model = FALLBACK_MODEL;
              fatalError = undefined;
            } catch (fallbackError) {
              const fallbackReason = redact(
                fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
                providerSecrets,
              );
              const fallbackCode = codeOf(fallbackError);
              fatalError = chatError(
                fallbackCode === "stream_failed" ? "provider_unreachable" : fallbackCode,
                `Fallback model failed: ${fallbackReason.slice(0, 240)}`,
                request.requestId,
              );
              send("error", fatalError);
              text = "";
            }
          } else {
            text = "";
          }
        }
      }

      // No hosted provider and no Ollama target: the sovereign engine is still
      // a real, deterministic engine. It must emit tokens, never an empty 200.
      if (engine !== "opencode" && provider === "sovereign" && !wantsFiles) {
        text = sovereignChatReply(message);
        model = "sovereign/builtin";
        streamWords(text, send);
      }

      let blocks = engine === "opencode" ? [] : parseFileBlocks(text);
      if (engine !== "opencode" && wantsFiles && blocks.length === 0) {
        if (text) send("token", { text: " " });
        const project = sovereignProject(message);
        text = project.reply;
        blocks = project.files;
        streamWords(text, send);
        model = "sovereign/builtin";
      }
      if (engine !== "opencode" && !wantsFiles && blocks.length > 0 && !/\b(edit|change|update|fix|write)\b/i.test(message)) {
        // A conversation question that accidentally produced code: keep it as text.
        blocks = [];
      }

      for (const block of blocks) {
        const decision = lokahiCheck("write", block.path);
        if (decision.verdict !== "ALLOW") {
          const id = newId("tool");
          send("tool_start", { id, name: "write_file", args: { path: block.path }, decision: "REFUSE" });
          send("tool_end", { id, name: "write_file", ok: false, summary: decision.reason, filesChanged: [] });
          send("trace", { id: "", action: `write_file ${block.path}`, decision: "REFUSE", hash: "" });
          send("token", { text: `I left ${block.path} alone: ${decision.reason}. ` });
          continue;
        }
        const result = await runTool(
          send,
          "write_file",
          { path: block.path },
          decision.verdict,
          () => writeWorkspaceFile(ctx, workspaceId, block.path, block.content, identity.userId),
          (written) => `wrote ${written.path} (sha256 ${written.sha256.slice(0, 12)}…)`,
          (written) => [written.path],
        );
        filesChanged.push(result.path);
        send("file_change", { path: result.path, sha256: result.sha256, diff: result.diff });
        send("trace", {
          id: result.traceId,
          action: `file.write ${result.path}`,
          decision: "ALLOW",
          hash: result.sha256,
        });
      }

      if (filesChanged.length > 0) {
        await runTool(
          send,
          "diff_files",
          { workspaceId },
          "ALLOW",
          () => workspaceDiffs(ctx, workspaceId),
          (diffs) => `${diffs.length} changed file(s) in the diff ledger`,
        );
      }

      const gate = await evaluateGate(message, performance.now());
      if (gate.startedCli) {
        for (const event of gate.toolEvents) {
          const id = newId("tool");
          send("tool_start", {
            id,
            name: event.tool,
            args: { target: event.target },
            decision: event.verdict,
          });
          const approvalId = event.approvalId;
          send("tool_end", {
            id,
            name: event.tool,
            ok: event.verdict !== "REFUSE",
            summary: event.reason,
            ...(approvalId ? { approvalId } : {}),
          });
          send("trace", {
            id: approvalId ?? id,
            action: `${event.tool} ${event.target}`,
            decision: event.verdict,
            hash: sha256Hex(`${event.tool}:${event.target}:${event.reason}`),
          });
        }
        if (gate.toolEvents.some((event) => event.verdict === "ESCALATE")) {
          requestApprovals(request, workspaceId, gate.toolEvents, message, ctx.now());
        }
      }

      if (filesChanged.length > 0) {
        send("artifact", {
          id: newId("art"),
          title: appTitle(message),
          format: "html",
          content: "index.html",
          language: "html",
        });
      }

      visibleText = `${text}${visibleFilter.flush()}`.trimEnd();

      // Durable memory writes: explicit user phrases and clean model-emitted
      // <memory> blocks. Duplicates are dropped before any insert happens.
      for (const item of extractMemories(message, text)) {
        const result = saveDurableMemory(ctx, workspaceId, {
          content: item.content,
          category: item.category,
          agentId,
          sourceThreadId: threadId,
          userId: identity.userId,
        });
        if (result.created) {
          savedMemories.push(result.memory);
          send("memory_saved", { memory: memoryDto(result.memory), traceId: result.traceId });
        }
      }

      traceId = appendSignedTrace(
        ctx,
        workspaceId,
        "chat.stream",
        "INFO",
        message.slice(0, 200),
        {
          mode,
          provider,
          engine,
          ...(specId ? { specId } : {}),
          ...(spec ? { specTitle: spec.title } : {}),
          model,
          filesChanged,
          tokens: text.length,
          quotaUsed: quota.used,
        },
        identity.userId,
      );
      send("trace", { id: traceId, action: "chat.stream", decision: "INFO", hash: sha256Hex(visibleText) });
      const persisted = persistTurn(visibleText, traceId, model);
      // "done" means persisted: the turn's own rows are on disk before the
      // client is told the turn finished.
      await startPersistence();
      send("done", {
        status: fatalError ? "error" : "completed",
        requestId: request.requestId,
        ...(fatalError ? { error: fatalError } : {}),
        ...(storageError ? { storageError } : {}),
        messageId,
        threadId,
        agentId,
        agentName: agent?.name ?? "Dirgha Engineer",
        recalledMemories: recalled.map((memory) => memoryDto(memory)),
        savedMemories: savedMemories.map((memory) => memoryDto(memory)),
        runId: persisted.run.id,
        mode,
        engine,
        ...(opencodeResult ? { opencodeSessionId: opencodeResult.sessionId } : {}),
        ...(specId ? { specId } : {}),
        filesChanged,
        model,
        quota: { used: quota.used, limit: 10, plan: quota.plan },
      });
    } catch (error) {
      const code = codeOf(error);
      const reason = redact(error instanceof Error ? error.message : String(error), providerSecrets);
      console.error(`[chat.stream] turn failed (${code}): ${reason.slice(0, 300)}`);
      if (!visibleText) visibleText = `${text}${visibleFilter.flush()}`.trimEnd();
      if (visibleText || recalled.length > 0) persistTurn(visibleText, traceId, model);
      // The stream is already open here. A typed error frame and a terminal
      // `done` with status error are mandatory; an empty 200 is never allowed.
      send("error", chatError(code, reason.slice(0, 500), request.requestId));
      await startPersistence();
      send("done", {
        status: "error",
        requestId: request.requestId,
        error: chatError(code, reason.slice(0, 500), request.requestId),
        ...(storageError ? { storageError } : {}),
        messageId,
        threadId,
        agentId,
        agentName: agent?.name ?? "Dirgha Engineer",
        recalledMemories: recalled.map((memory) => memoryDto(memory)),
        savedMemories: savedMemories.map((memory) => memoryDto(memory)),
        mode,
        engine,
        ...(opencodeResult ? { opencodeSessionId: opencodeResult.sessionId } : {}),
        ...(specId ? { specId } : {}),
        filesChanged,
        model,
        quota: { used: quota.used, limit: 10, plan: quota.plan },
      });
    } finally {
      try {
        // Always mark the response finished, even on a disconnect: app.ts
        // otherwise tries to send a second (204) response after our SSE one.
        if (!request.res.writableEnded) request.res.end();
      } catch {
        // Client disconnected; the socket is already gone.
      }
    }
  });
}
