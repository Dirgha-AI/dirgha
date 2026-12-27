/**
 * `dirgha models <list|default|info>` — richer model management.
 *
 *   list                      Table of every model in the catalogue.
 *   default [modelId]         Print the current default, or persist
 *                             `modelId` into ~/.dirgha/config.json.
 *   info <modelId>            Pricing + provider + rough context
 *                             window for a single model.
 *
 * Complements the simpler `dirgha models` already implemented in
 * `models-cmd.ts`; this subcommand supersedes it via the dispatcher.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stdout, stderr } from 'node:process';
import { PRICES, contextWindowFor } from '../../intelligence/prices.js';
import { refreshAllModels, readCache, writeCache, isCacheFresh, type ModelsCache } from '../../intelligence/models-refresh.js';
import { listProviders } from '../../auth/providers.js';
import { style, defaultTheme } from '../../tui/theme.js';
import { fail, isJsonFlag, emitJson, ok } from '../json.js';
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

const PROVIDER_ENV: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  ollama: '',
};

function configPath(): string {
  return join(homedir(), '.dirgha', 'config.json');
}

async function readConfig(): Promise<Record<string, unknown>> {
  const text = await readFile(configPath(), 'utf8').catch(() => '');
  if (!text) return {};
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
}

async function writeConfig(cfg: Record<string, unknown>): Promise<void> {
  await mkdir(join(homedir(), '.dirgha'), { recursive: true });
  await writeFile(configPath(), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
}

function configured(provider: string): boolean {
  const env = PROVIDER_ENV[provider];
  if (!env) return true;
  const raw = process.env[env];
  return Boolean(raw && raw.length > 0);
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
    const env = PROVIDER_ENV[provider] ?? '';
    const marker = configured(provider)
      ? style(defaultTheme.success, 'configured')
      : style(defaultTheme.muted, env ? `set ${env} to enable` : 'no key required');
    stdout.write(`\n${style(defaultTheme.userPrompt, provider)}  (${marker})\n`);
    for (const row of rows) {
      stdout.write(`  ${row.model.padEnd(44)}  in ${priceText(row.inputPerM).padEnd(10)} out ${priceText(row.outputPerM)}\n`);
    }
  }
  stdout.write(`\nUse \`dirgha models default <id>\` to persist a new default.\n`);
  return 0;
}

async function runDefault(id: string | undefined): Promise<number> {
  if (!id) {
    const cfg = await readConfig();
    const current = typeof cfg.model === 'string' ? cfg.model : process.env.DIRGHA_MODEL ?? '(using DEFAULT_CONFIG)';
    stdout.write(`${current}\n`);
    return 0;
  }
  const resolved = resolveModelSelection(id, buildModelCatalogue());
  if (resolved.kind === 'ambiguous') {
    stderr.write(`${formatAmbiguousModelError(id, resolved.candidates, resolved.total)}\n`);
    return 2;
  }
  const target = resolved.kind === 'exact' || resolved.kind === 'unique' ? resolved.id : id;
  const match = PRICES.find(p => p.model === target);
  if (!match) {
    stderr.write(`${target} is not in the catalogue. Models with no route will still work if the provider accepts it.\n`);
  }
  const cfg = await readConfig();
  cfg.model = target;
  await writeConfig(cfg);
  await recordRecentModel(target);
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
        configured: configured(entry.provider),
      }]));
      return 0;
    }
    stdout.write(`\n${style(defaultTheme.accent, entry.id)}\n`);
    stdout.write(`  provider       ${entry.provider}\n`);
    if (entry.label) stdout.write(`  label          ${entry.label}\n`);
    stdout.write(`  context        ${(entry.contextWindow ?? contextWindowFor(entry.id)).toLocaleString()} tokens\n`);
    stdout.write(`  input / M      ${priceText(entry.inputPerM)}\n`);
    stdout.write(`  output / M     ${priceText(entry.outputPerM)}\n`);
    const env = PROVIDER_ENV[entry.provider] ?? '';
    const marker = configured(entry.provider) ? 'configured' : env ? `set ${env} to enable` : 'no key required';
    stdout.write(`  configured?    ${marker}\n\n`);
    return 0;
  }
  if (json) {
    emitJson(ok(all.map(row => ({
      ...row,
      contextWindow: contextWindowFor(row.model),
      configured: configured(row.provider),
    }))));
    return 0;
  }
  for (const row of all) {
    stdout.write(`\n${style(defaultTheme.accent, row.model)}\n`);
    stdout.write(`  provider       ${row.provider}\n`);
    if (row.family) stdout.write(`  family         ${row.family}\n`);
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
    const env = PROVIDER_ENV[row.provider] ?? '';
    const marker = configured(row.provider) ? 'configured' : env ? `set ${env} to enable` : 'no key required';
    stdout.write(`  configured?    ${marker}\n`);
  }
  stdout.write('\n');
  return 0;
}

function usage(): string {
  return [
    'usage:',
    '  dirgha models list [query] [--no-pick]   (TTY: type-to-filter picker; Enter sets the default)',
    '  dirgha models default [modelId]',
    '  dirgha models info <modelId>',
  ].join('\n');
}

const CACHE_PATH = join(homedir(), '.dirgha', 'models-cache.json');
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function runRefresh(jsonOut: boolean): Promise<number> {
  const targets = listProviders().map(p => ({
    name: p.id,
    baseUrl: p.baseUrl ?? '',
    apiKey: process.env[p.envVars[0]],
  })).filter(t => t.baseUrl && t.apiKey);
  if (targets.length === 0) {
    stderr.write(style(defaultTheme.muted, '(no provider keys present in env / pool — set at least one with `dirgha login --provider=...`)\n'));
    return 1;
  }
  stdout.write(style(defaultTheme.muted, `fetching ${targets.length} provider${targets.length === 1 ? '' : 's'} in parallel…\n`));
  const cache = await refreshAllModels({ providers: targets });
  await mkdir(join(homedir(), '.dirgha'), { recursive: true });
  await writeCache(CACHE_PATH, cache);
  if (jsonOut) { stdout.write(`${JSON.stringify(cache)}\n`); return 0; }
  stdout.write(style(defaultTheme.accent, `\n${cache.totalModels} models across ${cache.providers.length} providers\n`));
  for (const p of cache.providers) {
    const tag = p.error ? style(defaultTheme.danger, `error: ${p.error}`) : style(defaultTheme.success, `${p.models.length} models`);
    stdout.write(`  ${p.name.padEnd(14)}  ${tag}\n`);
  }
  stdout.write(style(defaultTheme.muted, `\ncached at ${CACHE_PATH}\n`));
  return 0;
}

async function runCacheShow(jsonOut: boolean): Promise<number> {
  const cache = await readCache(CACHE_PATH);
  if (!cache) {
    stderr.write(style(defaultTheme.muted, '(no cache yet — run `dirgha models refresh`)\n'));
    return 1;
  }
  const fresh = isCacheFresh(cache, CACHE_TTL_MS);
  if (jsonOut) { stdout.write(`${JSON.stringify({ ...cache, fresh })}\n`); return 0; }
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
  async run(argv): Promise<number> {
    const json = isJsonFlag(argv);
    const noPick = argv.includes('--no-pick');
    const args = argv.filter(a => a !== '--json' && a !== '--no-pick');
    const [op, ...rest] = args;
    const arg = rest[0];
    if (op === '--help' || op === '-h' || op === 'help') {
      stdout.write(`${usage()}\n  dirgha models refresh\n  dirgha models cache\n`);
      return 0;
    }
    if (!op || op === 'list') {
      const interactive = !json && !noPick && Boolean(process.stdout.isTTY) && Boolean(process.stdin.isTTY);
      return runList(json, rest.join(' '), interactive);
    }
    if (op === 'default') return runDefault(arg);
    if (op === 'info') {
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
