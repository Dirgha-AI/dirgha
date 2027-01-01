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
}

export class AcpServer {
  private sessionsByAcpId = new Map<string, { sessionId: string; history: Message[] }>();
  private usage: UsageTotal = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
  private bridge: AcpBridge | null = null;
  private defaultGuardLog?: GuardDecisionLog;

  constructor(private opts: AcpServerOptions) {}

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
        const storeSession = await this.opts.sessions.create(acpSessionId);
        this.sessionsByAcpId.set(acpSessionId, { sessionId: storeSession.id, history: [] });
      },
      promptHandler: (request) => this.handlePrompt(request),
    });
    return this.bridge.start();
  }

  /** Gracefully stop the bridge (aborts an in-flight turn). */
  async close(): Promise<void> {
    await this.bridge?.close();
  }

  private async handlePrompt(request: AcpPromptRequest): Promise<AcpPromptResult> {
    const { sessionId: acpSessionId, prompt, signal, sendUpdate } = request;
    const active = this.sessionsByAcpId.get(acpSessionId);
    if (!active) throw new AcpError(-32602, `Unknown session: ${acpSessionId}`);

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
    });
    active.history.length = 0;
    active.history.push(...result.messages);
    const lastAssistant = [...result.messages].reverse().find((message) => message.role === 'assistant');
    return {
      stopReason: result.stopReason,
      lastMessage: lastAssistant ? extractText(lastAssistant) : '',
    };
  }
}
