/**
 * /connect — quick provider connect/switch from inside a session.
 *
 * Usage:
 *   /connect                       List providers and current model
 *   /connect <provider>            Switch to a configured provider's default model
 *   /connect <provider> <api-key>  Save a BYOK key and switch in one step
 *   /connect ollama [model]        Switch to a local Ollama model
 *   /connect lmstudio [model]      Switch to a local LM Studio model
 */

import type { SlashCommand } from "./types.js";
import { readKeyStore, saveKey } from "../../auth/keystore.js";
import { PROVIDER_DEFAULTS } from "../first-run.js";

interface ConnectProvider {
  id: string;
  label: string;
  env: string | null;
  model: string;
  aliases?: string[];
}

function cloud(
  id: string,
  label: string,
  env: string,
  aliases?: string[],
): ConnectProvider {
  return {
    id,
    label,
    env,
    model: PROVIDER_DEFAULTS[env] ?? "auto",
    ...(aliases ? { aliases } : {}),
  };
}

const CONNECT_PROVIDERS: ConnectProvider[] = [
  cloud("anthropic", "Anthropic", "ANTHROPIC_API_KEY"),
  cloud("openai", "OpenAI", "OPENAI_API_KEY"),
  cloud("gemini", "Google AI", "GEMINI_API_KEY", ["google"]),
  cloud("openrouter", "OpenRouter", "OPENROUTER_API_KEY"),
  cloud("nvidia", "NVIDIA NIM", "NVIDIA_API_KEY"),
  cloud("deepseek", "DeepSeek", "DEEPSEEK_API_KEY"),
  cloud("fireworks", "Fireworks", "FIREWORKS_API_KEY"),
  cloud("groq", "Groq", "GROQ_API_KEY"),
  cloud("mistral", "Mistral", "MISTRAL_API_KEY"),
  cloud("cohere", "Cohere", "COHERE_API_KEY"),
  cloud("cerebras", "Cerebras", "CEREBRAS_API_KEY"),
  cloud("together", "Together AI", "TOGETHER_API_KEY"),
  cloud("perplexity", "Perplexity", "PERPLEXITY_API_KEY"),
  cloud("xai", "xAI (Grok)", "XAI_API_KEY", ["x-ai", "grok"]),
  cloud("zai", "Z.AI / GLM", "ZAI_API_KEY", ["z-ai", "glm"]),
  {
    id: "ollama",
    label: "Ollama (local)",
    env: null,
    model: "ollama/llama3.2:3b",
  },
  {
    id: "lmstudio",
    label: "LM Studio (local)",
    env: null,
    model: "llamacpp/local-model",
    aliases: ["lm-studio"],
  },
  {
    id: "llamacpp",
    label: "llama.cpp (local)",
    env: null,
    model: "llamacpp/local-model",
  },
];

function findProvider(name: string): ConnectProvider | undefined {
  const needle = name.toLowerCase();
  return CONNECT_PROVIDERS.find(
    (p) => p.id === needle || (p.aliases ?? []).includes(needle),
  );
}

function isConfigured(
  provider: ConnectProvider,
  stored: Record<string, string>,
): boolean {
  if (!provider.env) return true;
  const fromEnv = process.env[provider.env];
  const fromStore = stored[provider.env];
  return Boolean(
    (fromEnv && fromEnv.trim().length > 0) ||
      (fromStore && fromStore.trim().length > 0),
  );
}

function localModel(provider: ConnectProvider, raw?: string): string {
  const id = raw?.trim();
  if (!id) return provider.model;
  if (provider.id === "ollama") {
    return id.startsWith("ollama/") ? id : `ollama/${id}`;
  }
  if (id.startsWith("llamacpp/")) return id;
  return `llamacpp/${id}`;
}

async function formatList(currentModel: string): Promise<string> {
  const stored = await readKeyStore();
  const lines = [`Providers (current model: ${currentModel || "(unset)"}):`];
  for (const provider of CONNECT_PROVIDERS) {
    const ok = isConfigured(provider, stored);
    const badge = ok ? "✓" : "⚠";
    const envCell = provider.env ?? "local";
    lines.push(
      `  ${badge}  ${provider.id.padEnd(12)} ${provider.label.padEnd(20)} ${envCell.padEnd(20)} ${provider.model}`,
    );
  }
  lines.push("");
  lines.push("Switch: /connect <provider>");
  lines.push("Add key + switch: /connect <provider> <api-key>");
  lines.push("Local: /connect ollama [model] · /connect lmstudio [model]");
  return lines.join("\n");
}

export const connectCommand: SlashCommand = {
  name: "connect",
  description: "Quick provider connect/switch (cloud or local)",
  async execute(args, ctx) {
    const currentModel = ctx.model ?? "";
    const sub = (args[0] ?? "list").toLowerCase();
    if (sub === "list") {
      return formatList(currentModel);
    }
    const provider = findProvider(sub);
    if (!provider) {
      return `Unknown provider "${args[0]}". Run /connect list to see available providers.`;
    }

    if (!provider.env) {
      const model = localModel(provider, args[1]);
      ctx.setModel(model);
      return `Connected to ${provider.label} — model set to ${model}.`;
    }

    const stored = await readKeyStore();
    const providedKey = args[1]?.trim();
    if (providedKey) {
      if (providedKey.length < 6 || /\s/.test(providedKey)) {
        return `Invalid API key for ${provider.label}. Keys need at least 6 characters and no whitespace.`;
      }
      await saveKey(provider.env, providedKey);
      ctx.setModel(provider.model);
      return `Saved ${provider.env} and connected to ${provider.label} — model set to ${provider.model}.`;
    }

    if (!isConfigured(provider, stored)) {
      return (
        `${provider.label} is not configured (${provider.env} is unset).\n` +
        `Paste a key: /connect ${provider.id} <api-key>\n` +
        `Or set it: export ${provider.env}=...`
      );
    }

    ctx.setModel(provider.model);
    return `Connected to ${provider.label} — model set to ${provider.model}.`;
  },
};
