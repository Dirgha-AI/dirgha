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
import { drainBackgroundShellNotifications } from "../../tools/shell-bg.js";
import { drainSubagentReports } from "../../subagents/reports.js";
import { runAgentLoop } from '../../kernel/agent-loop.js';
import { createEventStream } from '../../kernel/event-stream.js';
import type { Message } from '../../kernel/types.js';
import { ProviderRegistry } from '../../providers/index.js';
import { builtInTools, createToolExecutor, createToolRegistry } from '../../tools/index.js';
import { renderStreamingEvents } from '../../tui/renderer.js';
import { createSessionStore, formatSessionPicker } from '../../context/session.js';
import { searchHitsAsSummaries, searchSessionTranscripts } from '../../context/session-search.js';
import { contextWindowFor, resolveModelAlias } from '../../intelligence/prices.js';
import { resolveRoleModel } from '../../intelligence/role-models.js';
import { appendStepCost } from '../../intelligence/cost-ledger.js';
import { lastSessionModel } from '../../context/model-switch.js';
import {
  compactionConfigFields,
  maybeCompact,
} from '../../context/compaction.js';
import { ProgressLedgerTracker, messageText } from '../../context/progress-ledger.js';
import { appendAudit } from '../../audit/writer.js';
import { loadConfig } from '../config.js';
import { createErrorClassifier } from '../../intelligence/error-classifier.js';
import { parseFlags } from '../flags.js';
import { style, defaultTheme } from '../../tui/theme.js';
import { createRuntimePermissionEngine } from '../../safety/lokahi-runtime.js';
import { createHeadlessPermissionEngine } from '../../safety/headless-policy.js';
import { createDefaultGuardDecisionLog } from '../../safety/guard/default-log.js';
import { isAutoApprove, MODES, resolveMode, type Mode } from '../../context/mode.js';
import type { Subcommand } from './index.js';
import { applyReplayWindow } from '../replay-window.js';
import {
  continuityFlagError,
  resolveContinuity,
  type ContinuityFlags,
} from '../session-continuity.js';

export const resumeSubcommand: Subcommand = {
  name: 'resume',
  description: 'Reopen a saved session and continue (dirgha resume <id> [prompt])',
  async run(argv): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    if (flags.help === true || flags.h === true || argv[0] === "help") {
      stdout.write('usage: dirgha resume [<session-id>] [new prompt]\n');
      stdout.write('       dirgha resume --continue [new prompt]        Continue the most recent session\n');
      stdout.write('       dirgha resume --session <id> [new prompt]    Continue a session by id\n');
      stdout.write('       dirgha resume <id> --fork [new prompt]       Continue in a new session\n');
      stdout.write('  With no id, prints a resume picker (updated / name / id).\n');
      stdout.write('       dirgha resume --search <query>               Filter the resume picker by transcript text\n');
    stdout.write('       dirgha resume <id> --no-replay [prompt]     Continue without replaying saved history\n');
    stdout.write('       dirgha resume <id> --replay-limit <n>       Replay only the last n saved messages\n');
      stdout.write('       dirgha resume <id> --headless [prompt]      Force the headless policy engine (default without a TTY)\n');
      return 0;
    }
    if (flags.session === true) {
      stderr.write('dirgha resume: --session requires a session id\n');
      return 2;
    }
    const continuity: ContinuityFlags = {
      continue: flags.continue === true,
      session: typeof flags.session === 'string' ? flags.session : undefined,
      fork: flags.fork === true,
    };
    const positionalId = positionals[0];
    if (positionalId && continuity.session) {
      stderr.write('dirgha resume: give the session id once (positional or --session)\n');
      return 2;
    }
    if (positionalId && continuity.continue) {
      stderr.write('dirgha resume: use --continue or a session id, not both\n');
      return 2;
    }
    if (positionalId && !continuity.session) continuity.session = positionalId;
    let sessionId = continuity.session;
    if (continuity.continue || continuity.fork) {
      const flagError = continuityFlagError(continuity);
      if (flagError) {
        stderr.write(`dirgha resume: ${flagError}\n`);
        return 2;
      }
      const resolved = await resolveContinuity(continuity);
      if (!resolved.ok) {
        stderr.write(`dirgha resume: ${resolved.error}\n`);
        return 1;
      }
      sessionId = resolved.sessionId;
    }
    if (!sessionId) {
      const store = createSessionStore();
      const search = typeof flags.search === 'string' ? flags.search.trim() : '';
      if (search) {
        const hits = await searchSessionTranscripts(search, { directory: store.directory, limit: 20 });
        if (flags.json === true) {
          stdout.write(`${JSON.stringify({ query: search, sessions: searchHitsAsSummaries(hits) })}\n`);
        } else if (hits.length === 0) {
          stdout.write(`No saved sessions match "${search}".\n`);
        } else {
          stdout.write(`Resume picker — matches for "${search}" (${hits.length}):\n`);
          for (const hit of hits) {
            const name = hit.title?.trim() ? hit.title.trim() : '(unnamed)';
            const updated = hit.updatedAt.slice(0, 16).replace('T', ' ');
            stdout.write(`  ${updated}  ${name}  [${hit.id}]  ${hit.messageCount} msg\n    ${hit.snippet}\n`);
          }
          stdout.write('\nContinue with: dirgha resume <session-id> [prompt]\n');
        }
        return 0;
      }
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
    const newPrompt = (positionalId !== undefined ? positionals.slice(1) : positionals)
      .join(' ')
      .trim();
    const json = flags.json === true;

    const sessions = createSessionStore();
    let session = await sessions.open(sessionId);
    if (!session) {
      const matches = (await sessions.list()).filter((id) => id.startsWith(sessionId!));
      if (matches.length === 1) {
        sessionId = matches[0]!;
        session = await sessions.open(sessionId);
      } else if (matches.length > 1) {
        stderr.write(
          `Session id ${sessionId} is ambiguous — matches: ${matches.sort().slice(0, 5).join(", ")}\n`,
        );
        return 1;
      }
    }
    if (!session) {
      stderr.write(`Session ${sessionId} not found in ~/.dirgha/sessions/.\nRun 'dirgha resume' to list saved sessions.\n`);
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

    let replayLimit: number | undefined;
    if (typeof flags['replay-limit'] === 'string') {
      const parsed = Number(flags['replay-limit']);
      if (!Number.isInteger(parsed) || parsed < 0) {
        stderr.write('dirgha resume: --replay-limit expects a non-negative integer\n');
        return 2;
      }
      replayLimit = parsed;
    }
    const replayed = applyReplayWindow(history, {
      noReplay: flags['no-replay'] === true || replayLimit === 0,
      limit: replayLimit,
    });
    history.splice(0, history.length, ...replayed);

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
    const autoApprove = isAutoApprove(mode);
    // With no TTY there is no approval prompt, so the interactive engine
    // would block every write/exec on an approval that can never arrive.
    // Use the headless policy engine (the one `dirgha run` uses) for a
    // scripted resume; --headless forces it, --yolo keeps the runtime
    // engine's auto-approve path.
    const useHeadless = !autoApprove && (flags.headless === true || process.stdin.isTTY !== true);
    const permission = useHeadless
      ? createHeadlessPermissionEngine(process.cwd(), {
          guardLog,
          onAdvisory: (msg) => stderr.write(`${msg}\n`),
        })
      : createRuntimePermissionEngine({
          cwd: process.cwd(),
          modules: config.modules,
          executionMode: mode,
          guardLog,
        });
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
      drainBackgroundShellNotifications: () => drainBackgroundShellNotifications(sessionId),
      drainSubagentReports: () => drainSubagentReports(sessionId),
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
          ...compactionConfigFields(config.compaction),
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

    if (!json) stdout.write('\n');
    return result.stopReason === 'error' ? 2 : 0;
  },
};
