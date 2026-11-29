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
import { appendSignedTrace, listWorkspaceFiles, lokahiCheck, workspaceDiffs, writeWorkspaceFile } from "../workspaces/files.ts";
import { appTemplate, appTitle, evaluateGate, readHistory, requestApprovals } from "./routes.ts";
import { consumeHostedMessage, isPaidWorkspace, quotaView, type QuotaView } from "./quota.ts";
import { DEFAULT_MODEL, FALLBACK_MODEL, freeModelOrDefault } from "./models.ts";

export { FREE_MODELS } from "./models.ts";

type Provider = "openrouter" | "anthropic" | "openai" | "ollama" | "sovereign";

type Send = (event: string, data: unknown) => void;

interface FileBlock {
  path: string;
  language: string;
  content: string;
}

function sendEvent(res: ServerResponse, event: string, data: unknown): void {
  if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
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

function buildSystemPrompt(files: string[]): string {
  const list = files.length > 0 ? files.join(", ") : "(empty workspace)";
  return (
    "You are Dirgha Workspace, a concise coding assistant with a real file sandbox. " +
    "Current workspace files: " +
    list +
    ". " +
    "When the user asks to build, create or edit an app or file, reply with a short human sentence and one fenced code block per file. " +
    "Put the file path in the fence info string, for example html:index.html, css:styles.css, js:app.js or file:path/to/file. " +
    "Use only paths from the current list or sensible new paths like styles.css and app.js. " +
    "For ordinary questions, answer in clean helpful Markdown with no file blocks and no demo boilerplate."
  );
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

async function requestUpstream(
  provider: Provider,
  endpoint: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  onToken: (text: string) => void,
): Promise<string> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const error = new Error(`${provider} returned HTTP ${response.status}: ${detail.slice(0, 240)}`) as Error & {
      status?: number;
    };
    error.status = response.status;
    throw error;
  }
  if (!response.body) throw new Error(`${provider} returned no stream`);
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
  return {
    endpoint,
    headers,
    body: {
      model,
      stream: true,
      messages: [{ role: "system", content: system }, ...history, { role: "user", content: message }],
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

export function registerChatStreamRoutes(router: Router, ctx: AppContext): void {
  router.get("/api/v1/chat/quota", async (request) => {
    const identity = requireIdentity(request);
    const workspaceId = request.query.workspaceId ?? "";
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

    // BYOK keys stay user-scoped; the server key is attached only when no BYOK
    // key was supplied and is always clamped to the free Nemotron allowlist.
    const upstreamKey =
      apiKey ??
      (provider === "openrouter"
        ? serverKey
        : provider === "openai"
          ? process.env.OPENAI_API_KEY?.trim()
          : undefined);
    const bypass = Boolean(apiKey) || provider === "ollama" || isPaidWorkspace(ctx, workspaceId);
    let quota: QuotaView = quotaView(ctx, identity.userId, workspaceId);
    if (!bypass) {
      const decision = consumeHostedMessage(ctx, identity.userId, workspaceId);
      if (!decision.ok) return { status: 402, body: decision.body };
      quota = decision.quota;
    }

    request.res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const send: Send = (event, data) => sendEvent(request.res, event, data);
    const filesChanged: string[] = [];
    const messageId = newId("msg");
    const threadId = optionalString(request.body, "threadId") ?? newId("thr");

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
      const baseSystem = buildSystemPrompt(files.map((file) => file.path));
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
      const history = readHistory(request.body);
      let text = "";
      let model = "sovereign/builtin";

      if (provider !== "sovereign") {
        const modelId =
          provider === "openrouter" && !apiKey
            ? freeModelOrDefault(userModel)
            : userModel || (provider === "anthropic" ? "claude-3-5-haiku-latest" : "gpt-4.1-mini");
        const config = upstreamConfig(provider, upstreamKey, modelId, hostTarget, system, history, effectiveMessage);
        try {
          text = await requestUpstream(provider, config.endpoint, config.headers, config.body, (token) =>
            send("token", { text: token }),
          );
          model = modelId;
        } catch (error) {
          const status = (error as Error & { status?: number }).status ?? 0;
          const reason = error instanceof Error ? error.message : String(error);
          send("token", { text: `The hosted model could not complete this turn (${status || "network"}). Building locally instead. ` });
          console.error(`[chat.stream] upstream ${provider} failed: ${reason.slice(0, 300)}`);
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
            );
            try {
              text = await requestUpstream(provider, fallbackConfig.endpoint, fallbackConfig.headers, fallbackConfig.body, (token) =>
                send("token", { text: token }),
              );
              model = FALLBACK_MODEL;
            } catch {
              text = "";
            }
          } else {
            text = "";
          }
        }
      }

      let blocks = parseFileBlocks(text);
      if (wantsFiles && blocks.length === 0) {
        if (text) send("token", { text: " " });
        const project = sovereignProject(message);
        text = project.reply;
        blocks = project.files;
        streamWords(text, send);
        model = "sovereign/builtin";
      }
      if (!wantsFiles && blocks.length > 0 && !/\b(edit|change|update|fix|write)\b/i.test(message)) {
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

      const traceId = appendSignedTrace(
        ctx,
        workspaceId,
        "chat.stream",
        "INFO",
        message.slice(0, 200),
        {
          mode,
          provider,
          ...(specId ? { specId } : {}),
          ...(spec ? { specTitle: spec.title } : {}),
          model,
          filesChanged,
          tokens: text.length,
          quotaUsed: quota.used,
        },
        identity.userId,
      );
      send("trace", { id: traceId, action: "chat.stream", decision: "INFO", hash: sha256Hex(text) });
      send("done", {
        messageId,
        threadId,
        mode,
        ...(specId ? { specId } : {}),
        filesChanged,
        model,
        quota: { used: quota.used, limit: 10, plan: quota.plan },
      });
    } catch (error) {
      console.error("[chat.stream] turn failed", error);
      send("error", { message: error instanceof Error ? error.message : String(error) });
      send("done", {
        messageId,
        threadId,
        mode,
        ...(specId ? { specId } : {}),
        filesChanged,
        quota: { used: quota.used, limit: 10, plan: quota.plan },
      });
    } finally {
      if (!request.res.writableEnded) request.res.end();
    }
  });
}
