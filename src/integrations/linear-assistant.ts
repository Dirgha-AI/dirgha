/**
 * Linear B1 — native Q&A, tool actions, summaries and drafts.
 *
 * The signed webhook transport remains in linear-agent.ts. This module uses
 * Dirgha's real provider, kernel loop, tool executor and headless permission
 * engine. Remote context never selects the cwd, model or permissions.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { resolve } from "node:path";
import { runAgentLoop } from "../kernel/agent-loop.js";
import type { AgentEvent, ContentPart, Message, Provider } from "../kernel/types.js";
import { createEventStream } from "../kernel/event-stream.js";
import { ToolRegistry, type Tool } from "../tools/registry.js";
import { createToolExecutor } from "../tools/exec.js";
import { fsReadTool } from "../tools/fs-read.js";
import { fsLsTool } from "../tools/fs-ls.js";
import { searchGrepTool } from "../tools/search-grep.js";
import { searchGlobTool } from "../tools/search-glob.js";
import type {
  LinearActivityContent,
  LinearAgentSessionContext,
  LinearAgentSessionOutcome,
} from "./linear-agent.js";
import {
  createLinearTools,
  createLinearAssistantPolicy,
  linearAssistantSystemPrompt,
  type LinearAssistantMode,
  type LinearAssistantPermissions,
} from "./linear-assistant-tools.js";

export interface LinearAssistantActivity {
  type: LinearActivityContent["type"] | "progress";
  body?: string;
  tool?: string;
  complete?: boolean;
}

export interface LinearAssistantRunRequest {
  sessionId: string;
  prompt: string;
  mode: LinearAssistantMode;
  history: readonly Message[];
  signal: AbortSignal;
  onActivity: (activity: LinearAssistantActivity) => void | Promise<void>;
}

export type LinearAssistantRunner = (request: LinearAssistantRunRequest) => Promise<string>;

export interface LinearAssistantOptions extends Partial<LinearAssistantPermissions> {
  cwd?: string;
  model?: string;
  mode?: LinearAssistantMode;
  maxTurns?: number;
  env?: NodeJS.ProcessEnv;
  registry?: ToolRegistry;
  provider?: Provider;
  providerFactory?: (model: string) => Provider;
  linearApiKey?: string;
  linearAccessToken?: string;
  fetch?: typeof globalThis.fetch;
  /** Embedding/test seam for a fixed Linear issue service, not live access. */
  service?: NonNullable<Parameters<typeof createLinearTools>[0]>["service"];
  /** Registry inspection seam for tests; no CLI flag can replace the registry. */
  wrapRegistry?: (registry: ToolRegistry) => ToolRegistry;
  /** Test/embedding seam; production uses the real model and tool loop. */
  runner?: LinearAssistantRunner;
}

export interface LinearAssistantResult {
  text: string;
  activities: LinearAssistantActivity[];
}

const LOCAL_TOOLS: readonly Tool[] = [
  fsReadTool, fsLsTool, searchGrepTool, searchGlobTool,
];

export function effectiveLinearAssistantPermissions(
  options: LinearAssistantOptions,
  mode: LinearAssistantMode = options.mode ?? "question",
): LinearAssistantPermissions {
  const readOnly = mode === "summary" || mode === "draft";
  return {
    execute: (options.execute ?? false) && !readOnly,
    allowNetwork: options.allowNetwork ?? false,
  };
}

/** Shared effective permissions for the command and the receiver. */
export function resolveLinearAssistantOptions(
  options: LinearAssistantOptions,
  dryRun = false,
): LinearAssistantOptions {
  return {
    ...options,
    ...effectiveLinearAssistantPermissions(options),
    ...(dryRun ? { allowNetwork: false } : {}),
  };
}

export function buildLinearAssistantRegistry(options: LinearAssistantOptions = {}): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of LOCAL_TOOLS) registry.register(tool);
  for (const tool of createLinearTools({
    ...(options.linearApiKey ? { apiKey: options.linearApiKey } : {}),
    ...(options.linearAccessToken ? { accessToken: options.linearAccessToken } : {}),
    ...(options.fetch ? { fetchImpl: options.fetch } : {}),
    ...(options.service ? { service: options.service } : {}),
  })) registry.register(tool);
  return registry;
}

export type { LinearAssistantMode, LinearAssistantPermissions };

/** Shared native runner for the CLI and the Linear receiver, not a simulation. */
export function createLinearAssistantRunner(
  options: LinearAssistantOptions = {},
): LinearAssistantRunner {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const configuredModel = options.model ?? env.DIRGHA_MODEL;
  let providerPromise: Promise<{ provider: Provider; model: string }> | undefined;
  const getProvider = async () => {
    providerPromise ??= (async () => {
      const model = configuredModel ?? (await import("../cli/config.js").then(({ loadConfig }) => loadConfig(cwd))).model;
      const provider = options.provider ?? (options.providerFactory
        ? options.providerFactory(model)
        : new (await import("../providers/index.js")).ProviderRegistry().forModel(model));
      return { provider, model };
    })();
    return providerPromise;
  };

  return async (request): Promise<string> => {
    const { provider, model } = await getProvider();
    const baseRegistry = options.registry ?? buildLinearAssistantRegistry(options);
    const registry = options.wrapRegistry?.(baseRegistry) ?? baseRegistry;
    const { execute, allowNetwork } = effectiveLinearAssistantPermissions(options, request.mode);
    const toolExecutor = createToolExecutor({
      registry,
      cwd,
      sessionId: request.sessionId,
      // Native Linear sessions expose no shell or generic HTTP tool. Do not
      // copy provider/tracker credentials into the tool environment either.
      env: {},
      permission: createLinearAssistantPolicy({ cwd, execute, allowNetwork }),
      executionMode: execute ? "act" : "ask",
    });
    const history: Message[] = request.history.map((message) => ({
      ...message,
      content: typeof message.content === "string" ? message.content : [...message.content],
    }));
    const events = createEventStream();
    let pending = Promise.resolve();
    const toolNames = new Map<string, string>();
    const collectActivity = (event: AgentEvent): void => {
      switch (event.type) {
        case "toolcall_start":
          toolNames.set(event.id, event.name);
          pending = pending.then(() => request.onActivity({
            type: "thought",
            body: `Dirgha is using ${event.name}.`,
          }));
          break;
        case "tool_exec_end":
          pending = pending.then(() => request.onActivity({
            type: "action",
            body: event.isError
              ? `${toolNames.get(event.id) ?? "Tool"} was not permitted or failed: ${event.output.slice(0, 500)}`
              : `${toolNames.get(event.id) ?? "Tool"} completed.`,
            tool: toolNames.get(event.id),
            complete: true,
          }));
          break;
      }
    };
    const unsubscribe = events.subscribe(collectActivity);
    // A receiver has no global audit writer. Keep policy denials in explicit
    // tool activity instead of modifying an operator's unrelated global ledger.
    const result = await runAgentLoop({
      sessionId: request.sessionId,
      model,
      messages: [
        { role: "system", content: linearAssistantSystemPrompt({ mode: request.mode, cwd, execute, allowNetwork }) },
        ...history,
        { role: "user", content: request.prompt },
      ],
      provider,
      tools: registry.sanitize().definitions,
      toolExecutor,
      events,
      maxTurns: options.maxTurns ?? 50,
      signal: request.signal,
      auditSink: () => {},
    });
    await events.drain();
    unsubscribe();
    events.close();
    await pending;
    if (request.signal.aborted) throw new Error("Dirgha stopped this session.");
    if (result.stopReason !== "end_turn" && result.stopReason !== "stop_sequence") {
      throw new Error(`Assistant run did not complete: ${result.stopReason}.`);
    }
    const final = [...result.messages].reverse().find((message) => message.role === "assistant");
    const text = final === undefined ? "" : contentText(final.content).trim();
    if (!text) throw new Error("The model returned no assistant response.");
    return text;
  };
}

function contentText(content: string | ContentPart[]): string {
  return typeof content === "string"
    ? content
    : content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

/** One-shot native answer with real tool observations; never a canned reply. */
export async function runLinearAssistant(
  prompt: string,
  options: LinearAssistantOptions = {},
): Promise<LinearAssistantResult> {
  const activities: LinearAssistantActivity[] = [];
  const runner = options.runner ?? createLinearAssistantRunner(options);
  const text = await runner({
    sessionId: "linear-assistant-cli",
    prompt,
    mode: options.mode ?? "question",
    history: [],
    signal: new AbortController().signal,
    onActivity: (activity) => { activities.push(activity); },
  });
  return { text, activities };
}

export interface NativeLinearSessionHandler {
  onSession(context: LinearAgentSessionContext): Promise<LinearAgentSessionOutcome>;
  stop(sessionId: string): boolean;
  close(): Promise<void>;
}

interface SessionState {
  history: Message[];
  tail: Promise<void>;
  controller: AbortController | null;
}

const MAX_SESSIONS = 100;
const MAX_HISTORY_MESSAGES = 60;

/** A per-session queue is both the stop and the repeated-prompt concurrency fix. */
export function createNativeLinearSessionHandler(
  options: LinearAssistantOptions & {
    publishActivity?: (sessionId: string, content: LinearActivityContent) => void | Promise<void>;
  } = {},
): NativeLinearSessionHandler {
  const runner = options.runner ?? createLinearAssistantRunner(options);
  const sessions = new Map<string, SessionState>();
  let closed = false;

  async function turn(context: LinearAgentSessionContext, session: SessionState): Promise<LinearAgentSessionOutcome> {
    if (closed) return { summary: "Dirgha stopped this session.", stopped: true };
    // A stop cancels the current turn; a subsequent prompted event starts new work.
    const prompt = context.prompt.trim().slice(0, 16_000);
    if (!prompt) throw new Error("Please provide a question, task, summary request or draft prompt.");
    const controller = new AbortController();
    session.controller = controller;
    const history = [...session.history];
    const contextData = {
      action: context.action,
      issue: context.issue,
      ...(context.promptContext ? { promptContext: context.promptContext.slice(0, 30_000) } : {}),
      ...(context.guidance ? { guidance: context.guidance.slice(0, 8_000) } : {}),
    };
    // Retain exactly the bounded owner request sent to the model, not the
    // unbounded original that would reappear in every subsequent turn.
    const input = `<linear_context>${JSON.stringify(contextData)}</linear_context>\n\nCurrent owner request:\n${prompt}`;
    let progress = 0;
    try {
      const text = await runner({
        sessionId: context.sessionId,
        prompt: input,
        mode: options.mode ?? "question",
        history,
        signal: controller.signal,
        onActivity: async (activity) => {
          if (controller.signal.aborted) return;
          if (activity.type === "response") {
            // The receiver publishes the one authoritative final response.
            return;
          }
          const content: LinearActivityContent = activity.type === "progress"
            ? { type: "thought", body: `Completed ${++progress} tool action${progress === 1 ? "" : "s"}.` }
            : {
                type: activity.type,
                ...(activity.body ? { body: activity.body } : {}),
                ...(activity.tool ? { action: activity.tool } : {}),
              };
          await options.publishActivity?.(context.sessionId, content);
        },
      });
      if (controller.signal.aborted) return { summary: "Dirgha stopped this session.", stopped: true };
      const nextHistory: Message[] = [
        ...history,
        { role: "user", content: prompt },
        { role: "assistant", content: text },
      ];
      session.history = nextHistory.slice(-MAX_HISTORY_MESSAGES);
      return { summary: text };
    } catch (error) {
      if (controller.signal.aborted) return { summary: "Dirgha stopped this session.", stopped: true };
      throw error;
    } finally {
      if (session.controller === controller) session.controller = null;
    }
  }

  return {
    onSession(context) {
      if (closed) return Promise.reject(new Error("The native assistant is shutting down."));
      let session = sessions.get(context.sessionId);
      if (!session) {
        if (sessions.size >= MAX_SESSIONS) {
          const oldest = sessions.keys().next().value as string | undefined;
          if (oldest) {
            sessions.get(oldest)?.controller?.abort();
            sessions.delete(oldest);
          }
        }
        session = { history: [], tail: Promise.resolve(), controller: null };
        sessions.set(context.sessionId, session);
      }
      // onSession must return this turn's outcome, not a bare queue tail that
      // resolves void before the runner produces its model response.
      const outcome = session.tail.then(() => turn(context, session as SessionState));
      session.tail = outcome.then(() => {}, () => {});
      return outcome;
    },
    stop(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) return false;
      session.controller?.abort();
      return true;
    },
    async close() {
      closed = true;
      for (const session of sessions.values()) {
        // The closed flag prevents queued work from starting; abort the
        // current real provider/tool loop before draining receiver activity.
        session.controller?.abort();
      }
      await Promise.all([...sessions.values()].map((session) => session.tail));
      sessions.clear();
    },
  };
}
