/**
 * `dirgha ask "prompt"` — headless one-shot with tools.
 *
 * Semantically equivalent to passing a bare positional prompt to
 * `dirgha` on the command line (handled in main.ts), but spelled
 * explicitly so scripts can be self-documenting and unambiguous. We
 * default `--max-turns` to 30 (v1 parity) and forward everything else
 * through the main agent path.
 *
 * Implementation mirrors main.ts's non-interactive branch — we don't
 * delegate to it because that path lives inside a top-level async
 * `main()` with early exits, which makes it awkward to reuse as a
 * function. Keeping the one-shot pipeline here keeps the subcommand
 * composable and testable.
 */

import { stdout, stderr } from "node:process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseFlags } from "../flags.js";
import { loadConfig } from "../config.js";
import { ProviderRegistry } from "../../providers/index.js";
import {
  builtInTools,
  createToolExecutor,
  createToolRegistry,
} from "../../tools/index.js";
import { createEventStream } from "../../kernel/event-stream.js";
import { runAgentLoop } from "../../kernel/agent-loop.js";
import { renderStreamingEvents } from "../../tui/renderer.js";
import {
  createHeadlessPermissionEngine,
  headlessAllowedTools,
} from "../../safety/headless-policy.js";
import { createDefaultGuardDecisionLog } from "../../safety/guard/default-log.js";
import { enforceMode } from "../../context/mode-enforcement.js";
import type { AgentResult, Message } from "../../kernel/types.js";
import { modePreamble, type Mode } from "../../context/mode.js";
import type { Subcommand } from "./index.js";
import { loadSoul } from "../../context/soul.js";
import { loadProjectPrimer, composeSystemPrompt } from "../../context/primer.js";
import {
  loadAutoMemoryContext,
  makeTurnMemoryNote,
  recordAutoMemory,
} from "../../context/auto-memory.js";
import { ledgerScope, renderLedgerContext } from "../../context/ledger.js";
import { queryKb } from "../../context/kb-query.js";
import { probeGitState, renderGitState } from "../../context/git-state.js";
import { loadHeadlessMcpTools } from "../headless-mcp.js";
import {
  mergeLoopGuardConfig,
  parseLoopGuardFlags,
  parseProviderTimeoutFlag,
} from "../headless-options.js";

const DEFAULT_ASK_MAX_TURNS = 30;

const ASK_USAGE =
  'usage: dirgha ask "your prompt" [-m <model>] [-s <system>] [--mode <plan|act|verify|ask>] [--max-turns N] [--cwd <dir>] [--max-identical-refusals N] [--max-identical-errors N] [--max-repeated-tool-calls N] [--provider-timeout-ms MS] [--no-mcp] [--json]';

async function buildAskSystem(opts: {
  cwd: string;
  mode: Mode;
  userSystem?: string;
  firstTurn?: string;
  lspContext?: string;
  autoMemory?: boolean;
}): Promise<string> {
  const [soulLoaded, primerLoaded, ledgerCtx, autoMemoryCtx] = await Promise.all([
    Promise.resolve(loadSoul()),
    Promise.resolve(loadProjectPrimer(opts.cwd)),
    renderLedgerContext(ledgerScope("default")).catch(() => ""),
    loadAutoMemoryContext({
      enabled: opts.autoMemory === true,
      cwd: opts.cwd,
    }).catch(() => ""),
  ]);

  let kbCtx: string | undefined;
  if (opts.firstTurn) {
    kbCtx = await queryKb(opts.firstTurn, 5).catch(() => undefined);
  }

  return composeSystemPrompt({
    soul: soulLoaded.text,
    modePreamble: modePreamble(opts.mode),
    primer: primerLoaded.primer,
    autoMemoryContext: autoMemoryCtx,
    ledgerContext: ledgerCtx,
    kbContext: kbCtx,
    lspContext: opts.lspContext,
    gitState: renderGitState(probeGitState(opts.cwd)),
    userSystem: opts.userSystem,
  });
}

export const askSubcommand: Subcommand = {
  name: "ask",
  description: "Headless one-shot agent (with tools, --max-turns 30 default)",
  async run(argv, ctx): Promise<number> {
    const { flags, positionals } = parseFlags(argv);
    if (flags.help === true || flags.h === true) {
      stdout.write(`${ASK_USAGE}\n`);
      return 0;
    }
    const prompt = positionals.join(" ").trim();
    if (!prompt) {
      stderr.write(`${ASK_USAGE}\n`);
      return 1;
    }
    const loopGuardFlagResult = parseLoopGuardFlags(flags);
    const timeoutFlagResult = parseProviderTimeoutFlag(flags);
    const optionErrors = [
      ...loopGuardFlagResult.errors,
      ...(timeoutFlagResult.error ? [timeoutFlagResult.error] : []),
    ];
    if (optionErrors.length > 0) {
      stderr.write(`${optionErrors.join("\n")}\n${ASK_USAGE}\n`);
      return 1;
    }
    // Honour --cwd so callers can scope tool calls to a specific directory
    // without spawning the whole process under that dir. Falls back to the
    // SubcommandCtx-supplied cwd (which is process.cwd()).
    const cwdFlag = typeof flags.cwd === "string" ? flags.cwd : undefined;
    const cwd = cwdFlag ? resolve(cwdFlag) : ctx.cwd;
    if (cwdFlag && !existsSync(cwd)) {
      stderr.write(`--cwd: directory does not exist: ${cwd}\n`);
      return 1;
    }
    const config = await loadConfig(cwd);
    if (flags.lsp === true) {
      config.lsp = { ...(config.lsp ?? {}), enabled: true };
    }
    if (flags["no-lsp"] === true) {
      config.lsp = { ...(config.lsp ?? {}), enabled: false };
    }
    const loopGuard = mergeLoopGuardConfig(
      config.loopGuard,
      loopGuardFlagResult.loopGuard,
    );
    const providerTimeoutMs =
      timeoutFlagResult.timeoutMs ?? config.providerTimeoutMs;
    const mcpEnabled = flags["no-mcp"] !== true;
    const { configureLsp, renderLspContext, getLspManager } = await import(
      "../../lsp/index.js"
    );
    configureLsp(config.lsp, {
      cwd,
      onNotice: (msg) => stderr.write(`${msg}\n`),
    });
    const { resolveModelAlias } = await import("../../intelligence/prices.js");
    const explicitModel =
      typeof flags.model === "string"
        ? flags.model
        : typeof flags.m === "string"
          ? flags.m
          : undefined;
    let model: string;
    if (explicitModel !== undefined) {
      const { resolveModelFlag } = await import("../model-flag.js");
      const resolved = resolveModelFlag(explicitModel);
      if (resolved.error) {
        stderr.write(`${resolved.error}\n`);
        return 2;
      }
      model = resolved.model;
    } else {
      model = resolveModelAlias(config.model);
    }
    const userSystem =
      typeof flags.system === "string"
        ? flags.system
        : typeof flags.s === "string"
          ? flags.s
          : undefined;
    const maxTurns =
      typeof flags["max-turns"] === "string"
        ? Number.parseInt(flags["max-turns"], 10)
        : DEFAULT_ASK_MAX_TURNS;
    const json = flags.json === true;
    const resolvedMode = (typeof flags.mode === "string" ? flags.mode : "act") as Mode;
    const modeHooks = enforceMode(resolvedMode);
    const lspContext = await renderLspContext(cwd, {
      ...(config.lsp?.maxFiles !== undefined
        ? { maxFiles: config.lsp.maxFiles }
        : {}),
    }).catch(() => "");
    const system = await buildAskSystem({
      cwd,
      mode: resolvedMode,
      userSystem,
      firstTurn: prompt,
      lspContext,
      autoMemory: config.autoMemory === true,
    });

    const providers = new ProviderRegistry(
      providerTimeoutMs !== undefined ? { timeoutMs: providerTimeoutMs } : {},
    );
    const registry = createToolRegistry(builtInTools);

    // Register `task` tool for sub-agent delegation (same pattern as main.ts).
    const { SubagentDelegator } = await import("../../subagents/delegator.js");
    const { createTaskTool } = await import("../../tools/task.js");
    const taskDelegatorRef: { current: any } = { current: null };
    registry.register(
      createTaskTool({
        delegate: async (req: any) => {
          if (!taskDelegatorRef.current)
            throw new Error("subagent delegator not yet initialised");
          return taskDelegatorRef.current.delegate(req);
        },
      } as any),
    );

    const sessionId = randomUUID();
    const events = createEventStream();

    if (json)
      events.subscribe((ev) => {
        stdout.write(`${JSON.stringify(ev)}\n`);
      });
    else
      events.subscribe(
        renderStreamingEvents({ showThinking: config.showThinking }),
      );

    // Headless subcommands bypass main.ts's interactive permission engine.
    // Install the fail-closed Lokahi-backed engine explicitly so secrets,
    // path escapes and destructive shell remain refused in `dirgha ask`.
    const guardLog = createDefaultGuardDecisionLog();

    // Load configured MCP servers (same config sources as the interactive
    // CLI: ~/.dirgha/mcp.json, project .mcp.json/.cursor/mcp.json,
    // config.mcpServers, opt-in Savvy). Bridged tools are added to the
    // registry and to the headless allowlist; every call still goes through
    // the headless permission engine and the Guard decision log.
    let mcpShutdown: () => Promise<void> = async () => {};
    const mcpToolNames: string[] = [];
    if (mcpEnabled) {
      try {
        const mcp = await loadHeadlessMcpTools({
          cwd,
          config,
          onWarn: (msg) => stderr.write(`warning: ${msg}\n`),
        });
        mcpShutdown = mcp.shutdown;
        for (const tool of mcp.tools) {
          try {
            registry.register(tool);
            mcpToolNames.push(tool.name);
          } catch (err) {
            stderr.write(
              `warning: mcp tool '${tool.name}' not registered: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          }
        }
      } catch (err) {
        stderr.write(
          `warning: MCP load failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    const permission = createHeadlessPermissionEngine(cwd, {
      onAdvisory: (msg) => stderr.write(`${msg}\n`),
      guardLog,
      extraAllowedTools: mcpToolNames,
    });
    const executor = createToolExecutor({
      registry,
      cwd,
      sessionId,
      permission,
      guardLog,
      executionMode: resolvedMode,
    });
    const sanitized = registry.sanitize({
      descriptionLimit: 200,
      allowlist: headlessAllowedTools(mcpToolNames),
    });
    const messages: Message[] = [];
    if (system) messages.push({ role: "system", content: system });
    messages.push({ role: "user", content: prompt });

    const resolvedProvider = providers.forModel(model);

    taskDelegatorRef.current = new SubagentDelegator({
      registry,
      providers,
      defaultModel: model,
      cwd,
      parentSessionId: sessionId,
    });

    let result: AgentResult;
    try {
      result = await runAgentLoop({
        sessionId,
        model,
        messages,
        tools: sanitized.definitions,
        maxTurns,
        provider: resolvedProvider,
        toolExecutor: executor,
        events,
        ...(modeHooks !== undefined ? { hooks: modeHooks } : {}),
        ...(Object.keys(loopGuard).length > 0 ? { loopGuard } : {}),
      });
    } finally {
      await Promise.race([
        Promise.allSettled([
          getLspManager().shutdown(),
          mcpShutdown().catch(() => {}),
        ]),
        new Promise((r) => setTimeout(r, 1500)),
      ]).catch(() => {});
    }
    if (result.stopReason !== "error") {
      try {
        await recordAutoMemory(
          { enabled: config.autoMemory === true, cwd },
          makeTurnMemoryNote(prompt, result.stopReason),
        );
      } catch {
        /* auto-memory write failures must not break the command */
      }
    }
    if (!json) stdout.write("\n");
    return result.stopReason === "error" ? 2 : 0;
  },
};
