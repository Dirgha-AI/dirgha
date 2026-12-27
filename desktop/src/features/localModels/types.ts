/**
 * Local-model setup vocabulary.
 *
 * These shapes mirror the Tauri commands in
 * `desktop/src-tauri/src/local_models.rs` (`local_hardware`,
 * `local_runtime_probe`, `local_model_pull`, `local_model_pull_cancel`,
 * `local_open_install_page`). The webview cannot call `http://127.0.0.1:*`
 * itself — Ollama's default allowed origins do not include the Tauri origin —
 * so every probe and download goes through the native process.
 */

export interface HardwareInfo {
  platform: string;
  arch: string;
  cpuCores: number;
  totalRamMb: number;
  availableRamMb: number | null;
  gpuName: string | null;
  vramMb: number | null;
  unifiedMemory: boolean;
}

export interface LocalModelInfo {
  id: string;
  sizeBytes: number | null;
}

export type LocalRuntimeId = "ollama" | "llamacpp" | "lmstudio";

export interface LocalRuntimeStatus {
  id: string;
  label: string;
  baseUrl: string;
  reachable: boolean;
  installed: boolean;
  version: string | null;
  models: LocalModelInfo[];
  error: string | null;
}

export interface LocalRuntimeProbe {
  runtimes: LocalRuntimeStatus[];
}

export interface PullProgress {
  model: string;
  status: string;
  completed: number | null;
  total: number | null;
  percent: number | null;
  done: boolean;
  error: string | null;
}

export interface PullOutcome {
  model: string;
  ok: boolean;
  cancelled: boolean;
  error: string | null;
}

export const PULL_PROGRESS_EVENT = "local-model://pull-progress";
