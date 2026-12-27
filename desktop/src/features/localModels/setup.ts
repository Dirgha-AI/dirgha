/**
 * The local-model setup plan: what the one-click card should offer next.
 *
 * Pure decision logic over (hardware, runtime probe, catalog) so every branch
 * — already installed, needs download, Ollama installed but stopped, Ollama
 * missing, llama.cpp / LM Studio already serving, or a machine too small for
 * any local model — is unit-tested without a desktop host.
 */

import type { ConnectionMutation } from "../../generated/app-server";
import {
  LOCAL_MODEL_CATALOG,
  findCatalogModel,
  installedModelMatches,
  type LocalModelSpec,
} from "./catalog";
import {
  recommendLocalModel,
  type LocalModelRecommendation,
} from "./recommend";
import type {
  HardwareInfo,
  LocalRuntimeId,
  LocalRuntimeProbe,
  LocalRuntimeStatus,
  PullProgress,
} from "./types";

export type LocalSetupPlan =
  | {
      kind: "ready";
      runtime: LocalRuntimeStatus;
      model: LocalModelSpec | null;
      installedModelId: string;
      recommendation: LocalModelRecommendation;
    }
  | {
      kind: "pull";
      runtime: LocalRuntimeStatus;
      model: LocalModelSpec;
      recommendation: LocalModelRecommendation;
    }
  | {
      kind: "start-ollama";
      model: LocalModelSpec;
      recommendation: LocalModelRecommendation;
    }
  | {
      kind: "install-ollama";
      model: LocalModelSpec;
      recommendation: LocalModelRecommendation;
    }
  | {
      kind: "connect-llamacpp" | "connect-lmstudio";
      runtime: LocalRuntimeStatus;
      modelId: string;
      model: LocalModelSpec | null;
      recommendation: LocalModelRecommendation;
    }
  | { kind: "no-local-fit"; recommendation: LocalModelRecommendation };

function runtimeById(
  probe: LocalRuntimeProbe,
  id: LocalRuntimeId,
): LocalRuntimeStatus | undefined {
  return probe.runtimes.find((runtime) => runtime.id === id);
}

export function planLocalSetup(
  hardware: HardwareInfo,
  probe: LocalRuntimeProbe,
  catalog: readonly LocalModelSpec[] = LOCAL_MODEL_CATALOG,
): LocalSetupPlan {
  const recommendation = recommendLocalModel(hardware, catalog);
  const ollama = runtimeById(probe, "ollama");
  const llamacpp = runtimeById(probe, "llamacpp");
  const lmstudio = runtimeById(probe, "lmstudio");

  if (ollama?.reachable) {
    const primary = recommendation.primary;
    if (primary) {
      const installed = ollama.models.find((model) =>
        installedModelMatches(model.id, primary),
      );
      if (installed) {
        return {
          kind: "ready",
          runtime: ollama,
          model: primary,
          installedModelId: installed.id,
          recommendation,
        };
      }
      return { kind: "pull", runtime: ollama, model: primary, recommendation };
    }
    if (ollama.models.length > 0) {
      const first = ollama.models[0];
      return {
        kind: "ready",
        runtime: ollama,
        model: findCatalogModel(first.id, catalog),
        installedModelId: first.id,
        recommendation,
      };
    }
  }

  if (llamacpp?.reachable && llamacpp.models.length > 0) {
    const first = llamacpp.models[0];
    return {
      kind: "connect-llamacpp",
      runtime: llamacpp,
      modelId: first.id,
      model: findCatalogModel(first.id, catalog),
      recommendation,
    };
  }
  if (lmstudio?.reachable && lmstudio.models.length > 0) {
    const first = lmstudio.models[0];
    return {
      kind: "connect-lmstudio",
      runtime: lmstudio,
      modelId: first.id,
      model: findCatalogModel(first.id, catalog),
      recommendation,
    };
  }

  if (recommendation.primary) {
    if (ollama?.installed) {
      return {
        kind: "start-ollama",
        model: recommendation.primary,
        recommendation,
      };
    }
    return {
      kind: "install-ollama",
      model: recommendation.primary,
      recommendation,
    };
  }
  return { kind: "no-local-fit", recommendation };
}

/** Normalize a runtime base URL to the OpenAI-compatible `/v1` root. */
export function openAiBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return trimmed;
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

const LOCAL_CONNECTION_LABELS: Record<LocalRuntimeId, string> = {
  ollama: "Ollama (local)",
  llamacpp: "llama.cpp (local)",
  lmstudio: "LM Studio (local)",
};

/** An existing connection, as far as id collision handling needs to know. */
export interface ExistingConnection {
  id: string;
  apiBase?: string | null;
  manualModels?: readonly string[];
}

/**
 * Collision-free connection id, matching the connection editor's
 * `nextConnectionId` convention (`ollama`, `ollama-2`, `ollama-3`, …).
 */
export function localConnectionId(
  runtimeId: LocalRuntimeId,
  existingIds: Iterable<string> = [],
): string {
  const existing = new Set(existingIds);
  if (!existing.has(runtimeId)) return runtimeId;
  let suffix = 2;
  while (existing.has(`${runtimeId}-${suffix}`)) suffix += 1;
  return `${runtimeId}-${suffix}`;
}

/**
 * The `provider/upsert` payload that makes a local model usable in Sessions.
 * Ollama uses its own template; llama.cpp and LM Studio are OpenAI-compatible
 * servers, which the `vllm` local template already models (it requires an
 * explicit base URL and needs no key).
 *
 * An existing connection is reused only when it is the same runtime pointing
 * at the same local endpoint (its manual model list is kept and extended);
 * any other id collision gets a new id instead of silently overwriting the
 * person's connection.
 */
export function connectionForLocalModel(
  runtimeId: LocalRuntimeId,
  modelId: string,
  baseUrl: string,
  existing: readonly ExistingConnection[] = [],
): ConnectionMutation {
  const template = runtimeId === "ollama" ? "ollama" : "vllm";
  const apiBase = openAiBaseUrl(baseUrl);
  const sameEndpoint = existing.find(
    (connection) =>
      connection.id === runtimeId &&
      (connection.apiBase ?? "").trim().replace(/\/+$/, "") === apiBase,
  );
  const id = sameEndpoint
    ? sameEndpoint.id
    : localConnectionId(
        runtimeId,
        existing.map((connection) => connection.id),
      );
  const manualModels = sameEndpoint
    ? [...new Set([...(sameEndpoint.manualModels ?? []), modelId])]
    : [modelId];
  return {
    id,
    label: LOCAL_CONNECTION_LABELS[runtimeId],
    template,
    adapter: "openai_compat",
    protocol: "auto",
    auth: "none",
    compat: {},
    apiBase,
    apiKeyEnv: null,
    modelCatalog: "manual",
    manualModels,
    enabled: true,
  };
}

/** Human-readable progress line for a pull event. */
export function pullStatusLabel(progress: PullProgress | null): string {
  if (!progress) return "Starting download…";
  if (progress.error) return progress.error;
  if (progress.done) return "Download complete";
  if (progress.percent !== null) {
    return `Downloading ${progress.percent.toFixed(0)}%`;
  }
  switch (progress.status) {
    case "pulling manifest":
      return "Reading model manifest…";
    case "verifying sha256 digest":
      return "Verifying download…";
    case "writing manifest":
      return "Finishing up…";
    case "success":
      return "Download complete";
    default:
      return progress.status ? `${capitalize(progress.status)}…` : "Downloading…";
  }
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** "1.2 GB of 4.7 GB" when the runtime reports byte counts. */
export function pullBytesLabel(progress: PullProgress | null): string | null {
  if (!progress || progress.completed === null || progress.total === null) {
    return null;
  }
  const gb = (bytes: number) => (bytes / 1_000_000_000).toFixed(1);
  return `${gb(progress.completed)} GB of ${gb(progress.total)} GB`;
}
