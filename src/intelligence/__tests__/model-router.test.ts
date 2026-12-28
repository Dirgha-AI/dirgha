// Licensed under the Apache License, Version 2.0.

/**
 * Offline tests for the deterministic model router (`src/intelligence/model-router.ts`).
 *
 * Most cases run over a small synthetic candidate list so the scoring and
 * filtering are pinned exactly; the catalogue cases assert the invariants
 * that must hold for whatever the catalogues contain today.
 */

import { describe, expect, it } from 'vitest';
import type { ModelDescriptor } from '../../providers/catalogue.js';
import {
  PROVIDER_CATALOGUES,
  PROVIDER_ENV,
  isProviderConfigured,
  type ProviderCatalogue,
} from '../../providers/catalogues.js';
import {
  LONG_CONTEXT_TOKENS,
  MAX_ROUTE_LIMIT,
  ROUTE_BUDGETS,
  ROUTE_NEEDS,
  ROUTE_TASKS,
  catalogueCandidates,
  renderRouteDecision,
  routeModel,
  taskRequirements,
  type RouteCandidate,
} from '../model-router.js';
import { PRICES, type PricePoint } from '../prices.js';

function descriptor(overrides: Partial<ModelDescriptor> & { id: string }): ModelDescriptor {
  return {
    label: overrides.id,
    family: 'test',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    tools: true,
    vision: false,
    thinkingMode: 'none',
    thinkingParam: null,
    inputPerM: 1,
    outputPerM: 2,
    tags: [],
    ...overrides,
  };
}

function candidate(overrides: Partial<RouteCandidate> & { model: string }): RouteCandidate {
  return {
    provider: 'p1',
    contextWindow: 128_000,
    tools: true,
    vision: false,
    thinking: false,
    inputPerM: 1,
    outputPerM: 2,
    priceKnown: true,
    configured: true,
    tags: [],
    ...overrides,
  };
}

const CANDIDATES: RouteCandidate[] = [
  candidate({
    model: 'cheap-tools',
    provider: 'p1',
    inputPerM: 0.15,
    outputPerM: 0.6,
    tags: ['fast'],
  }),
  candidate({
    model: 'mid-thinking',
    provider: 'p2',
    contextWindow: 200_000,
    vision: true,
    thinking: true,
    inputPerM: 3,
    outputPerM: 15,
    tags: ['flagship'],
  }),
  candidate({
    model: 'big-thinking',
    provider: 'p3',
    contextWindow: 1_000_000,
    vision: true,
    thinking: true,
    inputPerM: 15,
    outputPerM: 75,
    configured: false,
    tags: ['flagship'],
  }),
  candidate({
    model: 'chat-only',
    provider: 'p1',
    contextWindow: 32_000,
    tools: false,
    inputPerM: 0,
    outputPerM: 0,
    tags: ['fast'],
  }),
  candidate({
    model: 'vision-only',
    provider: 'p2',
    tools: false,
    vision: true,
    inputPerM: 1,
    outputPerM: 2,
  }),
];

describe('taskRequirements', () => {
  it('maps each task to its hard requirements and merges explicit needs', () => {
    expect(taskRequirements('code')).toEqual(['tools']);
    expect(taskRequirements('review')).toEqual(['tools']);
    expect(taskRequirements('plan')).toEqual(['tools']);
    expect(taskRequirements('tools')).toEqual(['tools']);
    expect(taskRequirements('vision')).toEqual(['vision']);
    expect(taskRequirements('long-context')).toEqual(['long-context']);
    expect(taskRequirements('chat')).toEqual([]);
    expect(taskRequirements('chat', ['vision', 'tools'])).toEqual(['tools', 'vision']);
  });
});

describe('routeModel', () => {
  it('rejects models missing a hard requirement and explains why', () => {
    const decision = routeModel({ task: 'code' }, CANDIDATES);
    const rejected = new Map(decision.rejected.map((entry) => [entry.model, entry.reason]));
    expect(rejected.get('chat-only')).toBe('missing tools');
    expect(rejected.get('vision-only')).toBe('missing tools');
    expect(decision.chosen?.tools).toBe(true);
    expect(decision.ranked.every((entry) => entry.tools)).toBe(true);
  });

  it('picks the cheap model on the cheap budget and the strong model on the best budget', () => {
    const cheap = routeModel({ task: 'code', budget: 'cheap' }, CANDIDATES);
    expect(cheap.chosen?.model).toBe('cheap-tools');
    const best = routeModel({ task: 'code', budget: 'best' }, CANDIDATES);
    expect(best.chosen?.model).toBe('mid-thinking');
    const balanced = routeModel({ task: 'code', budget: 'balanced' }, CANDIDATES);
    expect(balanced.chosen?.model).toBe('mid-thinking');
    expect(balanced.budget).toBe('balanced');
  });

  it('filters unconfigured providers with configuredOnly', () => {
    const decision = routeModel({ task: 'code', budget: 'best', configuredOnly: true }, CANDIDATES);
    expect(decision.ranked.some((entry) => entry.model === 'big-thinking')).toBe(false);
    const rejected = new Map(decision.rejected.map((entry) => [entry.model, entry.reason]));
    expect(rejected.get('big-thinking')).toBe('provider p3 is not configured');
  });

  it('enforces price caps and the provider filter', () => {
    const capped = routeModel({ task: 'code', maxInputPrice: 1 }, CANDIDATES);
    expect(capped.chosen?.model).toBe('cheap-tools');
    const rejected = new Map(capped.rejected.map((entry) => [entry.model, entry.reason]));
    expect(rejected.get('mid-thinking')).toBe('input price $3.00 > max $1.00');
    expect(rejected.get('big-thinking')).toBe('input price $15.00 > max $1.00');

    const outputCapped = routeModel({ task: 'code', maxOutputPrice: 1 }, CANDIDATES);
    expect(outputCapped.chosen?.model).toBe('cheap-tools');

    const provider = routeModel({ task: 'code', provider: 'p2' }, CANDIDATES);
    expect(provider.chosen?.model).toBe('mid-thinking');
    expect(provider.ranked.every((entry) => entry.provider === 'p2')).toBe(true);
  });

  it('applies explicit needs and the long-context threshold', () => {
    const vision = routeModel({ task: 'chat', needs: ['vision'] }, CANDIDATES);
    expect(vision.chosen?.model).toBe('mid-thinking');
    expect(vision.ranked.every((entry) => entry.vision)).toBe(true);

    const longContext = routeModel({ task: 'long-context' }, CANDIDATES);
    expect(longContext.chosen?.model).toBe('mid-thinking');
    const rejected = new Map(longContext.rejected.map((entry) => [entry.model, entry.reason]));
    expect(rejected.get('cheap-tools')).toBe(`context 128000 < ${LONG_CONTEXT_TOKENS}`);
    expect(rejected.get('chat-only')).toBe(`context 32000 < ${LONG_CONTEXT_TOKENS}`);
  });

  it('treats an unknown price as neutral, not free, and rejects it under a price cap', () => {
    const unpriced = candidate({
      model: 'unpriced',
      provider: 'p9',
      inputPerM: 0,
      outputPerM: 0,
      priceKnown: false,
    });
    const decision = routeModel({ task: 'chat', budget: 'cheap' }, [unpriced]);
    expect(decision.chosen?.model).toBe('unpriced');
    expect(decision.chosen?.breakdown.cost).toBe(0.5);
    expect(decision.chosen?.reasons).toContain('price unknown');
    expect(decision.chosen?.reasons).not.toContain('free');
    expect(renderRouteDecision(decision)).toContain('price unknown');

    const capped = routeModel({ task: 'chat', maxInputPrice: 10 }, [unpriced]);
    expect(capped.chosen).toBeNull();
    expect(capped.rejected[0].reason).toBe('price unknown');
  });

  it('is deterministic and breaks ties on price then model id', () => {
    const first = routeModel({ task: 'code', budget: 'balanced' }, CANDIDATES);
    const second = routeModel({ task: 'code', budget: 'balanced' }, CANDIDATES);
    expect(second).toEqual(first);

    const tied: RouteCandidate[] = [
      candidate({ model: 'b-model', inputPerM: 1, outputPerM: 2 }),
      candidate({ model: 'a-model', inputPerM: 1, outputPerM: 2 }),
      candidate({ model: 'pricier', inputPerM: 2, outputPerM: 4 }),
    ];
    const decision = routeModel({ task: 'code' }, tied);
    expect(decision.ranked.map((entry) => entry.model)).toEqual(['a-model', 'b-model', 'pricier']);
  });

  it('honors the limit and reports no candidate when nothing matches', () => {
    const limited = routeModel({ task: 'code', limit: 1 }, CANDIDATES);
    expect(limited.ranked).toHaveLength(1);
    expect(limited.chosen?.model).toBe(limited.ranked[0].model);

    const none = routeModel({ task: 'code', provider: 'nope' }, CANDIDATES);
    expect(none.chosen).toBeNull();
    expect(none.ranked).toEqual([]);
    expect(none.reason).toBe('no candidate meets the requirements');
    expect(none.rejected).toHaveLength(CANDIDATES.length);
  });

  it('scores capability, context and cost with the budget weights', () => {
    const decision = routeModel({ task: 'code', budget: 'best' }, CANDIDATES);
    const chosen = decision.chosen;
    expect(chosen?.model).toBe('mid-thinking');
    expect(chosen?.breakdown).toEqual({ capability: 0.95, context: 1, cost: 0.0526 });
    expect(chosen?.score).toBe(0.8753);
    expect(chosen?.reasons).toContain('thinking model');
    expect(chosen?.reasons).toContain('flagship');
    expect(chosen?.reasons).toContain('provider configured');
  });
});

describe('catalogueCandidates', () => {
  it('lists non-deprecated catalogue models with prices and configuration state', () => {
    const candidates = catalogueCandidates({});
    expect(candidates.length).toBeGreaterThan(10);
    for (const entry of candidates) {
      expect(entry.model.length).toBeGreaterThan(0);
      expect(entry.provider.length).toBeGreaterThan(0);
      expect(entry.inputPerM).toBeGreaterThanOrEqual(0);
      expect(entry.outputPerM).toBeGreaterThanOrEqual(0);
      expect(typeof entry.priceKnown).toBe('boolean');
    }
    expect(candidates.some((entry) => entry.priceKnown)).toBe(true);
    const anthropic = candidates.find((entry) => entry.provider === 'anthropic');
    expect(anthropic).toBeDefined();
    expect(anthropic?.configured).toBe(false);
    const withKey = catalogueCandidates({ ANTHROPIC_API_KEY: 'test-key' });
    expect(withKey.find((entry) => entry.provider === 'anthropic')?.configured).toBe(true);
  });

  it('routes over the real catalogue deterministically', () => {
    const env = { ANTHROPIC_API_KEY: 'test-key' };
    const candidates = catalogueCandidates(env);
    const request = { task: 'code' as const, budget: 'balanced' as const, configuredOnly: true };
    const first = routeModel(request, candidates);
    const second = routeModel(request, candidates);
    expect(second).toEqual(first);
    expect(first.chosen).not.toBeNull();
    expect(first.chosen?.tools).toBe(true);
    expect(first.chosen?.configured).toBe(true);
    expect(first.chosen?.provider).toBe('anthropic');
    expect(first.ranked.length).toBeLessThanOrEqual(5);
  });

  it('exposes the supported tasks, budgets and needs', () => {
    expect(ROUTE_TASKS).toContain('code');
    expect(ROUTE_BUDGETS).toEqual(['cheap', 'balanced', 'best']);
    expect(ROUTE_NEEDS).toEqual(['tools', 'vision', 'thinking', 'long-context']);
    expect(MAX_ROUTE_LIMIT).toBe(50);
  });

  it('excludes deprecated catalogue ids even when the price table still has a row', () => {
    const catalogues: ProviderCatalogue[] = [
      {
        provider: 'p1',
        models: [
          descriptor({ id: 'old-model', deprecated: true }),
          descriptor({ id: 'new-model' }),
        ],
      },
    ];
    const prices: PricePoint[] = [
      { provider: 'p1', model: 'old-model', inputPerM: 1, outputPerM: 2 },
      { provider: 'p1', model: 'new-model', inputPerM: 1, outputPerM: 2 },
    ];
    const candidates = catalogueCandidates({}, catalogues, prices);
    expect(candidates.map((entry) => entry.model)).toEqual(['new-model']);
  });

  it('treats an estimated 0/0 price as unknown, not free', () => {
    const catalogues: ProviderCatalogue[] = [
      {
        provider: 'p1',
        models: [
          {
            ...descriptor({ id: 'cat-estimated' }),
            inputPerM: undefined,
            outputPerM: undefined,
          } as unknown as ModelDescriptor,
        ],
      },
    ];
    const prices: PricePoint[] = [
      { provider: 'p1', model: 'cat-estimated', inputPerM: 0, outputPerM: 0, estimated: true },
      { provider: 'p1', model: 'est-model', inputPerM: 0, outputPerM: 0, estimated: true },
      { provider: 'p1', model: 'free-model', inputPerM: 0, outputPerM: 0 },
    ];
    const candidates = catalogueCandidates({}, catalogues, prices);
    const byModel = new Map(candidates.map((entry) => [entry.model, entry]));
    expect(byModel.get('cat-estimated')?.priceKnown).toBe(false);
    expect(byModel.get('est-model')?.priceKnown).toBe(false);
    expect(byModel.get('free-model')?.priceKnown).toBe(true);

    const decision = routeModel({ task: 'chat', budget: 'cheap' }, candidates);
    expect(decision.chosen?.model).toBe('free-model');
    const estimated = decision.ranked.find((entry) => entry.model === 'est-model');
    expect(estimated?.reasons).toContain('price unknown');
    expect(estimated?.reasons).not.toContain('free');
    expect(estimated?.breakdown.cost).toBe(0.5);

    const capped = routeModel({ task: 'chat', maxInputPrice: 0 }, candidates);
    expect(capped.ranked.some((entry) => entry.model === 'est-model')).toBe(false);
    expect(capped.rejected.find((entry) => entry.model === 'est-model')?.reason).toBe('price unknown');
  });

  it('gives price-table-only rows honest capabilities and context', () => {
    const prices: PricePoint[] = [
      { provider: 'p1', model: 'plain-model', inputPerM: 1, outputPerM: 2 },
      { provider: 'p1', model: 'no-tools', inputPerM: 1, outputPerM: 2, supportsTools: false },
      { provider: 'p1', model: 'sees', inputPerM: 1, outputPerM: 2, supportsVision: true },
      { provider: 'p1', model: 'claude-haiku-4-5', inputPerM: 1, outputPerM: 5 },
      { provider: 'p1', model: 'unknown-model-xyz', inputPerM: 1, outputPerM: 2 },
    ];
    const candidates = catalogueCandidates({}, [], prices);
    const byModel = new Map(candidates.map((entry) => [entry.model, entry]));
    expect(byModel.get('plain-model')?.tools).toBe(true);
    expect(byModel.get('plain-model')?.vision).toBe(false);
    expect(byModel.get('no-tools')?.tools).toBe(false);
    expect(byModel.get('sees')?.vision).toBe(true);
    expect(byModel.get('claude-haiku-4-5')?.contextWindow).toBe(200_000);
    expect(byModel.get('unknown-model-xyz')?.contextWindow).toBe(64_000);
  });

  it('keeps price-table-only vision models visible to vision routing', () => {
    const candidates = catalogueCandidates({});
    const vl = candidates.find((entry) => entry.model === 'qwen/qwen3-vl-235b-a22b-instruct');
    expect(vl?.vision).toBe(true);
    const haiku = candidates.find((entry) => entry.model === 'claude-haiku-4-5');
    expect(haiku?.tools).toBe(true);
  });

  it('maps every catalogue and price-table provider to an environment variable', () => {
    for (const catalogue of PROVIDER_CATALOGUES) {
      expect(Object.prototype.hasOwnProperty.call(PROVIDER_ENV, catalogue.provider)).toBe(true);
    }
    for (const entry of PRICES) {
      expect(Object.prototype.hasOwnProperty.call(PROVIDER_ENV, entry.provider)).toBe(true);
    }
  });

  it('treats unknown providers as unconfigured and accepts the zai fallback key', () => {
    expect(isProviderConfigured('not-a-provider', {})).toBe(false);
    expect(isProviderConfigured('not-a-provider', { NOT_A_PROVIDER_API_KEY: 'x' })).toBe(false);
    expect(isProviderConfigured('ollama', {})).toBe(true);
    expect(isProviderConfigured('zai', {})).toBe(false);
    expect(isProviderConfigured('zai', { ZAI_API_KEY: 'k' })).toBe(true);
    expect(isProviderConfigured('zai', { GLM_API_KEY: 'k' })).toBe(true);
    expect(isProviderConfigured('zai', { GLM_API_KEY: '   ' })).toBe(false);
  });
});

describe('renderRouteDecision', () => {
  it('renders the chosen model, its breakdown, the ranking and the rejections', () => {
    const decision = routeModel({ task: 'code', budget: 'cheap' }, CANDIDATES);
    const text = renderRouteDecision(decision);
    expect(text).toContain('route: task=code budget=cheap');
    expect(text).toContain('needs: tools');
    expect(text).toContain('chosen: cheap-tools (p1)');
    expect(text).toContain('breakdown: capability 0.80  context 0.64  cost 0.57');
    expect(text).toContain('ranked:');
    expect(text).toContain('rejected: 2 model(s)');
    expect(text).toContain('- chat-only (p1): missing tools');
  });

  it('renders a no-candidate decision', () => {
    const text = renderRouteDecision(routeModel({ task: 'code', provider: 'nope' }, CANDIDATES));
    expect(text).toContain('chosen: none — no candidate meets the requirements');
  });
});
