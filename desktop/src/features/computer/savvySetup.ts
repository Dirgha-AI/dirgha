/**
 * Desktop runner for the one-step Dirgha Computer Use setup.
 *
 * The setup itself is the CLI's `dirgha computer setup` (install engine,
 * resolve the model profile, enable, smoke test); the sidecar's `savvy/setup`
 * RPC runs it and returns the report. Browser-only builds have no runtime and
 * get an honest null runner that shows the CLI command instead.
 */

import type { SavvySetupResult, SavvySetupStep } from "../../generated/app-server";
import type { ClientRuntime } from "../../rpc/contracts";

export type { SavvySetupResult, SavvySetupStep };

export interface SavvySetupRequest {
  model?: string;
  baseUrl?: string;
  /** Environment variable name holding a hosted endpoint's API key. */
  apiKeyEnv?: string;
  dryRun?: boolean;
}

export interface SavvySetupRunner {
  run(request: SavvySetupRequest): Promise<SavvySetupResult>;
}

export const DEFAULT_SAVVY_MODEL = "ui-tars-1.5-7b";
export const DEFAULT_SAVVY_BASE_URL = "http://127.0.0.1:8000/v1";

/** Model profiles the Savvy engine knows; the first is the default. */
export const SAVVY_MODEL_OPTIONS = [
  { id: "ui-tars-1.5-7b", label: "UI-TARS-1.5-7B (default, 0-1000 coordinates)" },
  { id: "qwen3-vl-4b", label: "Qwen3-VL-4B (0-1000 coordinates)" },
  { id: "qwen2.5-vl-7b", label: "Qwen2.5-VL-7B (absolute pixels)" },
  { id: "fara1.5-9b", label: "Fara1.5-9B (0-1000 coordinates)" },
] as const;

export function createRuntimeSavvySetupRunner(
  runtime: ClientRuntime,
): SavvySetupRunner {
  return {
    async run(request) {
      const params: SavvySetupRequest = {};
      if (request.model) params.model = request.model;
      if (request.baseUrl) params.baseUrl = request.baseUrl;
      if (request.apiKeyEnv) params.apiKeyEnv = request.apiKeyEnv;
      if (request.dryRun) params.dryRun = true;
      return runtime.request("savvy/setup", params);
    },
  };
}
