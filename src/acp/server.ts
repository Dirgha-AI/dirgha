/**
 * ACP (Agent Client Protocol) adapter.
 *
 * Thin bridge between the ACP wire format and the daemon protocol. ACP
 * lets IDEs embed dirgha as their agent backend with a reduced, stable
 * method surface. Framing, handshake, timeouts and disconnect handling live
 * in `AcpBridge`; this class supplies the Dirgha agent loop behind
 * `session/prompt`.
 */

import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { drainBackgroundShellNotifications } from "../tools/shell-bg.js";
import { drainSubagentReports } from "../subagents/reports.js";
import { stdin, stdout } from 'node:process';
import type { Readable, Writable } from 'node:stream';
import type { Message, UsageTotal } from '../kernel/types.js';
import { createEventStream } from '../kernel/event-stream.js';
import { runAgentLoop } from '../kernel/agent-loop.js';
import { extractText } from '../kernel/message.js';
import type { ProviderRegistry } from '../providers/index.js';
import type { ToolRegistry } from '../tools/registry.js';
import { createToolExecutor } from '../tools/exec.js';
import { createRuntimePermissionEngine } from '../safety/lokahi-runtime.js';
import { createDefaultGuardDecisionLog } from '../safety/guard/default-log.js';
import type { GuardDecisionLog } from '../safety/guard/decision-log.js';
import { resolveSandboxPolicy } from '../safety/sandbox/policy.js';
import type { SessionStore } from '../context/session.js';
import type { DirghaConfig } from '../cli/config.js';
import { DurableJobKernel, defaultAcpJobDbPath } from '../session/job-kernel.js';
import { RecoveryTree } from '../session/recovery-tree.js';
import {
  bridgePointForEvent, compactAtBridgePoint, type BridgeCompactionState,
} from '../session/bridge-compaction.js';
import { AcpBridge, AcpError, type AcpPromptRequest, type AcpPromptResult } from './bridge.js';

/** Protocol-facing agent identity; the CLI package version owns the release. */
export const ACP_AGENT_VERSION = '2.2.3';

export interface AcpServerOptions {
  registry: ToolRegistry;
  providers: ProviderRegistry;
  sessions: SessionStore;
  config: DirghaConfig;
  cwd: string;
  /** Transport override for embedding and tests. Default: stdin/stdout. */
  input?: Readable;
  output?: Writable;
  /** Per-prompt deadline forwarded to the bridge. */
  requestTimeoutMs?: number;
  /** Shared Guard decision log; defaults to the product entry-point log. */
  guardLog?: GuardDecisionLog;
  /** Durable SQLite WAL job kernel; defaults to DIRGHA_ACP_JOB_DB or ~/.dirgha. */
  jobKernel?: DurableJobKernel;
  /** Directory holding per-session JSONL recovery trees. */
  recoveryDir?: string;
}

export class AcpServer {
  private readonly kernel: DurableJobKernel;
  private readonly ownsKernel: boolean;
  private readonly recoveryDir: string;
  private usage: UsageTotal = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
  private bridge: AcpBridge | null = null;
  private defaultGuardLog?: GuardDecisionLog;

  constructor(private opts: AcpServerOptions) {
    this.ownsKernel = opts.jobKernel === undefined;
    this.kernel = opts.jobKernel ?? DurableJobKernel.open(defaultAcpJobDbPath());
    const dbPath = this.kernel.path === ':memory:' ? defaultAcpJobDbPath() : this.kernel.path;
    this.recoveryDir = opts.recoveryDir ?? join(dirname(resolve(dbPath)), 'acp-recovery');
    this.kernel.recoverInterrupted();
  }

  private resolveGuardLog(): GuardDecisionLog {
    if (this.opts.guardLog !== undefined) return this.opts.guardLog;
    this.defaultGuardLog ??= createDefaultGuardDecisionLog();
    return this.defaultGuardLog;
  }

  /** Start the JSON-RPC bridge over the configured transport. */
  start(): AcpBridge {
    this.bridge = new AcpBridge({
      transport: { input: this.opts.input ?? stdin, output: this.opts.output ?? stdout },
      agentInfo: { name: 'dirgha', version: ACP_AGENT_VERSION },
      requestTimeoutMs: this.opts.requestTimeoutMs,
      newSessionId: () => randomUUID(),
      onSessionNew: async (acpSessionId) => {
        if (!/^[A-Za-z0-9._-]+$/.test(acpSessionId)) throw new AcpError(-32602, `Invalid session id: ${acpSessionId}`);
        const storeSession = await this.opts.sessions.create(acpSessionId);
        this.kernel.saveSession(acpSessionId, storeSession.id);
        new RecoveryTree(join(this.recoveryDir, `${acpSessionId}.jsonl`)).append({
          id: `${acpSessionId}:session_open`, parentId: null, type: 'session_open', payload: { storeId: storeSession.id },
        });
      },
      promptHandler: (request) => this.handlePrompt(request),
    });
    return this.bridge.start();
  }

  /** Gracefully stop the bridge (aborts an in-flight turn). */
  async close(): Promise<void> {
    await this.bridge?.close();
    if (this.ownsKernel) this.kernel.close();
  }

  private async handlePrompt(request: AcpPromptRequest): Promise<AcpPromptResult> {
    const { sessionId: acpSessionId, prompt, signal, sendUpdate } = request;
    const session = this.kernel.loadSession(acpSessionId);
    if (!session) throw new AcpError(-32602, `Unknown session: ${acpSessionId}`);
    const active = { sessionId: session.storeId, history: session.history as Message[] };
    const tree = new RecoveryTree(join(this.recoveryDir, `${acpSessionId}.jsonl`));
    const priorJobs = this.kernel.listJobs({ sessionId: acpSessionId });
    const job = this.kernel.createJob({
      parentId: priorJobs.at(-1)?.id ?? null, sessionId: acpSessionId, kind: 'prompt', status: 'running', goal: prompt,
    });
    let lastEntryId: string | null = tree.readAll().at(-1)?.id ?? null;
    let seq = 0;
    const entries: Array<{ id: string; parentId: string | null; type: string }> = [];
    let compaction = job.checkpoint.compaction as BridgeCompactionState | undefined;
    const record = (type: string, payload: Record<string, unknown> = {}, toolOutputs?: ReadonlyArray<{ id: string; content: string }>): void => {
      const parent = lastEntryId;
      const id = `${job.id}:${seq++}`;
      tree.append({ id, parentId: parent, type, payload });
      lastEntryId = id;
      entries.push({ id, parentId: parent, type });
      const point = bridgePointForEvent(type);
      if (!point) return;
      compaction = compactAtBridgePoint({ point, genesisGoal: job.genesisGoal, entries, toolOutputs, previous: compaction });
      this.kernel.checkpoint(job.id, { compaction, bridgePoint: point });
    };

    record('job_created', { goal: prompt });
    active.history.push({ role: 'user', content: prompt });
    const events = createEventStream();
    events.subscribe((event) => {
      if (event.type === 'text_delta') {
        sendUpdate({
          kind: 'agent_message_chunk',
          content: { type: 'text', text: event.delta },
        });
      } else if (event.type === 'usage') {
        this.usage.inputTokens += event.inputTokens;
        this.usage.outputTokens += event.outputTokens;
      }
      if (bridgePointForEvent(event.type)) {
        const payload: Record<string, unknown> = { event: event.type };
        if (event.type === 'tool_exec_end') {
          payload.tool = event.id;
          record(event.type, payload, [{ id: event.id, content: event.output }]);
        } else record(event.type, payload);
      }
    });

    const provider = this.opts.providers.forModel(this.opts.config.model);
    const guardLog = this.resolveGuardLog();
    const permission = createRuntimePermissionEngine({
      cwd: this.opts.cwd,
      modules: this.opts.config.modules,
      guardLog,
    });
    const executor = createToolExecutor({
      registry: this.opts.registry,
      cwd: this.opts.cwd,
      sessionId: active.sessionId,
      permission,
      guardLog,
      sandboxPolicy: resolveSandboxPolicy({
        mode: this.opts.config.sandbox ?? 'off',
        networkAllowed: this.opts.config.sandboxNetworkAllowed,
        env: {},
      }),
    });
    const sanitized = this.opts.registry.sanitize({ descriptionLimit: 200 });

    const result = await runAgentLoop({
      sessionId: active.sessionId,
      drainBackgroundShellNotifications: () =>
        drainBackgroundShellNotifications(active.sessionId),
      drainSubagentReports: () => drainSubagentReports(active.sessionId),
      model: this.opts.config.model,
      messages: active.history,
      tools: sanitized.definitions,
      maxTurns: this.opts.config.maxTurns,
      provider,
      toolExecutor: executor,
      events,
      signal,
    }).catch((error: unknown) => {
      record('agent_end', { stopReason: 'error' });
      this.kernel.checkpoint(job.id, {}, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
      throw error;
    });
    active.history.length = 0;
    active.history.push(...result.messages);
    this.kernel.saveSessionHistory(acpSessionId, active.history);
    record('agent_end', { stopReason: result.stopReason });
    const settled = { stopReason: result.stopReason, messages: result.messages.length };
    this.kernel.checkpoint(job.id, {}, { status: 'completed', result: settled, error: null });
    const lastAssistant = [...result.messages].reverse().find((message) => message.role === 'assistant');
    return {
      stopReason: result.stopReason,
      lastMessage: lastAssistant ? extractText(lastAssistant) : '',
    };
  }
}
