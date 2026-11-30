/**
 * Embedded OpenCode v2 bridge for Dirgha's SSE chat endpoint.
 *
 * Zero npm dependencies: plain Node `fetch` against the headless OpenCode
 * server on the Docker bridge network. Credentials are read from the process
 * environment and are never logged or echoed into an SSE event.
 *
 * The bridge drives a real multi-step OpenCode turn: it reuses one session per
 * chat thread, streams real tool calls into Dirgha's SSE vocabulary, applies
 * Dirgha's own Lokahi policy to every resulting file change, and writes files
 * through the normal signed sandbox writer so the Diff tab and trace ledger
 * stay authoritative. If OpenCode is unavailable, errors or overruns its
 * budget, it throws `OpenCodeBridgeError` so the caller can fall back to the
 * ordinary direct model stream.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { AppContext } from "../http/context.ts";
import { deleteWorkspaceFile, listWorkspaceFiles, lokahiCheck, seedWorkspaceBaselines, writeWorkspaceFile } from "../workspaces/files.ts";
import { newId } from "../lib/crypto.ts";
import { DEFAULT_MODEL } from "./models.ts";

export type OpenCodeEngine = "opencode";

export interface OpenCodeToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  decision: string;
  ok: boolean;
  summary: string;
  filesChanged?: string[];
}

export interface OpenCodeTurnArgs {
  ctx: AppContext;
  workspaceId: string;
  /** Host path: /data/workspaces/<id>, mounted as /workspaces/<id> in OpenCode. */
  workspaceDir: string;
  threadId: string;
  prompt: string;
  systemContext: string;
  model?: string;
  userId: string;
  onEvent: (event: string, data: unknown) => void;
}

export interface OpenCodeTurnResult {
  text: string;
  toolCalls: OpenCodeToolCall[];
  filesChanged: string[];
  engine: OpenCodeEngine;
  sessionId: string;
}

export class OpenCodeBridgeError extends Error {
  readonly kind = "opencode_bridge" as const;
  constructor(message: string) {
    super(message);
    this.name = "OpenCodeBridgeError";
  }
}

export function isOpenCodeBridgeError(error: unknown): boolean {
  return error instanceof OpenCodeBridgeError || (error as { kind?: string } | null)?.kind === "opencode_bridge";
}

const HEALTH_TTL_MS = 10_000;
const HEALTH_TIMEOUT_MS = 2_000;
const SESSION_TIMEOUT_MS = 8_000;
const PROMPT_TIMEOUT_MS = 8_000;
const TURN_TIMEOUT_MS = 240_000;
const POLL_INTERVAL_MS = 400;

let healthCache: { at: number; ok: boolean } | null = null;
const threadSessions = new Map<string, string>();

interface ToolState {
  status?: string;
  input?: unknown;
  content?: Array<{ type?: string; text?: string }>;
  error?: { type?: string; message?: string } | string;
}

interface TranscriptPart {
  type?: string;
  text?: string;
  name?: string;
  id?: string;
  state?: ToolState;
}

interface TranscriptMessage {
  id?: string;
  type?: string;
  role?: string;
  time?: { created?: number };
  outcome?: string;
  content?: TranscriptPart[];
}

function baseUrl(): string {
  const value = process.env.OPENCODE_BASE_URL?.trim();
  return (value || "http://opencode:4196").replace(/\/+$/, "");
}

function credentials(): { username: string; password: string } | null {
  const username = process.env.OPENCODE_SERVER_USERNAME?.trim();
  const password = process.env.OPENCODE_SERVER_PASSWORD;
  if (!username || !password) return null;
  return { username, password };
}

function authHeaders(): Record<string, string> {
  const pair = credentials();
  if (!pair) throw new OpenCodeBridgeError("OpenCode credentials are not configured");
  const token = Buffer.from(`${pair.username}:${pair.password}`, "utf8").toString("base64");
  return { authorization: `Basic ${token}` };
}

function endpoint(path: string): string {
  return `${baseUrl()}${path}`;
}

async function getJson(path: string, timeoutMs = SESSION_TIMEOUT_MS): Promise<any> {
  const response = await fetch(endpoint(path), {
    headers: authHeaders(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new OpenCodeBridgeError(`OpenCode ${path} returned HTTP ${response.status}`);
  return (await response.json()) as any;
}

async function postJson(path: string, body: unknown, timeoutMs = SESSION_TIMEOUT_MS): Promise<any> {
  const response = await fetch(endpoint(path), {
    method: "POST",
    headers: { ...authHeaders(), "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new OpenCodeBridgeError(`OpenCode ${path} returned HTTP ${response.status}: ${detail.slice(0, 160)}`);
  }
  return (await response.json().catch(() => ({}))) as any;
}

/** Cached 10s health probe. Returns false (never throws) when unavailable. */
export async function isOpenCodeAvailable(): Promise<boolean> {
  const now = Date.now();
  if (healthCache && now - healthCache.at < HEALTH_TTL_MS) return healthCache.ok;
  let ok = false;
  try {
    if (credentials()) {
      const response = await fetch(endpoint("/api/info"), {
        headers: authHeaders(),
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      ok = response.ok;
      if (ok) await response.body?.cancel().catch(() => undefined);
    }
  } catch {
    ok = false;
  }
  healthCache = { at: now, ok };
  return ok;
}

function clampedModel(model: string | undefined): string {
  const candidate = model?.trim() || "";
  if (candidate.endsWith(":free")) return candidate;
  return DEFAULT_MODEL.endsWith(":free") ? DEFAULT_MODEL : "nvidia/nemotron-3.5-lightning:free";
}

function openCodeWorkspace(workspaceId: string): string {
  if (!workspaceId || workspaceId.includes("..") || workspaceId.includes("/") || workspaceId.includes("\\")) {
    throw new OpenCodeBridgeError("Invalid workspace id for OpenCode session");
  }
  return `/workspaces/${workspaceId}`;
}

async function sessionFor(args: OpenCodeTurnArgs, model: string): Promise<{ id: string; created: boolean }> {
  const cached = threadSessions.get(args.threadId);
  if (cached) {
    try {
      const existing = await getJson(`/api/session/${encodeURIComponent(cached)}`, 4_000);
      if (existing?.data?.id === cached) return { id: cached, created: false };
    } catch {
      threadSessions.delete(args.threadId);
    }
  }
  const created = await postJson(
    "/api/session",
    {
      title: `dirgha-${args.threadId}`,
      model: { providerID: "openrouter", id: model },
      location: { directory: openCodeWorkspace(args.workspaceId) },
    },
    SESSION_TIMEOUT_MS,
  );
  const id = typeof created?.data?.id === "string" ? created.data.id : "";
  if (!id) throw new OpenCodeBridgeError("OpenCode did not return a session id");
  threadSessions.set(args.threadId, id);
  return { id, created: true };
}

/** Recursive snapshot of the real sandbox, keyed by workspace-relative path. */
function snapshot(root: string): Map<string, string> {
  const files = new Map<string, string>();
  if (!existsSync(root)) return files;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          files.set(full.slice(root.length + 1).split("\\").join("/"), readFileSync(full, "utf8"));
        } catch {
          // unreadable files are skipped; OpenCode still sees them
        }
      }
    }
  };
  walk(root);
  return files;
}

/**
 * Last-resort redaction: never let an env-style assignment reach an SSE event
 * or a persisted message, even if an agent quoted a secret file through a tool.
 */
function scrub(value: string, secrets: readonly string[] = []): string {
  let out = value.replace(/^[A-Za-z_][A-Za-z0-9_]*=[^\r\n]*/gm, "[redacted]");
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join("[redacted]");
  }
  return out;
}

/** Values found in protected files of this sandbox; never emitted to SSE. */
function secretValues(root: string): string[] {
  const values = new Set<string>();
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  for (const name of names) {
    if (
      !/(^|\.)env(\.|$)/i.test(name) &&
      !/\.(pem|p12|pfx|key)$/i.test(name) &&
      !/^id_rsa/i.test(name)
    ) {
      continue;
    }
    try {
      for (const line of readFileSync(join(root, name), "utf8").split(/\r?\n/)) {
        const match = /^[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*)$/.exec(line.trim());
        if (!match) continue;
        const value = (match[1] ?? "").trim().replace(/^["']|["']$/g, "");
        if (value.length >= 4) values.add(value);
      }
    } catch {
      // An unreadable protected file cannot leak bytes through this path.
    }
  }
  return Array.from(values).sort((a, b) => b.length - a.length);
}

function safeArgs(toolName: string, input: unknown, secrets: readonly string[] = []): Record<string, unknown> {
  const record = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const args: Record<string, unknown> = {};
  const path = typeof record.path === "string" ? record.path : typeof record.file === "string" ? record.file : undefined;
  if (path !== undefined) args.path = path.slice(0, 500);
  if (toolName === "bash" || toolName === "shell") {
    const command = typeof record.command === "string" ? record.command : "";
    args.command = scrub(command, secrets).slice(0, 300);
  }
  if (typeof record.pattern === "string") args.pattern = record.pattern.slice(0, 300);
  return args;
}

function toolName(raw: string): string {
  const name = raw.toLowerCase();
  if (["read", "edit", "write", "grep", "glob", "bash", "shell", "list", "ls"].includes(name)) {
    return name === "shell" ? "bash" : name === "ls" ? "list" : name;
  }
  return name || "tool";
}

function determineDecision(name: string, args: Record<string, unknown>, failed: boolean, summary: string): string {
  const path = typeof args.path === "string" ? args.path : "";
  if (path) {
    const operation = name === "write" || name === "edit" ? "write" : name === "bash" ? "shell" : "read";
    if (lokahiCheck(operation as "read" | "write", path).verdict === "REFUSE") return "REFUSE";
  }
  if (failed && /denied|refus|forbidden|not allowed|blocked|lokahi/i.test(summary)) return "REFUSE";
  return failed ? "DENY" : "ALLOW";
}

function summaryOf(part: TranscriptPart, name: string, callArgs: Record<string, unknown>, secrets: readonly string[]): string {
  const state = part.state ?? {};
  if (state.status === "error") {
    const error = state.error;
    const message = typeof error === "string" ? error : (error?.message ?? "tool failed");
    return scrub(message, secrets).replace(/\s+/g, " ").slice(0, 300);
  }
  // Deliberately do not echo tool output: a shell cat of a protected file
  // could otherwise put secret bytes into an SSE summary.
  const path = typeof callArgs.path === "string" ? callArgs.path : "";
  return path ? `${name} on ${path}` : `${name} completed`;
}

/**
 * Performs one real, multi-step OpenCode turn. Throws on any failure so the
 * caller can fall back; never prints credentials or file contents.
 */
export async function runOpenCodeTurn(args: OpenCodeTurnArgs): Promise<OpenCodeTurnResult> {
  if (!credentials()) throw new OpenCodeBridgeError("OpenCode credentials are not configured");
  mkdirSync(args.workspaceDir, { recursive: true });
  // Seed the sandbox bookkeeping so the before/after diff ledger is stable.
  listWorkspaceFiles(args.ctx, args.workspaceId);
  const root = realpathSync(args.workspaceDir);
  const secrets = secretValues(root);
  const before = snapshot(root);
  // Anchor the diff ledger at the bytes present before the agent starts, so
  // the Diff tab shows the agent's actual red/green edit instead of "created".
  seedWorkspaceBaselines(args.ctx, args.workspaceId, Array.from(before.keys()));
  const model = clampedModel(args.model);

  const session = await sessionFor(args, model);
  const promptText =
    `${args.systemContext.replace(/\s+$/, "")}\n\n${args.prompt}\n\n` +
    "Before you finish, run any tests you created or changed and fix every failure; " +
    "leave the workspace with a passing test command (exit code 0).";

  // On a reused thread, only this turn's new messages may produce events.
  let priorIds = new Set<string>();
  try {
    const prior = await getJson(`/api/session/${encodeURIComponent(session.id)}/message`, 4_000);
    if (Array.isArray(prior?.data)) {
      priorIds = new Set(
        (prior.data as TranscriptMessage[]).map((message) => message.id).filter((id): id is string => typeof id === "string"),
      );
    }
  } catch {
    priorIds = new Set();
  }

  await postJson(
    `/api/session/${encodeURIComponent(session.id)}/prompt`,
    { text: promptText },
    PROMPT_TIMEOUT_MS,
  );

  const toolCalls: OpenCodeToolCall[] = [];
  const started = new Set<string>();
  const finished = new Set<string>();
  const textSeen = new Map<string, number>();
  let done = false;

  const processTranscript = (payload: any, emitTokens: boolean, secrets: readonly string[]): string => {
    const messages = Array.isArray(payload?.data) ? (payload.data as TranscriptMessage[]) : [];
    const chronological = messages.slice().reverse();
    let assembled = "";
    for (const message of chronological) {
      if (message.id && priorIds.has(message.id)) continue;
      if (message.type !== "assistant" && message.role !== "assistant") continue;
      const parts = Array.isArray(message.content) ? message.content : [];
      let visible = "";
      for (const part of parts) {
        if (part.type === "text" && typeof part.text === "string") visible += part.text;
      }
      if (visible) assembled += scrub(visible, secrets);
      if (emitTokens && message.id && visible.length > (textSeen.get(message.id) ?? 0)) {
        const delta = scrub(visible.slice(textSeen.get(message.id) ?? 0), secrets);
        textSeen.set(message.id, visible.length);
        if (delta) args.onEvent("token", { text: delta });
      }
      for (const part of parts) {
        if (part.type !== "tool" || !part.id) continue;
        const name = toolName(part.name ?? "tool");
        const callArgs = safeArgs(name, part.state?.input, secrets);
        const failed = part.state?.status === "error";
        const summary = summaryOf(part, name, callArgs, secrets);
        const decision = determineDecision(name, callArgs, failed, summary);
        if (!started.has(part.id)) {
          started.add(part.id);
          args.onEvent("tool_start", { id: part.id, name, args: callArgs, decision });
        }
        if (!finished.has(part.id) && part.state?.status !== "streaming" && part.state?.status !== "running") {
          finished.add(part.id);
          // safeArgs only ever sets a string path; the narrowing is what lets the
          // wire contract promise string[] to the console UI.
          const changedPath = typeof callArgs.path === "string" ? callArgs.path : undefined;
          args.onEvent("tool_end", {
            id: part.id,
            name,
            ok: !failed && decision !== "REFUSE",
            summary,
            decision,
            ...(changedPath ? { filesChanged: [changedPath] } : {}),
          });
          toolCalls.push({
            id: part.id,
            name,
            args: callArgs,
            decision,
            ok: !failed && decision !== "REFUSE",
            summary,
            ...(changedPath ? { filesChanged: [changedPath] } : {}),
          });
        }
      }
    }
    return assembled;
  };

  const poll = (async () => {
    while (!done) {
      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, POLL_INTERVAL_MS));
      if (done) break;
      try {
        const payload = await getJson(`/api/session/${encodeURIComponent(session.id)}/message`, 4_000);
        processTranscript(payload, true, secrets);
      } catch {
        // transient poll failures are harmless; the final read is authoritative
      }
    }
  })().catch(() => undefined);

  let finalText = "";
  try {
    const waitResponse = await fetch(endpoint(`/api/experimental/session/${encodeURIComponent(session.id)}/wait`), {
      method: "POST",
      headers: authHeaders(),
      signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
    });
    if (!waitResponse.ok && waitResponse.status !== 204) {
      throw new OpenCodeBridgeError(`OpenCode wait returned HTTP ${waitResponse.status}`);
    }
  } catch (error) {
    done = true;
    await poll.catch(() => undefined);
    if (isOpenCodeBridgeError(error)) throw error;
    throw new OpenCodeBridgeError("OpenCode turn exceeded its 55s budget");
  }
  done = true;
  await poll.catch(() => undefined);

  const finalPayload = await getJson(`/api/session/${encodeURIComponent(session.id)}/message`, 8_000);
  finalText = processTranscript(finalPayload, false, secrets).trim();

  const after = snapshot(root);
  const filesChanged: string[] = [];
  const changedPaths = Array.from(new Set([...before.keys(), ...after.keys()])).sort();
  for (const path of changedPaths) {
    const previous = before.get(path);
    const current = after.get(path);
    if (previous === current) continue;
    const writeDecision = lokahiCheck(current === undefined ? "delete" : "write", path);
    if (writeDecision.verdict === "REFUSE") {
      const id = newId("tool");
      args.onEvent("tool_start", { id, name: "write_file", args: { path }, decision: "REFUSE" });
      args.onEvent("tool_end", {
        id,
        name: "write_file",
        ok: false,
        decision: "REFUSE",
        summary: writeDecision.reason,
        filesChanged: [],
      });
      toolCalls.push({
        id,
        name: "write_file",
        args: { path },
        decision: "REFUSE",
        ok: false,
        summary: writeDecision.reason,
        filesChanged: [],
      });
      continue;
    }
    if (current === undefined) {
      deleteWorkspaceFile(args.ctx, args.workspaceId, path, args.userId);
      args.onEvent("file_change", { path, sha256: "", diff: `--- a/${path}\n+++ b/${path}\n`, status: "deleted" });
    } else {
      const written = writeWorkspaceFile(args.ctx, args.workspaceId, path, current, args.userId);
      if (!filesChanged.includes(written.path)) filesChanged.push(written.path);
      args.onEvent("file_change", { path: written.path, sha256: written.sha256, diff: written.diff, status: "modified" });
    }
  }

  if (!finalText && toolCalls.length === 0) {
    throw new OpenCodeBridgeError("OpenCode returned no assistant turn");
  }
  return { text: finalText, toolCalls, filesChanged, engine: "opencode", sessionId: session.id };
}
