/**
 * `dirgha resume <session-id> [prompt...]` — reopen a previously saved
 * session and run a new turn against its history. Without a prompt
 * argument it prints the session's message count + last assistant turn
 * so users can decide whether to continue.
 *
 * Pairs with `dirgha export-session` / `import-session`. Persistence
 * lives in `~/.dirgha/sessions/<id>.jsonl`.
 */

import { stdout, stderr } from 'node:process';
import { runAgentLoop } from '../../kernel/agent-loop.js';
import { createEventStream } from '../../kernel/event-stream.js';
import type { Message } from '../../kernel/types.js';
import { ProviderRegistry } from '../../providers/index.js';
import { builtInTools, createToolExecutor, createToolRegistry } from '../../tools/index.js';
import { renderStreamingEvents } from '../../tui/renderer.js';
import { createSessionStore, formatSessionPicker } from '../../context/session.js';
import { contextWindowFor, resolveModelAlias } from '../../intelligence/prices.js';
import { resolveRoleModel } from '../../intelligence/role-models.js';
import { appendStepCost } from '../../intelligence/cost-ledger.js';
import { lastSessionModel } from '../../context/model-switch.js';
import { maybeCompact } from '../../context/compaction.js';
import { ProgressLedgerTracker, messageText } from '../../context/progress-ledger.js';
import { appendAudit } from '../../audit/writer.js';
import { loadConfig } from '../config.js';
import { createErrorClassifier } from '../../intelligence/error-classifier.js';
import { parseFlags } from '../flags.js';
import { style, defaultTheme } from '../../tui/theme.js';
import { createRuntimePermissionEngine } from '../../safety/lokahi-runtime.js';
import { createDefaultGuardDecisionLog } from '../../safety/guard/default-log.js';
import { isAutoApprove, MODES, resolveMode, type Mode } from '../../context/mode.js';
import type { Subcommand } from './index.js';

export const resumeSubcommand: Subcommand = {
  name: 'resume',
  description: 'Reopen a saved session and continue (dirgha resume <id> [prompt])',
  async run(argv): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    if (flags.help === true || flags.h === true) {
      stdout.write('usage: dirgha resume [<session-id>] [new prompt]\n');
      stdout.write('  With no id, prints a resume picker (updated / name / id).\n');
      return 0;
    }
    const sessionId = positionals[0];
    if (!sessionId) {
      const store = createSessionStore();
      const summaries = await store.listSummaries();
      if (flags.json === true) {
        stdout.write(`${JSON.stringify({ sessions: summaries })}\n`);
      } else {
        stdout.write('Resume picker (updated / name / id):\n');
        stdout.write(`${formatSessionPicker(summaries, 20)}\n`);
        if (summaries.length > 0) {
          stdout.write('\nContinue with: dirgha resume <session-id> [prompt]\n');
        }
      }
      return 0;
    }
    const newPrompt = positionals.slice(1).join(' ').trim();
    const json = flags.json === true;

    const sessions = createSessionStore();
    const session = await sessions.open(sessionId);
    if (!session) {
      stderr.write(`Session ${sessionId} not found in ~/.dirgha/sessions/\n`);
      return 1;
    }

    const history = await session.messages();
    if (history.length === 0) {
      stderr.write(`Session ${sessionId} is empty.\n`);
      return 1;
    }

    if (!newPrompt) {
      // Inspect-only mode: summarise what the session has.
      const lastAssistant = [...history].reverse().find(m => m.role === 'assistant');
      stdout.write(style(defaultTheme.accent, `\nResume session ${sessionId}\n`));
      stdout.write(`  ${history.length} message${history.length === 1 ? '' : 's'} on disk\n`);
      if (lastAssistant) {
        const text = typeof lastAssistant.content === 'string'
          ? lastAssistant.content
          : lastAssistant.content.map(p => p.type === 'text' ? p.text : '').join('').trim();
        stdout.write(style(defaultTheme.muted, `  last assistant: ${text.slice(0, 200)}${text.length > 200 ? '…' : ''}\n`));
      }
      stdout.write(`\nPass a prompt as the next argument to continue:\n  dirgha resume ${sessionId} "<your next prompt>"\n`);
      return 0;
    }

    // Run a new turn on top of the existing history. If the user did not pass
    // an explicit model, continue with the model persisted by the latest
    // mid-session `/model` switch, falling back to the configured model.
    const config = await loadConfig();
    const explicitModel = typeof flags.model === 'string' ? flags.model : (typeof flags.m === 'string' ? flags.m : null);
    let model: string;
    if (explicitModel !== null) {
      const { resolveModelFlag } = await import('../model-flag.js');
      const resolved = resolveModelFlag(explicitModel);
      if (resolved.error) {
        stderr.write(`${resolved.error}\n`);
        return 2;
      }
      model = resolved.model;
    } else {
      const rawModel = await lastSessionModel(session, config.model);
      model = resolveModelAlias(rawModel);
    }
    const maxTurns = typeof flags['max-turns'] === 'string' ? Number.parseInt(flags['max-turns'], 10) : config.maxTurns;

    const events = createEventStream();
    if (json) events.subscribe(ev => { stdout.write(`${JSON.stringify(ev)}\n`); });
    else events.subscribe(renderStreamingEvents({ showThinking: config.showThinking }));

    const providers = new ProviderRegistry();
    const provider = providers.forModel(model);
    const plannerResolution = resolveRoleModel(config.roleModels, model, 'planner');
    const plannerProvider = plannerResolution.source === 'role'
      ? providers.forModel(plannerResolution.model)
      : provider;
    const registry = createToolRegistry(builtInTools);
    const sanitized = registry.sanitize({ descriptionLimit: 200 });
    const guardLog = createDefaultGuardDecisionLog();
    const mode: Mode =
      typeof flags.mode === 'string' && (MODES as readonly string[]).includes(flags.mode)
        ? (flags.mode as Mode)
        : await resolveMode();
    const permission = createRuntimePermissionEngine({
      cwd: process.cwd(),
      modules: config.modules,
      executionMode: mode,
      guardLog,
    });
    const autoApprove = isAutoApprove(mode);
    const executor = createToolExecutor({
      registry,
      cwd: process.cwd(),
      sessionId,
      permission,
      guardLog,
      executionMode: mode,
      approvalMode: autoApprove ? 'yolo' : 'ask',
    });

    // Per-step cost ledger + audit subscribers — same shape as one-shot in main.ts.
    let lastStepModel = model;
    events.subscribe(async ev => {
      try {
        if (ev.type === 'step_cost') {
          lastStepModel = ev.model;
          await session.append({ type: 'usage', ts: new Date().toISOString(), usage: {
            inputTokens: ev.inputTokens, outputTokens: ev.outputTokens, cachedTokens: ev.cachedTokens, costUsd: ev.costUsd ?? 0,
          } });
          await appendStepCost({
            sessionId,
            threadId: sessionId,
            step: ev.turnIndex,
            role: ev.role,
            provider: ev.provider,
            model: ev.model,
            inputTokens: ev.inputTokens,
            outputTokens: ev.outputTokens,
            cachedTokens: ev.cachedTokens,
            costUsd: ev.costUsd,
            pricing: ev.pricing,
          });
        }
      } catch { /* swallow */ }
    });
    events.subscribe(ev => {
      if (ev.type === 'tool_exec_end') {
        void appendAudit({ kind: 'tool', actor: sessionId, summary: `${ev.id} ${ev.isError ? 'error' : 'done'} ${ev.durationMs}ms` });
      } else if (ev.type === 'agent_end') {
        void appendAudit({ kind: 'turn-end', actor: sessionId, model: lastStepModel, summary: `model=${lastStepModel} stop=${ev.stopReason} in=${ev.usage.inputTokens} out=${ev.usage.outputTokens}` });
      } else if (ev.type === 'error') {
        void appendAudit({ kind: 'error', actor: sessionId, summary: ev.message });
      }
    });

    // Append the new user message to disk first so a crash mid-turn
    // still leaves a recoverable transcript.
    await session.append({ type: 'message', ts: new Date().toISOString(), message: { role: 'user', content: newPrompt } });
    history.push({ role: 'user', content: newPrompt });

    const firstUser = history.find(m => m.role === 'user' && messageText(m).trim().length > 0);
    const progressLedger = await ProgressLedgerTracker.open({
      sessionId,
      seed: firstUser ? { goal: messageText(firstUser).trim().slice(0, 400) } : {},
    });

    const messages: Message[] = [...history];
    const result = await runAgentLoop({
      sessionId,
      model,
      messages,
      tools: sanitized.definitions,
      maxTurns,
      provider,
      roleModels: config.roleModels,
      role: 'writer',
      providerFactory: (modelId: string) => providers.forModel(modelId),
      toolExecutor: executor,
      autoApprove,
      events,
      errorClassifier: createErrorClassifier(),
      session,
      progressLedger,
      contextTransform: async (msgs, callOpts) => {
        const result = await maybeCompact(msgs, {
          triggerTokens: Math.floor(contextWindowFor(model) * 0.75),
          preserveLastTurns: config.compaction.preserveLastTurns,
          summarizer: plannerProvider,
          summaryModel: plannerResolution.model,
          ledger: progressLedger.snapshot(),
          tools: sanitized.definitions,
          // Post-400 overflow recovery: the provider rejected the request,
          // so compact regardless of the token estimate.
          ...(callOpts?.force ? { force: true, mode: 'overflow' as const } : {}),
        }, session);
        // Report the replacement so the loop adopts it for later turns.
        return result.compacted
          ? { messages: result.messages, compacted: true }
          : result.messages;
      },
    });

    // Persist the new turn's outputs (everything past the prior history).
    for (const msg of result.messages.slice(history.length)) {
      try { await session.append({ type: 'message', ts: new Date().toISOString(), message: msg }); } catch { /* swallow */ }
    }
    if (!json) stdout.write('\n');
    return result.stopReason === 'error' ? 2 : 0;
  },
};
