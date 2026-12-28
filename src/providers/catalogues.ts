/**
 * Aggregate of the per-provider model catalogues and the environment variable
 * that configures each provider.
 *
 * One list for every consumer that needs to see all providers at once (the
 * `/models` picker and the model router), so adding a provider catalogue is a
 * one-line change here.
 */

import type { ModelDescriptor } from './catalogue.js';
import { ANTHROPIC_CATALOGUE } from './anthropic-catalogue.js';
import { CEREBRAS_CATALOGUE } from './cerebras-catalogue.js';
import { COHERE_CATALOGUE } from './cohere-catalogue.js';
import { DEEPSEEK_CATALOGUE } from './deepseek-catalogue.js';
import { GEMINI_CATALOGUE } from './gemini-catalogue.js';
import { GROQ_CATALOGUE } from './groq-catalogue.js';
import { MISTRAL_CATALOGUE } from './mistral-catalogue.js';
import { NIM_CATALOGUE } from './nim-catalogue.js';
import { OPENAI_CATALOGUE } from './openai-catalogue.js';
import { PERPLEXITY_CATALOGUE } from './perplexity-catalogue.js';
import { TOGETHER_CATALOGUE } from './together-catalogue.js';
import { XAI_CATALOGUE } from './xai-catalogue.js';

export interface ProviderCatalogue {
  provider: string;
  models: ModelDescriptor[];
}

export const PROVIDER_CATALOGUES: ProviderCatalogue[] = [
  { provider: 'anthropic', models: ANTHROPIC_CATALOGUE },
  { provider: 'openai', models: OPENAI_CATALOGUE },
  { provider: 'gemini', models: GEMINI_CATALOGUE },
  { provider: 'nvidia', models: NIM_CATALOGUE as unknown as ModelDescriptor[] },
  { provider: 'deepseek', models: DEEPSEEK_CATALOGUE },
  { provider: 'xai', models: XAI_CATALOGUE },
  { provider: 'groq', models: GROQ_CATALOGUE },
  { provider: 'mistral', models: MISTRAL_CATALOGUE },
  { provider: 'cohere', models: COHERE_CATALOGUE },
  { provider: 'cerebras', models: CEREBRAS_CATALOGUE },
  { provider: 'together', models: TOGETHER_CATALOGUE },
  { provider: 'perplexity', models: PERPLEXITY_CATALOGUE },
];

/** Environment variable that configures each provider; empty means no key needed. */
export const PROVIDER_ENV: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  cohere: 'COHERE_API_KEY',
  cerebras: 'CEREBRAS_API_KEY',
  together: 'TOGETHER_API_KEY',
  perplexity: 'PERPLEXITY_API_KEY',
  xai: 'XAI_API_KEY',
  groq: 'GROQ_API_KEY',
  zai: 'ZAI_API_KEY',
  ollama: '',
  llamacpp: '',
};

/** Additional environment variables accepted for a provider when the primary one is unset. */
export const PROVIDER_ENV_FALLBACKS: Record<string, string[]> = {
  zai: ['GLM_API_KEY'],
};

/**
 * True when the provider needs no key or one of its key environment variables
 * is set and non-empty. A provider missing from PROVIDER_ENV is not configured:
 * an unknown id must never read as keyless.
 */
export function isProviderConfigured(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_ENV, provider)) return false;
  const name = PROVIDER_ENV[provider] ?? '';
  if (!name) return true;
  const names = [name, ...(PROVIDER_ENV_FALLBACKS[provider] ?? [])];
  return names.some((key) => Boolean(env[key]?.trim().length));
}
