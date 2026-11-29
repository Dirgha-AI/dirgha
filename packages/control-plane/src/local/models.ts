/**
 * Local model discovery.
 *
 * Probes the inference servers a developer usually has on loopback, in
 * parallel, with a hard per-provider deadline. A server that is absent, slow or
 * malformed never throws and never stalls the response: each probe resolves to
 * a reachable/error entry.
 *
 * Reads only model identifiers. No prompt, model or request is ever proxied.
 */

import { basename } from "node:path";
import type { LocalModelConfig, LocalModelTarget } from "../config.ts";

export interface LocalModelEntry {
  id: string;
  name?: string;
}

export interface LocalProviderProbe {
  id: string;
  url: string;
  reachable: boolean;
  error?: string;
  models: LocalModelEntry[];
}

export interface LocalModelsResponse {
  probedMs: number;
  providers: LocalProviderProbe[];
}

const MAX_MODELS = 200;
const MAX_ID_LENGTH = 200;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** Discovery paths per provider, tried in order until one answers. */
const PATHS: Record<string, string[]> = {
  ollama: ["/api/tags"],
  "llama-server": ["/v1/models", "/props"],
  vllm: ["/v1/models"],
};

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function idOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_ID_LENGTH ? trimmed : undefined;
}

/** Pull model identifiers out of Ollama, OpenAI-compatible and llama-server bodies. */
export function extractModels(body: unknown): LocalModelEntry[] {
  const root = record(body);
  if (!root) return [];
  const models: LocalModelEntry[] = [];
  const push = (id: string | undefined, name?: string | undefined): void => {
    if (!id || models.length >= MAX_MODELS) return;
    models.push(name && name !== id ? { id, name } : { id });
  };

  if (Array.isArray(root.models)) {
    for (const entry of root.models) {
      const item = record(entry);
      if (!item) continue;
      push(idOf(item.name) ?? idOf(item.model), idOf(item.model));
    }
  }
  if (Array.isArray(root.data)) {
    for (const entry of root.data) {
      const item = record(entry);
      if (!item) continue;
      push(idOf(item.id) ?? idOf(item.name), idOf(item.name));
    }
  }
  const modelPath = idOf(root.model_path);
  if (modelPath) push(basename(modelPath));
  const settings = record(root.default_generation_settings);
  const settingsModel = settings ? idOf(settings.model) : undefined;
  if (settingsModel) push(basename(settingsModel));

  return models;
}

/** A stable, non-leaking vocabulary for probe failures. */
export function classifyProbeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
    const code = record(error.cause)?.code;
    if (typeof code === "string") {
      if (code === "ECONNREFUSED") return "connection_refused";
      if (code === "ECONNRESET") return "connection_reset";
      if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "unreachable";
      if (code === "EACCES" || code === "EPERM") return "permission_denied";
    }
  }
  return "network_error";
}

interface Attempt {
  reachable: boolean;
  error?: string;
  models: LocalModelEntry[];
}

async function attempt(url: string, deadline: number): Promise<Attempt> {
  const remaining = Math.max(1, deadline - Date.now());
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(remaining),
    });
  } catch (error) {
    return { reachable: false, error: classifyProbeError(error), models: [] };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { reachable: false, error: `http_${response.status}`, models: [] };
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    return { reachable: false, error: classifyProbeError(error), models: [] };
  }
  if (text.length > MAX_BODY_BYTES) return { reachable: false, error: "response_too_large", models: [] };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { reachable: false, error: "invalid_json", models: [] };
  }
  return { reachable: true, models: extractModels(body) };
}

async function probeTarget(target: LocalModelTarget, timeoutMs: number): Promise<LocalProviderProbe> {
  const deadline = Date.now() + timeoutMs;
  const paths = PATHS[target.id] ?? ["/v1/models"];
  let last: Attempt = { reachable: false, error: "connection_refused", models: [] };
  for (const path of paths) {
    const attemptResult = await attempt(`${target.baseUrl.replace(/\/+$/, "")}${path}`, deadline);
    if (attemptResult.reachable) {
      return { id: target.id, url: target.baseUrl, reachable: true, models: attemptResult.models };
    }
    last = attemptResult;
    if (Date.now() >= deadline) break;
  }
  return { id: target.id, url: target.baseUrl, reachable: false, error: last.error ?? "network_error", models: [] };
}

/** Probe every configured target at once. Never rejects. */
export async function probeLocalModels(config: LocalModelConfig): Promise<LocalModelsResponse> {
  const startedAt = Date.now();
  const providers = await Promise.all(
    config.targets.map((target) =>
      probeTarget(target, config.timeoutMs).catch(
        (error: unknown): LocalProviderProbe => ({
          id: target.id,
          url: target.baseUrl,
          reachable: false,
          error: classifyProbeError(error),
          models: [],
        }),
      ),
    ),
  );
  return { probedMs: Date.now() - startedAt, providers };
}
