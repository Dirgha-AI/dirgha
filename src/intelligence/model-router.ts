// Licensed under the Apache License, Version 2.0.

/**
 * Deterministic model router.
 *
 * Ranks the models in the provider catalogues for a task and a budget, and
 * explains the choice: hard requirements filter the list, every surviving
 * candidate gets a capability, context and cost score, and ties break on
 * price then model id so the same request always returns the same model.
 *
 * The router is pure: it reads the catalogues and the environment (for
 * `configuredOnly`) and never calls a provider or writes config.
 */

import type { ModelDescriptor } from '../providers/catalogue.js';
import {
  PROVIDER_CATALOGUES,
  isProviderConfigured,
  type ProviderCatalogue,
} from '../providers/catalogues.js';
import { PRICES, contextWindowFor, type PricePoint } from './prices.js';

export const ROUTE_TASKS = [
  'code',
  'review',
  'plan',
  'chat',
  'vision',
  'long-context',
  'tools',
] as const;
export type RouteTask = (typeof ROUTE_TASKS)[number];

export const ROUTE_BUDGETS = ['cheap', 'balanced', 'best'] as const;
export type RouteBudget = (typeof ROUTE_BUDGETS)[number];

export const ROUTE_NEEDS = ['tools', 'vision', 'thinking', 'long-context'] as const;
export type RouteNeed = (typeof ROUTE_NEEDS)[number];

/** Context window at or above which a model counts as long-context. */
export const LONG_CONTEXT_TOKENS = 200_000;

export interface RouteCandidate {
  model: string;
  provider: string;
  contextWindow: number;
  tools: boolean;
  vision: boolean;
  thinking: boolean;
  inputPerM: number;
  outputPerM: number;
  /** False when neither the catalogue entry nor the price table prices this model. */
  priceKnown: boolean;
  configured: boolean;
  tags: string[];
}

export interface RouteRequest {
  task: RouteTask;
  budget?: RouteBudget;
  needs?: RouteNeed[];
  maxInputPrice?: number;
  maxOutputPrice?: number;
  provider?: string;
  configuredOnly?: boolean;
  limit?: number;
}

export interface RouteScore {
  model: string;
  provider: string;
  score: number;
  breakdown: { capability: number; context: number; cost: number };
  inputPerM: number;
  outputPerM: number;
  priceKnown: boolean;
  contextWindow: number;
  tools: boolean;
  vision: boolean;
  thinking: boolean;
  configured: boolean;
  reasons: string[];
}

export interface RouteRejection {
  model: string;
  provider: string;
  reason: string;
}

export interface RouteDecision {
  task: RouteTask;
  budget: RouteBudget;
  needs: RouteNeed[];
  chosen: RouteScore | null;
  ranked: RouteScore[];
  rejected: RouteRejection[];
  reason: string;
}

const WEIGHTS: Record<RouteBudget, { capability: number; context: number; cost: number }> = {
  cheap: { capability: 0.35, context: 0.15, cost: 0.5 },
  balanced: { capability: 0.45, context: 0.25, cost: 0.3 },
  best: { capability: 0.6, context: 0.3, cost: 0.1 },
};

const DEFAULT_LIMIT = 5;
/** Largest number of ranked candidates a decision may carry. */
export const MAX_ROUTE_LIMIT = 50;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function priceFor(
  prices: readonly PricePoint[],
  provider: string,
  model: string,
): PricePoint | undefined {
  return prices.find((entry) => entry.provider === provider && entry.model === model);
}

/**
 * An estimated price of 0/0 is not a confirmed free price: the estimate has no
 * number behind it, so the model's price is unknown.
 */
function isUnpricedEstimate(entry: Pick<PricePoint, 'inputPerM' | 'outputPerM' | 'estimated'>): boolean {
  return entry.estimated === true && entry.inputPerM === 0 && entry.outputPerM === 0;
}

/**
 * Every non-deprecated model in the provider catalogues, with prices filled
 * from the catalogue entry or the price table. Price-table models that are
 * not in a catalogue are appended so the router sees them too.
 *
 * Deprecated catalogue ids are excluded from both sources. Price-table-only
 * rows take their context window from `contextWindowFor`, default to tool
 * support (the provider preset convention) unless `supportsTools` is false,
 * and claim vision only when `supportsVision` is true.
 */
export function catalogueCandidates(
  env: NodeJS.ProcessEnv = process.env,
  catalogues: readonly ProviderCatalogue[] = PROVIDER_CATALOGUES,
  prices: readonly PricePoint[] = PRICES,
): RouteCandidate[] {
  const byModel = new Map<string, RouteCandidate>();
  const deprecated = new Set<string>();
  for (const catalogue of catalogues) {
    for (const descriptor of catalogue.models) {
      if (descriptor.deprecated === true) deprecated.add(descriptor.id);
    }
  }
  for (const catalogue of catalogues) {
    for (const descriptor of catalogue.models) {
      if (descriptor.deprecated === true) continue;
      if (byModel.has(descriptor.id)) continue;
      const raw = descriptor as unknown as Pick<ModelDescriptor, 'inputPerM' | 'outputPerM'> & {
        inputPerM?: number;
        outputPerM?: number;
      };
      const price = priceFor(prices, catalogue.provider, descriptor.id);
      const hasCataloguePrice =
        typeof raw.inputPerM === 'number' && typeof raw.outputPerM === 'number';
      byModel.set(descriptor.id, {
        model: descriptor.id,
        provider: catalogue.provider,
        contextWindow: descriptor.contextWindow ?? price?.contextWindow ?? 0,
        tools: descriptor.tools === true,
        vision: descriptor.vision === true,
        thinking: descriptor.thinkingMode !== 'none',
        inputPerM: raw.inputPerM ?? price?.inputPerM ?? 0,
        outputPerM: raw.outputPerM ?? price?.outputPerM ?? 0,
        priceKnown: hasCataloguePrice || (price !== undefined && !isUnpricedEstimate(price)),
        configured: isProviderConfigured(catalogue.provider, env),
        tags: Array.isArray(descriptor.tags) ? [...descriptor.tags] : [],
      });
    }
  }
  for (const entry of prices) {
    if (deprecated.has(entry.model)) continue;
    if (byModel.has(entry.model)) continue;
    byModel.set(entry.model, {
      model: entry.model,
      provider: entry.provider,
      contextWindow: contextWindowFor(entry.model),
      tools: entry.supportsTools !== false,
      vision: entry.supportsVision === true,
      thinking: entry.supportsThinking === true,
      inputPerM: entry.inputPerM,
      outputPerM: entry.outputPerM,
      priceKnown: !isUnpricedEstimate(entry),
      configured: isProviderConfigured(entry.provider, env),
      tags: entry.family !== undefined ? [entry.family] : [],
    });
  }
  return [...byModel.values()];
}

/** Hard requirements implied by the task, plus any explicit `needs`. */
export function taskRequirements(task: RouteTask, needs: readonly RouteNeed[] = []): RouteNeed[] {
  const required = new Set<RouteNeed>(needs);
  if (task === 'code' || task === 'review' || task === 'plan' || task === 'tools') {
    required.add('tools');
  }
  if (task === 'vision') required.add('vision');
  if (task === 'long-context') required.add('long-context');
  return [...required].sort();
}

function meetsNeed(candidate: RouteCandidate, need: RouteNeed): boolean {
  switch (need) {
    case 'tools':
      return candidate.tools;
    case 'vision':
      return candidate.vision;
    case 'thinking':
      return candidate.thinking;
    case 'long-context':
      return candidate.contextWindow >= LONG_CONTEXT_TOKENS;
  }
}

function rejectionReason(
  candidate: RouteCandidate,
  required: readonly RouteNeed[],
  request: RouteRequest,
): string | undefined {
  if (request.provider !== undefined && candidate.provider !== request.provider) {
    return `provider ${candidate.provider} is not ${request.provider}`;
  }
  if (request.configuredOnly === true && !candidate.configured) {
    return `provider ${candidate.provider} is not configured`;
  }
  for (const need of required) {
    if (meetsNeed(candidate, need)) continue;
    if (need === 'long-context') {
      return `context ${candidate.contextWindow} < ${LONG_CONTEXT_TOKENS}`;
    }
    return `missing ${need}`;
  }
  if (request.maxInputPrice !== undefined) {
    if (!candidate.priceKnown) return 'price unknown';
    if (candidate.inputPerM > request.maxInputPrice) {
      return `input price $${candidate.inputPerM.toFixed(2)} > max $${request.maxInputPrice.toFixed(2)}`;
    }
  }
  if (request.maxOutputPrice !== undefined) {
    if (!candidate.priceKnown) return 'price unknown';
    if (candidate.outputPerM > request.maxOutputPrice) {
      return `output price $${candidate.outputPerM.toFixed(2)} > max $${request.maxOutputPrice.toFixed(2)}`;
    }
  }
  return undefined;
}

function scoreCandidate(
  candidate: RouteCandidate,
  task: RouteTask,
  budget: RouteBudget,
): RouteScore {
  const reasons: string[] = [];
  let capability = 0.8;
  if (task === 'code' || task === 'review' || task === 'plan') {
    if (candidate.thinking) {
      capability += 0.1;
      reasons.push('thinking model');
    }
    if (candidate.tags.includes('flagship')) {
      capability += 0.05;
      reasons.push('flagship');
    }
  }
  if (task === 'chat' && candidate.tags.includes('fast')) {
    capability += 0.1;
    reasons.push('fast');
  }
  capability = clamp01(capability);

  const context = clamp01(candidate.contextWindow / LONG_CONTEXT_TOKENS);
  const blended = candidate.inputPerM + candidate.outputPerM;
  // An unpriced model is not free: it scores neutral on cost and says so.
  const cost = candidate.priceKnown ? 1 / (1 + blended) : 0.5;
  const weights = WEIGHTS[budget];
  const score = round4(
    weights.capability * capability + weights.context * context + weights.cost * cost,
  );

  if (candidate.tools) reasons.push('tools');
  if (candidate.vision) reasons.push('vision');
  if (candidate.contextWindow >= LONG_CONTEXT_TOKENS) reasons.push('long-context');
  reasons.push(
    !candidate.priceKnown
      ? 'price unknown'
      : candidate.inputPerM === 0 && candidate.outputPerM === 0
        ? 'free'
        : `$${candidate.inputPerM.toFixed(2)}/$${candidate.outputPerM.toFixed(2)} per M`,
  );
  reasons.push(candidate.configured ? 'provider configured' : 'provider key not set');

  return {
    model: candidate.model,
    provider: candidate.provider,
    score,
    breakdown: { capability: round4(capability), context: round4(context), cost: round4(cost) },
    inputPerM: candidate.inputPerM,
    outputPerM: candidate.outputPerM,
    priceKnown: candidate.priceKnown,
    contextWindow: candidate.contextWindow,
    tools: candidate.tools,
    vision: candidate.vision,
    thinking: candidate.thinking,
    configured: candidate.configured,
    reasons,
  };
}

function compareScores(a: RouteScore, b: RouteScore): number {
  if (b.score !== a.score) return b.score - a.score;
  const priceA = a.priceKnown ? a.inputPerM + a.outputPerM : Number.POSITIVE_INFINITY;
  const priceB = b.priceKnown ? b.inputPerM + b.outputPerM : Number.POSITIVE_INFINITY;
  if (priceA !== priceB) return priceA - priceB;
  if (a.model < b.model) return -1;
  if (a.model > b.model) return 1;
  return 0;
}

export function routeModel(
  request: RouteRequest,
  candidates: readonly RouteCandidate[] = catalogueCandidates(),
): RouteDecision {
  const budget = request.budget ?? 'balanced';
  const required = taskRequirements(request.task, request.needs ?? []);
  const rejected: RouteRejection[] = [];
  const scored: RouteScore[] = [];

  for (const candidate of candidates) {
    const reason = rejectionReason(candidate, required, request);
    if (reason !== undefined) {
      rejected.push({ model: candidate.model, provider: candidate.provider, reason });
      continue;
    }
    scored.push(scoreCandidate(candidate, request.task, budget));
  }

  scored.sort(compareScores);
  const limit = Math.min(
    MAX_ROUTE_LIMIT,
    Math.max(1, request.limit !== undefined && Number.isInteger(request.limit) ? request.limit : DEFAULT_LIMIT),
  );
  const ranked = scored.slice(0, limit);
  const chosen = ranked[0] ?? null;
  const reason =
    chosen === null
      ? 'no candidate meets the requirements'
      : `highest score for task=${request.task} budget=${budget} (${chosen.score.toFixed(3)})`;

  return {
    task: request.task,
    budget,
    needs: required,
    chosen,
    ranked,
    rejected,
    reason,
  };
}

function priceLabel(entry: Pick<RouteScore, 'inputPerM' | 'outputPerM' | 'priceKnown'>): string {
  if (!entry.priceKnown) return 'price unknown';
  if (entry.inputPerM === 0 && entry.outputPerM === 0) return 'free';
  return `$${entry.inputPerM.toFixed(2)}/$${entry.outputPerM.toFixed(2)} per M`;
}

export function renderRouteDecision(decision: RouteDecision): string {
  const lines: string[] = [];
  lines.push(`route: task=${decision.task} budget=${decision.budget}`);
  if (decision.needs.length > 0) lines.push(`needs: ${decision.needs.join(', ')}`);
  if (decision.chosen === null) {
    lines.push(`chosen: none — ${decision.reason}`);
  } else {
    const c = decision.chosen;
    lines.push(
      `chosen: ${c.model} (${c.provider})  score ${c.score.toFixed(3)}  ${priceLabel(c)}  ctx ${c.contextWindow.toLocaleString('en-US')}  tools=${c.tools ? 'yes' : 'no'} vision=${c.vision ? 'yes' : 'no'} thinking=${c.thinking ? 'yes' : 'no'}  ${c.configured ? 'configured' : 'key not set'}`,
    );
    lines.push(
      `  breakdown: capability ${c.breakdown.capability.toFixed(2)}  context ${c.breakdown.context.toFixed(2)}  cost ${c.breakdown.cost.toFixed(2)}`,
    );
    lines.push(`  reasons: ${c.reasons.join('; ')}`);
  }
  if (decision.ranked.length > 0) {
    lines.push('ranked:');
    decision.ranked.forEach((entry, index) => {
      lines.push(
        `  ${index + 1}. ${entry.model} (${entry.provider})  score ${entry.score.toFixed(3)}  ${priceLabel(entry)}`,
      );
    });
  }
  if (decision.rejected.length > 0) {
    lines.push(`rejected: ${decision.rejected.length} model(s)`);
    for (const entry of decision.rejected.slice(0, 10)) {
      lines.push(`  - ${entry.model} (${entry.provider}): ${entry.reason}`);
    }
    if (decision.rejected.length > 10) {
      lines.push(`  ... and ${decision.rejected.length - 10} more`);
    }
  }
  return lines.join('\n');
}
