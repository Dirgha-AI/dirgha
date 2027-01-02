/**
 * `dirgha models <list|default|info|route>` — richer model management.
 *
 *   list                      Table of every model in the catalogue.
 *   default [modelId]         Print the current default, or persist
 *                             `modelId` into ~/.dirgha/config.json.
 *   info <modelId>            Pricing + provider + rough context
 *                             window for a single model.
 *   route [options]           Deterministic model router: rank the catalogue
 *                             for a task and budget, explain the choice.
 *
 * Complements the simpler `dirgha models` already implemented in
 * `models-cmd.ts`; this subcommand supersedes it via the dispatcher.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stdout, stderr } from 'node:process';
import {
  MAX_ROUTE_LIMIT,
  ROUTE_BUDGETS,
  ROUTE_NEEDS,
  ROUTE_TASKS,
  renderRouteDecision,
  routeModel,
  type RouteBudget,
  type RouteNeed,
  type RouteTask,
} from '../../intelligence/model-router.js';
import { PRICES, contextWindowFor } from '../../intelligence/prices.js';
import { isProviderConfigured } from '../../providers/catalogues.js';
import { refreshAllModels, readCache, writeCache, isCacheFresh, type ModelsCache } from '../../intelligence/models-refresh.js';
import {
  fetchModelsDev,
  writeCache as writeModelsDevCache,
  type ModelsDevCatalog,
} from '../../intelligence/models-dev-sync.js';
import { findProviderById, listProviders } from '../../auth/providers.js';
import { routeModel as providerForModel } from '../../providers/dispatch.js';
import { style, defaultTheme } from '../../tui/theme.js';
import { parseFlags, type ParsedFlags } from '../flags.js';
import { fail, isJsonFlag, emitJson, ok } from '../json.js';
import { toggleFavouriteModel } from '../../intelligence/model-favourites.js';
import { authenticatedProviderEnvs } from '../provider-defaults.js';
import { buildModelCatalogue } from '../../intelligence/model-catalogue.js';
import {
  filterModels,
  formatAmbiguousModelError,
  formatModelPrice,
  resolveModelSelection,
} from '../../intelligence/model-search.js';
import { readRecentModelsSync, recordRecentModel } from '../../intelligence/recent-models.js';
import { runModelPickerDetached } from '../model-picker.js';
import type { Subcommand } from './index.js';

// Providers that need no API key (local runtimes and the hosted account).
const NO_KEY_PROVIDERS = new Set(['ollama', 'llamacpp', 'vllm', 'cluster', 'machine1', 'dirgha']);

function configPath(): string {
  return join(homedir(), '.dirgha', 'config.json');
}

async function readConfig(): Promise<Record<string, unknown>> {
  const text = await readFile(configPath(), 'utf8').catch(() => '');
  if (!text) return {};
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
}

async function writeConfig(cfg: Record<string, unknown>): Promise<void> {
  await mkdir(join(homedir(), '.dirgha'), { recursive: true, mode: 0o700 });
  await writeFile(configPath(), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

/**
 * Env vars that authenticate a provider, from the shared provider registry.
 * Returns `[]` for providers that need no key and `null` for an unknown
 * provider — never treats "unmapped" as configured (the old bug that marked
 * nine unkeyed providers as configured).
 */
function providerEnvVars(provider: string): readonly string[] | null {
  if (NO_KEY_PROVIDERS.has(provider)) return [];
  const info = findProviderById(provider);
  return info ? info.envVars : null;
}

function configured(provider: string): boolean {
  const envVars = providerEnvVars(provider);
  if (envVars === null) return false;
  if (envVars.length === 0) return true;
  return envVars.some((env) => Boolean(process.env[env]?.trim().length));
}

function configuredLabel(provider: string): string {
  const envVars = providerEnvVars(provider);
  if (envVars === null) return 'unknown provider';
  if (envVars.length === 0) return provider === 'dirgha' ? 'account sign-in' : 'no key required';
  const present = envVars.find((env) => Boolean(process.env[env]?.trim().length));
  if (present) return 'configured';
  return `set ${envVars[0]} to enable`;
}

function priceText(value: number): string {
  return value === 0 ? 'free' : `$${value.toFixed(2)}/M`;
}

function runListFiltered(query: string): number {
  const matches = filterModels(buildModelCatalogue(), query);
  if (matches.length === 0) {
    stdout.write(`\nNo models match "${query}".\n`);
    return 0;
  }
  stdout.write(
    `\n${style(defaultTheme.accent, 'Model catalogue')} — ${matches.length} match${matches.length === 1 ? '' : 'es'} for "${query}"\n\n`,
  );
  const idWidth = Math.max(28, ...matches.map((m) => m.model.id.length));
  const providerWidth = Math.max(8, ...matches.map((m) => m.model.provider.length));
  stdout.write(
    `  ${'#'.padStart(2)}  ${'model'.padEnd(idWidth)}  ${'provider'.padEnd(providerWidth)}  ${'in/out per M'.padEnd(14)}  tag\n`,
  );
  matches.forEach((match, index) => {
    const m = match.model;
    const tag = m.free ? 'free' : '';
    stdout.write(
      `  ${String(index + 1).padStart(2)}  ${m.id.padEnd(idWidth)}  ${m.provider.padEnd(providerWidth)}  ${(m.free ? '$0/$0' : formatModelPrice(m.inputPerM, m.outputPerM)).padEnd(14)}  ${tag}\n`,
    );
  });
  stdout.write(`\nUse \`dirgha models default <id>\` to persist a new default.\n`);
  return 0;
}

async function runListInteractive(): Promise<number> {
  const cfg = await readConfig();
  const defaultModel = typeof cfg.model === 'string' ? cfg.model : process.env.DIRGHA_MODEL ?? '';
  const recent = readRecentModelsSync();
  const result = await runModelPickerDetached({
    models: buildModelCatalogue(),
    currentModel: defaultModel || undefined,
    defaultModel: defaultModel || undefined,
    recentModels: recent,
  });
  if (!result.id) {
    stdout.write(style(defaultTheme.muted, 'cancelled — default model unchanged\n'));
    return 0;
  }
  const match = PRICES.find(p => p.model === result.id);
  cfg.model = result.id;
  await writeConfig(cfg);
  await recordRecentModel(result.id);
  stdout.write(`${style(defaultTheme.success, '✓')} default model set to ${result.id}${match ? ` (${match.provider})` : ''}\n`);
  return 0;
}

async function runList(json: boolean, query: string, interactive: boolean): Promise<number> {
  if (json) {
    emitJson(ok(PRICES));
    return 0;
  }
  if (query.trim().length > 0) return runListFiltered(query.trim());
  if (interactive) return runListInteractive();
  stdout.write(`\n${style(defaultTheme.accent, 'Model catalogue')}\n`);
  const byProvider = new Map<string, typeof PRICES>();
  for (const row of PRICES) {
    const bucket = byProvider.get(row.provider) ?? [];
    bucket.push(row);
    byProvider.set(row.provider, bucket);
  }
  for (const [provider, rows] of byProvider) {
    const label = configuredLabel(provider);
    const marker = configured(provider)
      ? style(defaultTheme.success, label)
      : style(defaultTheme.muted, label);
    stdout.write(`\n${style(defaultTheme.userPrompt, provider)}  (${marker})\n`);
    for (const row of rows) {
      const retired = row.retired ? `  ${style(defaultTheme.muted, '(unavailable)')}` : '';
      stdout.write(`  ${row.model.padEnd(44)}  in ${priceText(row.inputPerM).padEnd(10)} out ${priceText(row.outputPerM)}${retired}\n`);
    }
  }
  stdout.write(`\nUse \`dirgha models default <id>\` to persist a new default.\n`);
  return 0;
}

async function runDefault(id: string | undefined, cwd: string, json: boolean): Promise<number> {
  if (!id) {
    const cfg = await readConfig();
    const { loadConfig } = await import('../config.js');
    const loaded = await loadConfig(cwd);
    const current = loaded.model;
    let provider = 'unknown';
    try { provider = providerForModel(current); } catch { /* unknown bare id */ }
    const envVars = providerEnvVars(provider);
    let keyStatus: string;
    if (envVars === null) keyStatus = 'unknown provider';
    else if (envVars.length === 0) keyStatus = provider === 'dirgha' ? 'account sign-in' : 'no key required';
    else {
      const present = envVars.find((env) => Boolean(process.env[env]?.trim().length));
      keyStatus = present
        ? `${present} set`
        : `${envVars[0]} missing; run \`dirgha models default <id>\` or pass \`-m <id>\``;
    }
    if (json) {
      const source =
        typeof cfg.model === 'string' && cfg.model.length > 0
          ? configPath()
          : process.env.DIRGHA_MODEL
            ? 'DIRGHA_MODEL'
            : 'built-in default';
      emitJson(ok({ model: current, provider, keyStatus, source }));
      return 0;
    }
    stdout.write(`${current}\n`);
    stderr.write(`  provider ${provider} — ${keyStatus}\n`);
    if (typeof cfg.model === 'string' && cfg.model.length > 0) {
      stderr.write(`  source: ${configPath()}\n`);
    } else if (process.env.DIRGHA_MODEL) {
      stderr.write(`  source: DIRGHA_MODEL\n`);
    } else {
      const stored = authenticatedProviderEnvs();
      stderr.write(`  source: built-in default${stored.length > 0 ? ` resolved from stored ${stored.join(', ')}` : ' (no provider key stored)'}\n`);
    }
    return 0;
  }
  const resolved = resolveModelSelection(id, buildModelCatalogue());
  if (resolved.kind === 'ambiguous') {
    const message = formatAmbiguousModelError(id, resolved.candidates, resolved.total);
    if (json) {
      emitJson(fail('INVALID_ARGUMENT', message, 'pass a longer model id'));
      return 2;
    }
    stderr.write(`${message}\n`);
    return 2;
  }
  const target = resolved.kind === 'exact' || resolved.kind === 'unique' ? resolved.id : id;
  const match = PRICES.find(p => p.model === target);
  const warning = !match
    ? `${target} is not in the catalogue. Models with no route will still work if the provider accepts it.`
    : match.retired
      ? `warning: ${target} is no longer offered by ${match.provider}; pick a live model (for example nvidia/nemotron-3.5-lightning:free).`
      : undefined;
  const cfg = await readConfig();
  cfg.model = target;
  await writeConfig(cfg);
  await recordRecentModel(target);
  if (json) {
    emitJson(ok({
      model: target,
      provider: match?.provider ?? null,
      matched: Boolean(match),
      retired: match?.retired === true,
      ...(warning ? { warning } : {}),
    }));
    return 0;
  }
  if (warning) stderr.write(`${warning}\n`);
  stdout.write(`${style(defaultTheme.success, '✓')} default model set to ${target}${match ? ` (${match.provider})` : ''}\n`);
  return 0;
}

function runInfo(id: string, json: boolean): number {
  const resolved = resolveModelSelection(id, buildModelCatalogue());
  if (resolved.kind === 'ambiguous') {
    const message = formatAmbiguousModelError(id, resolved.candidates, resolved.total);
    if (json) {
      emitJson(fail('INVALID_ARGUMENT', message, 'pass a longer model id'));
      return 1;
    }
    stderr.write(`${message}\n`);
    return 1;
  }
  const target = resolved.kind === 'exact' || resolved.kind === 'unique' ? resolved.id : id;
  const all = PRICES.filter(p => p.model === target);
  if (all.length === 0) {
    const entry = buildModelCatalogue().find(m => m.id === target);
    if (!entry) {
      if (json) {
        emitJson(fail('NOT_FOUND', `model "${id}" is not in the catalogue`, 'run "dirgha models list" to see the catalogue'));
        return 1;
      }
      stderr.write(`model "${id}" is not in the catalogue\n`);
      return 1;
    }
    if (json) {
      emitJson(ok([{
        model: entry.id,
        provider: entry.provider,
        inputPerM: entry.inputPerM,
        outputPerM: entry.outputPerM,
        contextWindow: entry.contextWindow ?? contextWindowFor(entry.id),
        configured: isProviderConfigured(entry.provider),
      }]));
      return 0;
    }
    stdout.write(`\n${style(defaultTheme.accent, entry.id)}\n`);
    stdout.write(`  provider       ${entry.provider}\n`);
    if (entry.label) stdout.write(`  label          ${entry.label}\n`);
    stdout.write(`  context        ${(entry.contextWindow ?? contextWindowFor(entry.id)).toLocaleString()} tokens\n`);
    stdout.write(`  input / M      ${priceText(entry.inputPerM)}\n`);
    stdout.write(`  output / M     ${priceText(entry.outputPerM)}\n`);
    stdout.write(`  configured?    ${configuredLabel(entry.provider)}\n\n`);
    return 0;
  }
  if (json) {
    emitJson(ok(all.map(row => ({
      ...row,
      contextWindow: contextWindowFor(row.model),
      configured: isProviderConfigured(row.provider),
    }))));
    return 0;
  }
  for (const row of all) {
    stdout.write(`\n${style(defaultTheme.accent, row.model)}\n`);
    stdout.write(`  provider       ${row.provider}\n`);
    if (row.family) stdout.write(`  family         ${row.family}\n`);
    if (row.retired) {
      stdout.write(`  status         unavailable (no longer offered by ${row.provider})\n`);
    }
    // Context window comes from the per-row override OR the canonical
    // CONTEXT_WINDOWS map (in prices.ts) — `contextWindowFor` handles
    // both, falls back to DEFAULT_CONTEXT_WINDOW only when neither has
    // an entry. Surfacing it always so the user always knows the cap.
    stdout.write(`  context        ${contextWindowFor(row.model).toLocaleString()} tokens\n`);
    if (row.maxOutput !== undefined) {
      stdout.write(`  max output     ${row.maxOutput.toLocaleString()} tokens\n`);
    }
    stdout.write(`  input / M      ${priceText(row.inputPerM)}\n`);
    stdout.write(`  output / M     ${priceText(row.outputPerM)}\n`);
    if (row.cachedInputPerM !== undefined) stdout.write(`  cached in / M  $${row.cachedInputPerM.toFixed(2)}\n`);
    if (row.supportsTools !== undefined) {
      stdout.write(`  tools          ${row.supportsTools ? 'yes' : 'no'}\n`);
    }
    if (row.supportsThinking !== undefined) {
      stdout.write(`  thinking       ${row.supportsThinking ? 'yes' : 'no'}\n`);
    }
    stdout.write(`  configured?    ${configuredLabel(row.provider)}\n`);
  }
  stdout.write('\n');
  return 0;
}

function usage(): string {
  return [
    'usage:',
    '  dirgha models list [query] [--no-pick] [--json]   (TTY: type-to-filter picker; Enter sets the default)',
    '  dirgha models default [modelId] [--json]',
    '  dirgha models info <modelId> [--json]',
    '  dirgha models refresh [--json]           Fetch live model ids from configured providers',
    '  dirgha models catalogue [--json]         Refresh the public models.dev catalogue used by list',
    '  dirgha models cache [--json]             Show the cached live catalogue',
    '  dirgha models favourite <modelId> [--json] Toggle a picker favourite (sorted after the default)',
    '  dirgha models route [--task code|review|plan|chat|vision|long-context|tools]',
    '                      [--budget cheap|balanced|best] [--needs tools,vision,thinking,long-context]',
    '                      [--max-input-price N] [--max-output-price N] [--provider P]',
    '                      [--configured-only] [--limit N] [--json]',
  ].join('\n');
}

const ROUTE_USAGE = `usage: dirgha models route [options]

Options:
  --task <code|review|plan|chat|vision|long-context|tools>  Task kind (default code).
  --budget <cheap|balanced|best>                            Cost/quality weight (default balanced).
  --needs <tools,vision,thinking,long-context>              Extra hard requirements.
  --max-input-price <usd-per-M>                             Reject models priced above this input price.
  --max-output-price <usd-per-M>                            Reject models priced above this output price.
  --provider <id>                                           Only consider one provider.
  --configured-only                                         Only providers whose key is set (or keyless).
  --limit <n>                                               Ranked candidates to print (1-50, default 5).
  --json                                                    Print the decision as JSON.`;

function routeUsageError(message: string, json: boolean): number {
  if (json) {
    emitJson(fail('INVALID_ARGUMENT', message, 'run dirgha models route --help'));
    return 2;
  }
  stderr.write(`${message}\n${ROUTE_USAGE}\n`);
  return 2;
}

function routeStringFlag(flags: ParsedFlags['flags'], name: string): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`--${name} requires a value`);
  return value;
}

function routeNumberFlag(flags: ParsedFlags['flags'], name: string): number | undefined {
  const raw = routeStringFlag(flags, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value) || value < 0) {
    throw new Error(`--${name} must be a non-negative number`);
  }
  return value;
}

async function runRoute(argv: string[], json: boolean): Promise<number> {
  const { flags, positionals, unknownFlags } = parseFlags(argv);
  if (flags.help === true || flags.h === true) {
    stdout.write(`${ROUTE_USAGE}\n`);
    return 0;
  }
  if (positionals.length > 0) return routeUsageError(`unexpected argument: ${positionals[0]}`, json);
  const allowed = [
    'task',
    'budget',
    'needs',
    'max-input-price',
    'max-output-price',
    'provider',
    'configured-only',
    'limit',
    'help',
    'h',
  ];
  // A value flag followed by another flag (or a negative number) is left as
  // `true` by parseFlags; report the missing value before the stray token is
  // blamed as an unknown option.
  for (const name of ['task', 'budget', 'needs', 'max-input-price', 'max-output-price', 'provider', 'limit']) {
    if (flags[name] === true) return routeUsageError(`--${name} requires a value`, json);
  }
  for (const name of Object.keys(flags)) {
    if (!allowed.includes(name)) return routeUsageError(`unknown option: --${name}`, json);
  }
  if (unknownFlags.length > 0) return routeUsageError(`unknown option: --${unknownFlags[0]}`, json);

  let task: RouteTask = 'code';
  let budget: RouteBudget = 'balanced';
  let needs: RouteNeed[] = [];
  let maxInputPrice: number | undefined;
  let maxOutputPrice: number | undefined;
  let limit: number | undefined;
  let provider: string | undefined;
  let configuredOnly = false;
  try {
    const taskValue = routeStringFlag(flags, 'task');
    if (taskValue !== undefined) {
      if (!(ROUTE_TASKS as readonly string[]).includes(taskValue)) {
        return routeUsageError(`unknown task: ${taskValue} (expected ${ROUTE_TASKS.join(', ')})`, json);
      }
      task = taskValue as RouteTask;
    }
    const budgetValue = routeStringFlag(flags, 'budget');
    if (budgetValue !== undefined) {
      if (!(ROUTE_BUDGETS as readonly string[]).includes(budgetValue)) {
        return routeUsageError(`unknown budget: ${budgetValue} (expected ${ROUTE_BUDGETS.join(', ')})`, json);
      }
      budget = budgetValue as RouteBudget;
    }
    const needsValue = routeStringFlag(flags, 'needs');
    if (needsValue !== undefined) {
      const parsed = needsValue.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      for (const need of parsed) {
        if (!(ROUTE_NEEDS as readonly string[]).includes(need)) {
          return routeUsageError(`unknown need: ${need} (expected ${ROUTE_NEEDS.join(', ')})`, json);
        }
      }
      needs = parsed as RouteNeed[];
    }
    maxInputPrice = routeNumberFlag(flags, 'max-input-price');
    maxOutputPrice = routeNumberFlag(flags, 'max-output-price');
    provider = routeStringFlag(flags, 'provider');
    const configuredRaw = flags['configured-only'];
    if (configuredRaw === true || configuredRaw === 'true') {
      configuredOnly = true;
    } else if (configuredRaw !== undefined && configuredRaw !== 'false') {
      return routeUsageError('--configured-only must be true or false', json);
    }
    const limitValue = routeStringFlag(flags, 'limit');
    if (limitValue !== undefined) {
      const parsed = Number(limitValue);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return routeUsageError('--limit must be a positive integer', json);
      }
      if (parsed > MAX_ROUTE_LIMIT) {
        return routeUsageError(`--limit must be between 1 and ${MAX_ROUTE_LIMIT}`, json);
      }
      limit = parsed;
    }
  } catch (error) {
    return routeUsageError(error instanceof Error ? error.message : String(error), json);
  }

  const decision = routeModel({
    task,
    budget,
    ...(needs.length > 0 ? { needs } : {}),
    ...(maxInputPrice !== undefined ? { maxInputPrice } : {}),
    ...(maxOutputPrice !== undefined ? { maxOutputPrice } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(configuredOnly ? { configuredOnly: true } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  if (json) {
    emitJson(ok(decision));
  } else {
    stdout.write(`${renderRouteDecision(decision)}\n`);
  }
  return decision.chosen === null ? 1 : 0;
}

const CACHE_PATH = join(homedir(), '.dirgha', 'models-cache.json');
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Refresh the public models.dev catalogue cache; null when the fetch fails. */
async function refreshModelsDevCache(): Promise<ModelsDevCatalog | null> {
  try {
    const fresh = await fetchModelsDev(15_000);
    await writeModelsDevCache(fresh);
    return fresh;
  } catch {
    return null;
  }
}

/** `models catalogue` — refresh the public models.dev catalogue used by `models list`. */
async function runCatalogueRefresh(jsonOut: boolean): Promise<number> {
  const fresh = await refreshModelsDevCache();
  if (!fresh) {
    if (jsonOut) {
      emitJson(fail('ENGINE_UNAVAILABLE', 'could not fetch the models.dev catalogue', 'check network access, then retry'));
    } else {
      stderr.write(style(defaultTheme.muted, '(could not fetch the models.dev catalogue — check network access)\n'));
    }
    return 1;
  }
  if (jsonOut) {
    emitJson(ok({
      modelsDev: {
        providers: fresh.providerCount,
        models: fresh.modelCount,
        fetchedAt: fresh.fetchedAt,
      },
    }));
    return 0;
  }
  stdout.write(style(defaultTheme.accent, `models.dev: ${fresh.modelCount} models across ${fresh.providerCount} providers\n`));
  stdout.write(style(defaultTheme.muted, 'cached for `dirgha models list`\n'));
  return 0;
}

async function runRefresh(jsonOut: boolean): Promise<number> {
  const targets = listProviders().map(p => ({
    name: p.id,
    baseUrl: p.baseUrl ?? '',
    apiKey: process.env[p.envVars[0]],
  })).filter(t => t.baseUrl && t.apiKey);
  if (targets.length === 0) {
    if (jsonOut) {
      emitJson(fail('AUTH_REQUIRED', 'no provider keys present in env / pool', 'set at least one with `dirgha login --provider=...`'));
    } else {
      stderr.write(style(defaultTheme.muted, '(no provider keys present in env / pool — set at least one with `dirgha login --provider=...`)\n'));
    }
    return 1;
  }
  if (!jsonOut) {
    stdout.write(style(defaultTheme.muted, `fetching ${targets.length} provider${targets.length === 1 ? '' : 's'} in parallel…\n`));
  }
  const cache = await refreshAllModels({ providers: targets });
  await mkdir(join(homedir(), '.dirgha'), { recursive: true, mode: 0o700 });
  await writeCache(CACHE_PATH, cache);
  const allFailed = cache.providers.length > 0 && cache.providers.every(p => Boolean(p.error));
  if (jsonOut) {
    if (allFailed) {
      const reasons = cache.providers.map(p => `${p.name}: ${p.error}`).join('; ');
      emitJson(fail('ENGINE_UNAVAILABLE', `no provider catalogue could be fetched: ${reasons}`, 'check network access and provider keys, then retry'));
      return 1;
    }
    emitJson(ok(cache));
    return 0;
  }
  stdout.write(style(defaultTheme.accent, `\n${cache.totalModels} models across ${cache.providers.length} providers\n`));
  for (const p of cache.providers) {
    const tag = p.error ? style(defaultTheme.danger, `error: ${p.error}`) : style(defaultTheme.success, `${p.models.length} models`);
    stdout.write(`  ${p.name.padEnd(14)}  ${tag}\n`);
  }
  stdout.write(style(defaultTheme.muted, `\ncached at ${CACHE_PATH}\n`));
  return allFailed ? 1 : 0;
}

async function runCacheShow(jsonOut: boolean): Promise<number> {
  const cache = await readCache(CACHE_PATH);
  if (!cache) {
    if (jsonOut) {
      emitJson(fail('NOT_FOUND', 'no cached model catalogue', 'run `dirgha models refresh`'));
    } else {
      stderr.write(style(defaultTheme.muted, '(no cache yet — run `dirgha models refresh`)\n'));
    }
    return 1;
  }
  const fresh = isCacheFresh(cache, CACHE_TTL_MS);
  if (jsonOut) { emitJson(ok({ ...cache, fresh })); return 0; }
  stdout.write(style(defaultTheme.accent, `Models cache (${fresh ? 'fresh' : 'stale, refresh recommended'})\n`));
  stdout.write(style(defaultTheme.muted, `fetched: ${cache.fetchedAt}\n`));
  for (const p of cache.providers) {
    const head = `  ${p.name.padEnd(14)}`;
    if (p.error) { stdout.write(`${head} ${style(defaultTheme.danger, p.error)}\n`); continue; }
    stdout.write(`${head} ${p.models.length} models\n`);
  }
  return 0;
}

export const modelsSubcommand: Subcommand = {
  name: 'models',
  description: 'List, inspect, and refresh the live model catalogue',
  async run(argv, ctx): Promise<number> {
    const json = isJsonFlag(argv);
    const noPick = argv.includes('--no-pick');
    const args = argv.filter(a => a !== '--json' && a !== '--no-pick');
    const [op, ...rest] = args;
    const arg = rest[0];
    const isHelp = (token: string | undefined): boolean =>
      token === '--help' || token === '-h' || token === 'help';
    if (isHelp(op)) {
      stdout.write(`${usage()}\n  dirgha models refresh\n  dirgha models cache\n`);
      return 0;
    }
    if (!op || op === 'list') {
      if (isHelp(arg)) {
        stdout.write(`${usage()}\n`);
        return 0;
      }
      const interactive = !json && !noPick && Boolean(process.stdout.isTTY) && Boolean(process.stdin.isTTY);
      return runList(json, rest.join(' '), interactive);
    }
    if (op === 'route') return runRoute(rest, json);
    if (op === 'favourite' || op === 'favorite') {
      if (isHelp(arg)) {
        stdout.write(
          'usage: dirgha models favourite <modelId> [--json]\n' +
            '  Toggles the model in the picker favourites (~/.dirgha/favourite-models.json),\n' +
            '  sorted right after the default model and before recently used models.\n',
        );
        return 0;
      }
      if (!arg) {
        if (json) {
          emitJson(fail('INVALID_ARGUMENT', 'models favourite requires a model id', 'usage: dirgha models favourite <modelId>'));
          return 1;
        }
        stdout.write('usage: dirgha models favourite <modelId> [--json]\n');
        return 1;
      }
      const favourites = await toggleFavouriteModel(arg);
      const starred = favourites.includes(arg);
      if (json) {
        emitJson(ok({ model: arg, favourite: starred, favourites }));
      } else {
        stdout.write(`${starred ? '★ ' : '  '}${arg} ${starred ? 'added to' : 'removed from'} favourites\n`);
      }
      return 0;
    }
    if (op === 'default') {
      if (isHelp(arg)) {
        stdout.write(
          'usage: dirgha models default [modelId] [--json]\n' +
            '  With no id, prints the resolved default model, its provider and key status.\n' +
            '  With an id, persists it to ~/.dirgha/config.json.\n' +
            '  With --json, prints one { ok, data | error } envelope on stdout.\n',
        );
        return 0;
      }
      return runDefault(arg, ctx.cwd, json);
    }
    if (op === 'info') {
      if (isHelp(arg)) {
        stdout.write(`${usage()}\n`);
        return 0;
      }
      if (!arg) {
        if (json) {
          emitJson(fail('INVALID_ARGUMENT', 'models info requires a model id', 'usage: dirgha models info <modelId>'));
          return 1;
        }
        stderr.write(`${usage()}\n`);
        return 1;
      }
      return runInfo(arg, json);
    }
    if (op === 'refresh') return runRefresh(json);
    if (op === 'catalogue') return runCatalogueRefresh(json);
    if (op === 'cache')   return runCacheShow(json);
    // Single bare model id? treat it as a shorthand for `info <id>`.
    if (!arg) {
      const resolved = resolveModelSelection(op, buildModelCatalogue());
      if (resolved.kind === 'exact' || resolved.kind === 'unique') return runInfo(resolved.id, json);
      if (resolved.kind === 'ambiguous') {
        const message = formatAmbiguousModelError(op, resolved.candidates, resolved.total);
        if (json) {
          emitJson(fail('INVALID_ARGUMENT', message, 'pass a longer model id'));
          return 1;
        }
        stderr.write(`${message}\n`);
        return 1;
      }
    }
    stderr.write(`unknown subcommand "${op}"\n${usage()}\n`);
    return 1;
  },
};
// Type assertion to silence ModelsCache import (kept for external consumers).
void ({} as ModelsCache);
