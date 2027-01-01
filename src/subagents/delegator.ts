/**
 * Subagent delegation.
 *
 * Exposes a task executor that spawns an isolated agent-loop instance
 * with its own session, its own event stream, and an optional restricted
 * tool subset. The parent receives only the final text output; the full
 * transcript is preserved in the child session for audit.
 */

import { randomUUID } from "node:crypto";
import type {
  Provider,
  ToolDefinition,
  UsageTotal,
  Message,
} from "../kernel/types.js";
import { createEventStream } from "../kernel/event-stream.js";
import { runAgentLoop } from "../kernel/agent-loop.js";
import { extractText } from "../kernel/message.js";
import type { SandboxPolicy, Tool, ToolRegistry } from "../tools/registry.js";
import { createToolExecutor } from "../tools/exec.js";
import { LoopDetector } from "../subagents/loop-detector.js";
import { createSessionStore } from "../context/session.js";
import { registerChildSession, registerSession } from "../state/index.js";
import type { ProviderRegistry } from "../providers/index.js";
import {
  effectiveAgentTools,
  loadAgentDefinitions,
  resolveAgentProfile,
  subagentPermission,
  type AgentPermissions,
  type AgentProfile,
  type CustomAgentDefinition,
} from "../agents/definitions.js";

/** Default nesting cap: a child may launch a grandchild; that grandchild cannot spawn again. */
export const DEFAULT_SUBAGENT_DEPTH = 2;

/** How many `-sub-` segments a session id carries: 0 for a root, 1 for a child, and so on. */
export function subagentDepth(sessionId: string): number {
  return (sessionId.match(/-sub-/g) ?? []).length;
}

/**
 * Safe default tool allowlist for sub-agents. Covers read/write/search and
 * common dev operations while excluding high-privilege tools (e.g. network
 * requests, approval bypass, registry mutation). A parent agent can grant
 * additional tools by supplying an explicit toolAllowlist on SubagentRequest.
 *
 * NOTE: these names MUST match the actual tool.name in the registry.
 * See src/tools/registry.ts for the canonical list.
 */
export const DEFAULT_SUBAGENT_TOOLS = new Set([
  'fs_read', 'fs_write', 'fs_edit', 'search_grep', 'search_glob',
  'shell', 'browser', 'go_to_definition', 'find_references', 'hover_documentation',
  'document_symbols', 'git', 'task', 'rtk',
]);

export interface SubagentRequest {
  prompt: string;
  system?: string;
  /** Named agent to launch: a built-in (`explore`, `general`) or a custom definition. */
  agent?: string;
  toolAllowlist?: string[];
  maxTurns?: number;
  model?: string;
  tokenBudget?: number; // max output tokens before aborting
  /** The launching agent's permissions; `subagent.<id>` allow/deny is enforced here. */
  launcherPermissions?: AgentPermissions;
  /** Abort the sub-agent loop (background agents stop/attach). */
  signal?: AbortSignal;
}

export interface SubagentResult {
  output: string;
  usage: UsageTotal;
  transcript: Message[];
  stopReason: string;
  sessionId: string;
}

export interface DelegatorOptions {
  registry: ToolRegistry;
  /** ProviderRegistry for model-aware routing. When set, `provider` is
   *  ignored and the provider is resolved via `providers.forModel()`. */
  providers?: ProviderRegistry;
  /** @deprecated use providers instead — kept for backward compat with
   *  callers that resolve a single Provider upfront (e.g. slash/spawn.ts). */
  provider?: Provider;
  defaultModel: string;
  cwd: string;
  parentSessionId: string;
  /** Nesting cap, counted from the root session (default 2). */
  maxDepth?: number;
  /** Custom agent definitions available to named launches; loaded from .dirgha/agents when omitted. */
  agentDefinitions?: readonly CustomAgentDefinition[];
  /**
   * Sandbox policy forced onto the child executor (headless runs pass the
   * engine's strict policy so a delegated shell is contained too).
   */
  sandboxPolicy?: SandboxPolicy;
}

function resolveAgent(
  name: string | undefined,
  definitions: readonly CustomAgentDefinition[],
): AgentProfile | undefined {
  if (name === undefined) return undefined;
  const profile = resolveAgentProfile(name, definitions);
  if (!profile) throw new Error(`unknown agent ${JSON.stringify(name)}`);
  if (profile.mode === "primary") {
    throw new Error(`agent ${JSON.stringify(profile.name)} has mode primary and cannot be launched as a subagent`);
  }
  if (profile.disabled) throw new Error(`agent ${JSON.stringify(profile.name)} is disabled`);
  return profile;
}

export class SubagentDelegator {
  constructor(private opts: DelegatorOptions) {}

  async delegate(req: SubagentRequest): Promise<SubagentResult> {
    const depth = subagentDepth(this.opts.parentSessionId) + 1;
    const maxDepth = this.opts.maxDepth ?? DEFAULT_SUBAGENT_DEPTH;
    if (depth > maxDepth) {
      throw new Error(
        `subagent depth limit reached (${maxDepth}): ${this.opts.parentSessionId} cannot launch another subagent`,
      );
    }

    const agent = await this.resolveAgentFor(req);
    if (agent !== undefined) {
      const launch = subagentPermission(req.launcherPermissions, agent.name);
      if (launch === "deny") {
        throw new Error(`the subagent permission denies launching ${JSON.stringify(agent.name)}`);
      }
    }

    const sessionId = `${this.opts.parentSessionId}-sub-${randomUUID().slice(0, 8)}`;
    const events = createEventStream();
    // An agent's own tools come from its definition; a launch without one gets
    // the safe default set. A model-supplied toolAllowlist can only narrow that
    // set — it never broadens it beyond the agent's own tools or the defaults.
    // A tool the agent's permissions deny is removed even if the allow list names it.
    const knownTools = this.opts.registry.list().map((t) => t.name);
    const baseTools = agent !== undefined
      ? effectiveAgentTools(agent, knownTools)
      : [...DEFAULT_SUBAGENT_TOOLS];
    const permitted = baseTools.filter((name) => agent?.permissions?.[name] !== "deny");
    const allowlist = req.toolAllowlist !== undefined
      ? new Set(permitted.filter((name) => req.toolAllowlist!.includes(name)))
      : new Set(permitted);
    const filteredTools: Tool[] = this.opts.registry.list().filter(
      (t) => allowlist.has(t.name),
    );
    // Enforce: when allowlist is empty (toolAllowlist: []), filteredTools must
    // be empty so the LLM receives zero tool definitions — not just zero
    // executable tools. The scoped registry built below is the sole source of
    // `sanitized.definitions` passed to runAgentLoop.
    if (req.toolAllowlist !== undefined && req.toolAllowlist.length === 0) {
      // filteredTools is already [] from the filter above; this assertion
      // documents the invariant so future refactors cannot silently break it.
      if (filteredTools.length !== 0) {
        throw new Error(
          "toolAllowlist contract violation: toolAllowlist is [] but filteredTools is non-empty",
        );
      }
    }

    const scoped = new Map<string, Tool>();
    for (const t of filteredTools) scoped.set(t.name, t);
    const scopedRegistry = createScopedRegistry(scoped);

    const sanitized = scopedRegistry.sanitize({ descriptionLimit: 200 });
    const executor = createToolExecutor({
      registry: scopedRegistry,
      cwd: this.opts.cwd,
      sessionId,
      ...(this.opts.sandboxPolicy ? { sandboxPolicy: this.opts.sandboxPolicy } : {}),
    });

    const systemPrompt = req.system ?? agent?.prompt;
    const messages: Message[] = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    messages.push({ role: "user", content: req.prompt });

    // Create a persistent session for the sub-agent so its transcript is
    // crash-safe and available via /resume and dirgha export-session.
    const sessions = createSessionStore();
    const subSession = await sessions.create(sessionId);
    // Append the initial system (when given) and user prompt so the session
    // has a recoverable prefix; the loop persists everything it produces.
    for (const msg of messages) {
      void subSession.append({ type: "message", ts: new Date().toISOString(), message: msg });
    }
    // Persist the parent link both in the child's JSONL (durable even if the
    // state index is rebuilt) and in the state index (drives the session tree).
    void subSession.append({
      type: "system",
      ts: new Date().toISOString(),
      event: "parent_session",
      data: { parentId: this.opts.parentSessionId, kind: "subagent" },
    });
    // Register the parent so the child link below always persists, then the
    // child itself (state-index writes are atomic but sequential here to
    // avoid a read-before-write race).
    await registerSession(this.opts.parentSessionId);
    await registerChildSession(
      sessionId,
      this.opts.parentSessionId,
      "subagent",
      req.model ?? this.opts.defaultModel,
    );

    const loopDetector = new LoopDetector();

    // Resolve the provider for the requested model. When providers is given,
    // route through the registry so different models reach different providers.
    // Fall back to the deprecated single-provider field for backward compat.
    const resolvedModel = req.model ?? agent?.model ?? this.opts.defaultModel;
    const provider = this.opts.providers
      ? this.opts.providers.forModel(resolvedModel)
      : this.opts.provider!;

    const result = await runAgentLoop({
      sessionId,
      model: resolvedModel,
      messages,
      tools: sanitized.definitions,
      maxTurns: req.maxTurns ?? agent?.steps ?? 6,
      provider,
      toolExecutor: executor,
      events,
      session: subSession,
      loopDetector,
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    });

    // The kernel loop is the single writer of assistant and tool-result
    // messages; re-appending result.messages here duplicated every turn.
    subSession.close();

    const lastAssistant = [...result.messages]
      .reverse()
      .find((m) => m.role === "assistant");
    // Include the raw error message when the loop errored with no output
    let output = "";
    if (lastAssistant) {
      output = extractText(lastAssistant);
    } else if (result.stopReason === "error") {
      // Try to extract an error message from the last user/tool messages
      const lastMsg = result.messages[result.messages.length - 1];
      output = lastMsg && lastMsg.role === "tool"
        ? `[sub-agent error] ${extractText(lastMsg).slice(0, 500)}`
        : `[sub-agent error] loop stopped with reason: ${result.stopReason}`;
    }
    const returnValue: SubagentResult = {
      output,
      usage: result.usage,
      transcript: result.messages,
      stopReason: result.stopReason,
      sessionId,
    };

    if (req.tokenBudget !== undefined && result.usage.outputTokens > req.tokenBudget) {
      // Log warning but don't throw — return what we have with a note
      return {
        ...returnValue,
        output: returnValue.output + `\n\n[token budget of ${req.tokenBudget} exceeded: ${result.usage.outputTokens} output tokens used]`,
      };
    }

    return returnValue;
  }

  /** Resolve a named agent from the injected definitions, or from .dirgha/agents. */
  private async resolveAgentFor(req: SubagentRequest): Promise<AgentProfile | undefined> {
    if (req.agent === undefined) return undefined;
    const definitions = this.opts.agentDefinitions
      ?? (await loadAgentDefinitions({ cwd: this.opts.cwd })).agents;
    return resolveAgent(req.agent, definitions);
  }
}

function createScopedRegistry(tools: Map<string, Tool>): ToolRegistry {
  return {
    register() {
      throw new Error("scoped registry is read-only");
    },
    unregister() {
      return false;
    },
    has: (name: string) => tools.has(name),
    get: (name: string) => tools.get(name),
    list: () => [...tools.values()],
    sanitize(opts?: { descriptionLimit?: number }) {
      const limit = opts?.descriptionLimit ?? Number.POSITIVE_INFINITY;
      const definitions: ToolDefinition[] = [];
      const nameSet = new Set<string>();
      for (const tool of tools.values()) {
        const description =
          tool.description.length > limit
            ? `${tool.description.slice(0, limit - 3)}...`
            : tool.description;
        definitions.push({
          name: tool.name,
          description,
          inputSchema: tool.inputSchema,
        });
        nameSet.add(tool.name);
      }
      return { definitions, nameSet };
    },
  } as unknown as ToolRegistry;
}
