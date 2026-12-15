/**
 * ACP sessions hosted by the control plane.
 *
 * One session is one agent process, one working directory and one trace. The
 * agent's permission requests are the only path by which it can act, and every
 * one of them goes through `AcpGate`; the session's trace records what the agent
 * tried and what the gate answered. Updates are mapped onto the console's
 * existing chat SSE events (`token`, `tool_start`, `tool_end`, `trace`,
 * `file_change`, `done`, `error`), so no new client rendering is needed.
 */

import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

import type { AppContext } from "../http/context.ts";
import { canonicalizeJcs, newId, signCanonical } from "../lib/crypto.ts";
import { getOrCreateKey, loadPrivateKey } from "../policies/keys.ts";
import { traceEntryHash, verifyTraceBundle, TRACE_SCHEMA_VERSION } from "../traces/verify.ts";
import type { AcpGate, GateDecision } from "./gate.ts";
import { canonicalToolName, type AcpToolIntent } from "./engine.ts";
import {
  ACP_METHODS,
  ACP_OPTIONS,
  ACP_PROTOCOL_VERSION,
  AcpProtocolError,
  AcpRpcError,
  ACP_ERRORS,
  promptText,
  type AcpInitializeResult,
  type AcpPermissionRequest,
  type AcpPromptResult,
  type AcpSessionUpdateNotification,
} from "./protocol.ts";
import { AcpTransport, type AcpAgentCommand } from "./transport.ts";

export interface TraceEntryDraft {
  seq: number;
  ts: string;
  kind: "manifest" | "policy_decision" | "approval" | "note";
  subject: string;
  verdict: "ALLOW" | "REFUSE" | "ESCALATE" | "APPROVED" | "INFO";
  reason: string;
  detail: Record<string, unknown> | null;
  prevHash: string;
  hash: string;
}

export type AcpSessionPhase = "starting" | "ready" | "busy" | "closed" | "failed";

export interface AcpSessionSnapshot {
  id: string;
  workspaceId: string;
  cwd: string;
  agent: string;
  phase: AcpSessionPhase;
  createdAt: string;
  lastActivityAt: string;
  turns: number;
  traceId: string;
  traceEntryCount: number;
  sealedTraceRowId: string | null;
  failure: string | null;
}

export type SessionEvent = (event: string, data: unknown) => void;

interface Session {
  id: string;
  workspaceId: string;
  userId: string;
  cwd: string;
  agent: AcpAgentCommand;
  phase: AcpSessionPhase;
  createdAt: string;
  lastActivityAt: string;
  turns: number;
  traceId: string;
  entries: TraceEntryDraft[];
  sealedTraceRowId: string | null;
  failure: string | null;
  transport: AcpTransport | null;
  acpSessionId: string | null;
  subscribers: Set<SessionEvent>;
  busy: boolean;
  agentInfo: string;
}

export interface AcpHostOptions {
  cliRoot: string;
  agent: AcpAgentCommand;
  agentEnv: Record<string, string>;
  /** Where a session may work when the caller names no directory. */
  defaultCwd: string;
  allowCustomCwd: boolean;
  sessionTtlMs: number;
  maxSessions: number;
  requestTimeoutMs: number;
}

const MAX_TRACE_ENTRIES = 5000;

export class AcpHost {
  private readonly sessions = new Map<string, Session>();
  private readonly reaper: ReturnType<typeof setInterval>;

  private readonly ctx: AppContext;
  private readonly gate: AcpGate;
  private readonly options: AcpHostOptions;

  constructor(ctx: AppContext, gate: AcpGate, options: AcpHostOptions) {
    this.ctx = ctx;
    this.gate = gate;
    this.options = options;
    this.reaper = setInterval(() => this.reap(), Math.min(60_000, options.sessionTtlMs));
    this.reaper.unref?.();
  }

  /** Resolve a caller-supplied directory and prove it exists and is a directory. */
  resolveCwd(requested: string | undefined): string {
    if (requested && !this.options.allowCustomCwd) {
      throw new AcpRpcError(ACP_ERRORS.invalidParams, "custom working directories are disabled by the operator");
    }
    const cwd = resolve(requested?.trim() || this.options.defaultCwd);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new AcpRpcError(ACP_ERRORS.invalidParams, `working directory does not exist: ${cwd}`);
    }
    return cwd;
  }

  list(): AcpSessionSnapshot[] {
    return [...this.sessions.values()].map((session) => this.snapshot(session));
  }

  get(id: string): AcpSessionSnapshot | null {
    const session = this.sessions.get(id);
    return session ? this.snapshot(session) : null;
  }

  /** Open the process, negotiate, and create the agent-side session. */
  async create(input: {
    workspaceId: string;
    userId: string;
    cwd: string;
  }): Promise<AcpSessionSnapshot> {
    if (this.sessions.size >= this.options.maxSessions) {
      throw new AcpRpcError(
        ACP_ERRORS.internalError,
        `the host is at its ${this.options.maxSessions}-session limit; close one first`,
      );
    }
    const agent = this.options.agent;
    const session: Session = {
      id: newId("acp"),
      workspaceId: input.workspaceId,
      userId: input.userId,
      cwd: input.cwd,
      agent,
      phase: "starting",
      createdAt: this.ctx.now().toISOString(),
      lastActivityAt: this.ctx.now().toISOString(),
      turns: 0,
      traceId: randomUUID(),
      entries: [],
      sealedTraceRowId: null,
      failure: null,
      transport: null,
      acpSessionId: null,
      subscribers: new Set(),
      busy: false,
      agentInfo: `${agent.command} ${agent.args.join(" ")}`.trim(),
    };
    this.sessions.set(session.id, session);
    this.appendEntry(session, {
      kind: "manifest",
      subject: `acp-agent ${agent.command}`,
      verdict: "INFO",
      reason: "ACP agent session opened by the control plane",
      detail: { agent: session.agentInfo, cwd: session.cwd, acpProtocolVersion: ACP_PROTOCOL_VERSION },
    });

    const transport = new AcpTransport(
      { command: agent.command, args: agent.args },
      { cwd: session.cwd, env: this.options.agentEnv, requestTimeoutMs: this.options.requestTimeoutMs },
      {
        onNotification: (method, params) => this.onNotification(session, method, params),
        onRequest: (method, params) => this.onRequest(session, method, params),
        onStderr: (chunk) => this.emit(session, "stderr", { text: chunk.slice(0, 2000) }),
        onExit: (code, signal) => {
          if (session.phase === "closed") return;
          session.phase = "failed";
          session.failure = `agent exited (code ${code ?? "null"}, signal ${signal ?? "none"})`;
          this.emit(session, "error", { code: "agent_exited", message: session.failure, retryable: false });
          this.sealTrace(session);
        },
        onFatal: (error) => this.fail(session, error),
      },
    );
    session.transport = transport;

    try {
      const init = await transport.request<AcpInitializeResult>(
        ACP_METHODS.initialize,
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "dirgha-control-plane", version: "0.1.0" },
        },
        this.options.requestTimeoutMs,
      );
      session.agentInfo = `${init.agentInfo?.name ?? agent.command}${init.agentInfo?.version ? ` ${init.agentInfo.version}` : ""}`;
      const created = await transport.request<{ sessionId: string }>(
        ACP_METHODS.sessionNew,
        { cwd: session.cwd, mcpServers: [] },
        this.options.requestTimeoutMs,
      );
      if (!created || typeof created.sessionId !== "string") {
        throw new AcpProtocolError("agent returned no sessionId for session/new");
      }
      session.acpSessionId = created.sessionId;
      session.phase = "ready";
      this.appendEntry(session, {
        kind: "note",
        subject: `acp session ${created.sessionId}`,
        verdict: "INFO",
        reason: `agent handshake complete (ACP ${init.protocolVersion})`,
        detail: { agent: session.agentInfo, protocolVersion: init.protocolVersion },
      });
      return this.snapshot(session);
    } catch (error) {
      this.fail(session, error);
      this.sealTrace(session);
      throw error;
    }
  }

  subscribe(id: string, listener: SessionEvent): (() => void) | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    session.subscribers.add(listener);
    return () => session.subscribers.delete(listener);
  }

  /** Send one prompt and wait for the turn to end. */
  async prompt(id: string, text: string): Promise<{ stopReason: string; traceId: string }> {
    const session = this.require(id);
    if (session.phase === "closed") throw new AcpRpcError(ACP_ERRORS.invalidRequest, "session is closed");
    if (session.busy) throw new AcpRpcError(ACP_ERRORS.invalidRequest, "this session is already running a turn");
    if (!session.transport || !session.acpSessionId) {
      throw new AcpRpcError(ACP_ERRORS.internalError, "session is not ready");
    }
    session.busy = true;
    session.phase = "busy";
    session.lastActivityAt = this.ctx.now().toISOString();
    const transport = session.transport;
    try {
      const result = await transport.request<AcpPromptResult>(
        ACP_METHODS.sessionPrompt,
        { sessionId: session.acpSessionId, prompt: [{ type: "text", text }] },
        Math.max(this.options.requestTimeoutMs, 10 * 60_000),
      );
      session.turns += 1;
      session.phase = "ready";
      this.emit(session, "done", {
        stopReason: result?.stopReason ?? "end_turn",
        traceId: session.traceId,
        turns: session.turns,
      });
      return { stopReason: result?.stopReason ?? "end_turn", traceId: session.traceId };
    } catch (error) {
      // A fatal transport error already marked the session failed; do not
      // pretend a session that can no longer talk to its agent is ready.
      // Only a busy session returns to ready; a closed or failed one stays that way.
      if (session.phase === "busy") session.phase = "ready";
      const message =
        error instanceof AcpRpcError || error instanceof AcpProtocolError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      this.emit(session, "error", { code: "turn_failed", message, retryable: true });
      throw error;
    } finally {
      session.busy = false;
      session.lastActivityAt = this.ctx.now().toISOString();
    }
  }

  /** Cancel the turn, kill the agent, seal the trace. */
  async abort(id: string): Promise<AcpSessionSnapshot> {
    const session = this.require(id);
    if (session.transport && session.acpSessionId) {
      session.transport.notify(ACP_METHODS.sessionCancel, { sessionId: session.acpSessionId });
      // A graceful cancel is a courtesy; the kill below is the guarantee.
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const sealed = this.sealTrace(session);
    // Closed first: the agent's exit event must not reclassify a deliberate
    // abort as a failure.
    session.phase = "closed";
    await session.transport?.close("aborted by the console");
    session.subscribers.clear();
    return { ...this.snapshot(session), sealedTraceRowId: sealed };
  }

  /** Close sessions that have sat idle past their lifetime. */
  reap(): number {
    const now = Date.now();
    let closed = 0;
    for (const session of this.sessions.values()) {
      if (session.phase === "closed") continue;
      const idleFor = now - Date.parse(session.lastActivityAt);
      if (idleFor < this.options.sessionTtlMs) continue;
      closed += 1;
      void this.abort(session.id).catch(() => undefined);
    }
    return closed;
  }

  async shutdown(): Promise<void> {
    clearInterval(this.reaper);
    await Promise.all([...this.sessions.values()].map((session) => this.abort(session.id).catch(() => undefined)));
  }

  // ── agent → client requests ────────────────────────────────────────────

  private async onRequest(session: Session, method: string, params: unknown): Promise<unknown> {
    if (method !== ACP_METHODS.requestPermission) {
      throw new AcpRpcError(ACP_ERRORS.methodNotFound, `this client does not implement ${method}`);
    }
    const request = params as AcpPermissionRequest;
    const toolCall = (request?.toolCall ?? {}) as Record<string, unknown>;
    const options = Array.isArray(request?.options) ? request.options : ACP_OPTIONS;
    const intent = canonicalToolName(toolCall);
    const toolCallId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : newId("call");

    this.emit(session, "tool_start", {
      id: toolCallId,
      tool: intent.tool,
      title: typeof toolCall.title === "string" ? toolCall.title : intent.tool,
      status: "pending",
      arguments: intent.input,
    });

    const decision = await this.gate.decide({
      intent,
      cwd: session.cwd,
      workspaceId: session.workspaceId,
      requestedBy: session.userId,
      onApproval: (approval) => {
        this.emit(session, "trace", {
          type: "approval.requested",
          approvalId: approval.id,
          tool: approval.tool,
          target: approval.target,
          expiresAt: approval.expiresAt,
          ttlSeconds: approval.ttlSeconds,
        });
      },
    });

    this.recordDecision(session, toolCallId, intent, decision);

    if (decision.verdict === "ALLOW") {
      const allow = options.find((option) => option.kind === "allow_once" || option.kind === "allow_always");
      return {
        outcome: { outcome: "selected", optionId: allow?.optionId ?? "allow-once" },
        _meta: { dirgha: { verdict: "ALLOW", ruleId: decision.ruleId, reason: decision.reason } },
      };
    }
    const reject = options.find((option) => option.kind === "reject_once" || option.kind === "reject_always");
    // The reason travels with the denial so the agent can adapt rather than
    // retry the same call: ACP has no message field, so it rides in `_meta`.
    return {
      outcome: { outcome: "selected", optionId: reject?.optionId ?? "reject-once" },
      _meta: {
        dirgha: {
          verdict: "REFUSE",
          ruleId: decision.ruleId,
          reason: decision.reason,
          approvalId: decision.approvalId ?? null,
        },
      },
    };
  }

  private recordDecision(
    session: Session,
    toolCallId: string,
    intent: AcpToolIntent,
    decision: GateDecision,
  ): void {
    const entry = this.appendEntry(session, {
      kind: "policy_decision",
      subject: `${intent.tool} ${decision.target || toolCallId}`,
      verdict: decision.verdict === "ALLOW" ? "ALLOW" : "REFUSE",
      reason: decision.reason,
      detail: {
        tool: intent.tool,
        arguments: intent.input,
        rule: decision.ruleId,
        action: decision.action,
        target: decision.target,
        toolCallId,
        approvalId: decision.approvalId ?? null,
      },
    });
    if (decision.approvalId) {
      this.appendEntry(session, {
        kind: "approval",
        subject: `s2 ${intent.tool} ${decision.target}`.slice(0, 200),
        verdict: decision.approvalStatus === "approved" ? "APPROVED" : "REFUSE",
        reason: decision.reason,
        detail: {
          approvalId: decision.approvalId,
          status: decision.approvalStatus ?? "expired",
          decidedBy: decision.decidedBy ?? null,
          decidedAt: decision.decidedAt ?? null,
          waitedMs: decision.waitedMs ?? null,
          rule: decision.ruleId,
        },
      });
    }
    this.emit(session, "trace", { type: "policy_decision", entry });
    this.emit(session, "tool_end", {
      id: toolCallId,
      tool: intent.tool,
      verdict: decision.verdict,
      ruleId: decision.ruleId,
      reason: decision.reason,
      approvalId: decision.approvalId ?? null,
    });
  }

  // ── agent notifications ────────────────────────────────────────────────

  private onNotification(session: Session, method: string, params: unknown): void {
    if (method !== ACP_METHODS.sessionUpdate) return;
    const notification = params as AcpSessionUpdateNotification;
    const update = notification?.update;
    if (!update || typeof update.sessionUpdate !== "string") return;
    session.lastActivityAt = this.ctx.now().toISOString();

    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = contentText(update.content);
        if (text) this.emit(session, "token", { text });
        return;
      }
      case "agent_thought_chunk": {
        const text = contentText(update.content);
        if (text) this.emit(session, "thought", { text });
        return;
      }
      case "tool_call": {
        const toolCall = update as Record<string, unknown>;
        const intent = canonicalToolName(toolCall);
        this.emit(session, "tool_start", {
          id: String(toolCall.toolCallId ?? ""),
          tool: intent.tool,
          title: typeof toolCall.title === "string" ? toolCall.title : intent.tool,
          kind: typeof toolCall.kind === "string" ? toolCall.kind : "other",
          status: typeof toolCall.status === "string" ? toolCall.status : "pending",
          arguments: intent.input,
        });
        return;
      }
      case "tool_call_update": {
        const toolCall = update as Record<string, unknown>;
        const fileChange = diffOf(toolCall.content);
        if (fileChange) {
          this.emit(session, "file_change", fileChange);
          this.appendEntry(session, {
            kind: "note",
            subject: `file ${fileChange.path}`,
            verdict: "INFO",
            reason: "agent reported a file change through ACP",
            detail: { path: fileChange.path, toolCallId: toolCall.toolCallId ?? null },
          });
        }
        const status = typeof toolCall.status === "string" ? toolCall.status : "completed";
        if (status === "completed" || status === "failed") {
          this.emit(session, "tool_end", {
            id: String(toolCall.toolCallId ?? ""),
            status,
            content: Array.isArray(toolCall.content) ? toolCall.content.slice(0, 8) : undefined,
          });
        }
        return;
      }
      case "plan": {
        this.emit(session, "plan", { entries: Array.isArray(update.entries) ? update.entries : [] });
        return;
      }
      case "usage_update": {
        this.emit(session, "usage", update);
        return;
      }
      default:
        return;
    }
  }

  // ── trace ──────────────────────────────────────────────────────────────

  private appendEntry(
    session: Session,
    entry: Omit<TraceEntryDraft, "seq" | "ts" | "prevHash" | "hash"> & { ts?: string },
  ): TraceEntryDraft {
    const prevHash = session.entries.length === 0 ? "GENESIS" : session.entries[session.entries.length - 1]!.hash;
    const unsigned: Omit<TraceEntryDraft, "hash"> = {
      seq: session.entries.length + 1,
      ts: entry.ts ?? this.ctx.now().toISOString(),
      kind: entry.kind,
      subject: entry.subject.slice(0, 400),
      verdict: entry.verdict,
      reason: entry.reason.slice(0, 800),
      detail: entry.detail,
      prevHash,
    };
    const full: TraceEntryDraft = { ...unsigned, hash: traceEntryHash(unsigned) };
    if (session.entries.length < MAX_TRACE_ENTRIES) session.entries.push(full);
    return full;
  }

  /**
   * Sign and store the session's trace once. Idempotent: the second call
   * returns the row written by the first.
   */
  private sealTrace(session: Session): string | null {
    if (session.sealedTraceRowId) return session.sealedTraceRowId;
    if (session.entries.length === 0) return null;
    const key = getOrCreateKey(this.ctx.repo, this.ctx.config, session.workspaceId, this.ctx.now());
    const privateKey = loadPrivateKey(this.ctx.repo, this.ctx.config, session.workspaceId);
    if (!privateKey) return null;
    const head = session.entries[session.entries.length - 1]!;
    const body: Record<string, unknown> = {
      schemaVersion: TRACE_SCHEMA_VERSION,
      traceId: session.traceId,
      createdAt: session.createdAt,
      workspace: session.workspaceId,
      entryCount: session.entries.length,
      chainHead: head.hash,
      entries: session.entries,
      signature_algorithm: "RFC8785-Ed25519",
      alg: "ed25519",
      signer_key_fingerprint: key.keyFingerprint,
    };
    const signature = signCanonical(body, privateKey);
    const document = { ...body, signature };
    const verification = verifyTraceBundle(document, key.publicKeyPem);
    const row = this.ctx.repo.createTrace({
      id: newId("trc"),
      workspaceId: session.workspaceId,
      source: "cli",
      traceId: session.traceId,
      entryCount: session.entries.length,
      chainHead: head.hash,
      signerFingerprint: key.keyFingerprint,
      bundleJson: canonicalizeJcs(document),
      publicKeyPem: key.publicKeyPem,
      valid: verification.valid,
      verificationReason: verification.reason ?? null,
      createdBy: session.userId,
      createdAt: this.ctx.now().toISOString(),
    });
    session.sealedTraceRowId = row.id;
    const event = {
      id: newId("evt"),
      workspaceId: session.workspaceId,
      type: "trace.ingested",
      payload: {
        traceId: row.id,
        bundleTraceId: row.traceId,
        source: row.source,
        entryCount: row.entryCount,
        chainHead: row.chainHead,
        valid: row.valid === 1,
        verificationReason: row.verificationReason,
        sessionId: session.id,
      },
      createdAt: this.ctx.now().toISOString(),
    };
    this.ctx.repo.appendEvent({ ...event, payloadJson: JSON.stringify(event.payload) });
    this.ctx.events.publish(event);
    return row.id;
  }

  // ── plumbing ───────────────────────────────────────────────────────────

  private fail(session: Session, error: unknown): void {
    const message =
      error instanceof AcpRpcError || error instanceof AcpProtocolError
        ? error.message
        : error instanceof Error
          ? error.message
          : String(error);
    session.phase = "failed";
    session.failure = message;
    this.emit(session, "error", {
      code: error instanceof AcpProtocolError ? "protocol_error" : "session_failed",
      message,
      retryable: false,
    });
    void session.transport?.close(message);
  }

  private require(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new AcpRpcError(ACP_ERRORS.invalidParams, "unknown ACP session");
    return session;
  }

  private emit(session: Session, event: string, data: unknown): void {
    for (const subscriber of session.subscribers) {
      try {
        subscriber(event, { sessionId: session.id, ...(data as Record<string, unknown>) });
      } catch {
        // A broken SSE client never takes the gate down.
      }
    }
  }

  private snapshot(session: Session): AcpSessionSnapshot {
    return {
      id: session.id,
      workspaceId: session.workspaceId,
      cwd: session.cwd,
      agent: session.agentInfo,
      phase: session.phase,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
      turns: session.turns,
      traceId: session.traceId,
      traceEntryCount: session.entries.length,
      sealedTraceRowId: session.sealedTraceRowId,
      failure: session.failure,
    };
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentText).join("");
  if (content && typeof content === "object") {
    const block = content as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") return block.text;
    if ("content" in block) return contentText(block.content);
  }
  return "";
}

function diffOf(content: unknown): { path: string; before: string; after: string } | null {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const record = block as Record<string, unknown>;
    if (record.type !== "diff") continue;
    const path = typeof record.path === "string" ? record.path : "";
    if (!path) continue;
    return {
      path,
      before: typeof record.oldText === "string" ? record.oldText : "",
      after: typeof record.newText === "string" ? record.newText : "",
    };
  }
  return null;
}


