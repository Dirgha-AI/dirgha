/**
 * `dirgha models` subcommand. Enumerates the model catalogue grouped
 * by provider, marking which providers are currently configured
 * (either via env var or a stored auth token).
 */

import { PRICES } from "../intelligence/prices.js";
import { style, defaultTheme } from "../tui/theme.js";

interface ModelRow {
  provider: string;
  model: string;
  inputUsd: string;
  outputUsd: string;
  configured: boolean;
}

const ENV_FOR_PROVIDER: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  gemini: "GEMINI_API_KEY",
  nvidia: "NVIDIA_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  ollama: "",
  vllm: "",
};

export type ProviderConfigState = "configured" | "unconfigured" | "unknown";

/**
 * Configuration state for a provider in this catalogue.
 *
 * - Mapped provider with an env var: `configured` only when that env var
 *   is present, otherwise `unconfigured`.
 * - Mapped provider with an explicitly empty env var (`ollama`): no key is
 *   required, so `configured`.
 * - Provider absent from the map: `unknown` — never `configured`. The old
 *   predicate (`!env || Boolean(...)`) collapsed "unmapped" into the
 *   empty-env case and marked nine unconfigured providers as configured.
 */
export function providerConfigState(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): ProviderConfigState {
  if (!Object.prototype.hasOwnProperty.call(ENV_FOR_PROVIDER, provider)) {
    return "unknown";
  }
  const envVar = ENV_FOR_PROVIDER[provider];
  if (!envVar) return "configured";
  return env[envVar]?.length ? "configured" : "unconfigured";
}

export function isConfigured(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return providerConfigState(provider, env) === "configured";
}

export function runModels(): number {
  const rows: ModelRow[] = PRICES.map((p) => ({
    provider: p.provider,
    model: p.model,
    inputUsd: p.inputPerM === 0 ? "free" : `$${p.inputPerM.toFixed(2)}/M`,
    outputUsd: p.outputPerM === 0 ? "free" : `$${p.outputPerM.toFixed(2)}/M`,
    configured: isConfigured(p.provider),
  }));

  const byProvider = new Map<string, ModelRow[]>();
  for (const row of rows) {
    const list = byProvider.get(row.provider) ?? [];
    list.push(row);
    byProvider.set(row.provider, list);
  }

  process.stdout.write(style(defaultTheme.accent, "\nModel catalogue\n"));
  for (const [provider, list] of byProvider) {
    const env = ENV_FOR_PROVIDER[provider] ?? "";
    const state = providerConfigState(provider);
    const marker =
      state === "configured"
        ? style(defaultTheme.success, "configured")
        : state === "unknown"
          ? style(defaultTheme.muted, "unknown")
          : style(
              defaultTheme.muted,
              `unconfigured (set ${env} to enable)`,
            );
    process.stdout.write(
      `\n${style(defaultTheme.userPrompt, provider)}  (${marker})\n`,
    );
    for (const row of list) {
      process.stdout.write(
        `  ${row.model.padEnd(44)}  in ${row.inputUsd.padEnd(12)} out ${row.outputUsd}\n`,
      );
    }
  }
  process.stdout.write(
    "\nUse `-m <model>` on the command line or `/model <id>` inside the REPL.\n",
  );
  return 0;
}
