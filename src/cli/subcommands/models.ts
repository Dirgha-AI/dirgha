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
import { findProviderById, listProviders } from '../../auth/providers.js';
import { routeModel } from '../../providers/dispatch.js';
import { style, defaultTheme } from '../../tui/theme.js';
import { fail, isJsonFlag, emitJson, ok } from '../json.js';
import { authenticatedProviderEnvs } from '../provider-defaults.js';
import type { Subcommand } from './index.js';

// Providers that need no API key (local runtimes and the hosted account).
const NO_KEY_PROVIDERS = new Set(['ollama', 'llamacpp', 'cluster', 'machine1', 'dirgha']);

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
  if (present) return `configured (${present})`;
  return `set ${envVars[0]} to enable`;
}

function priceText(value: number): string {
  return value === 0 ? 'free' : `$${value.toFixed(2)}/M`;
}

function runList(json: boolean): number {
  if (json) {
    emitJson(ok(PRICES));
    return 0;
  }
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

async function runDefault(id: string | undefined, cwd: string): Promise<number> {
  if (!id) {
    const cfg = await readConfig();
    const { loadConfig } = await import('../config.js');
    const loaded = await loadConfig(cwd);
    const current = loaded.model;
    let provider = 'unknown';
    try { provider = routeModel(current); } catch { /* unknown bare id */ }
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
    stdout.write(`${current} (provider ${provider} — ${keyStatus})\n`);
    if (typeof cfg.model === 'string' && cfg.model.length > 0) {
      stdout.write(`  source: ${configPath()}\n`);
    } else if (process.env.DIRGHA_MODEL) {
      stdout.write(`  source: DIRGHA_MODEL\n`);
    } else {
      const stored = authenticatedProviderEnvs();
      stdout.write(`  source: built-in default${stored.length > 0 ? ` resolved from stored ${stored.join(', ')}` : ' (no provider key stored)'}\n`);
    }
    return 0;
  }
  const match = PRICES.find(p => p.model === id);
  if (!match) {
    stderr.write(`${id} is not in the catalogue. Models with no route will still work if the provider accepts it.\n`);
  } else if (match.retired) {
    stderr.write(`warning: ${id} is no longer offered by ${match.provider}; pick a live model (for example nvidia/nemotron-3.5-lightning:free).\n`);
  }
  const cfg = await readConfig();
  cfg.model = id;
  await writeConfig(cfg);
  stdout.write(`${style(defaultTheme.success, '✓')} default model set to ${id}${match ? ` (${match.provider})` : ''}\n`);
  return 0;
}

function runInfo(id: string, json: boolean): number {
  const all = PRICES.filter(p => p.model === id);
  if (all.length === 0) {
    if (json) {
      emitJson(fail('NOT_FOUND', `model "${id}" is not in the catalogue`, 'run "dirgha models list" to see the catalogue'));
      return 1;
    }
    stderr.write(`model "${id}" is not in the catalogue\n`);
    return 1;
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
    '  dirgha models list',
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
  async run(argv, ctx): Promise<number> {
    const json = isJsonFlag(argv);
    const args = argv.filter(a => a !== '--json');
    const [op, arg] = args;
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
      return runList(json);
    }
    if (op === 'default') {
      if (isHelp(arg)) {
        stdout.write(
          'usage: dirgha models default [modelId]\n' +
            '  With no id, prints the resolved default model, its provider and key status.\n' +
            '  With an id, persists it to ~/.dirgha/config.json.\n',
        );
        return 0;
      }
      return runDefault(arg, ctx.cwd);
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
    if (op === 'cache')   return runCacheShow(json);
    // Single bare model id? treat it as a shorthand for `info <id>`.
    if (!arg && PRICES.some(p => p.model === op)) return runInfo(op, json);
    stderr.write(`unknown subcommand "${op}"\n${usage()}\n`);
    return 1;
  },
};
// Type assertion to silence ModelsCache import (kept for external consumers).
void ({} as ModelsCache);
