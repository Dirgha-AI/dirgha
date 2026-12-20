/**
 * Savvy surface bridge entry point.
 *
 * Surfaces resolve one `SavvyTaskClient` here and never care which
 * transport is underneath:
 *   - explicit `adapter` / fake client (tests, offline demos)
 *   - HTTP adapter when `DIRGHA_SAVVY_URL` (or `baseUrl`) is set
 *   - process adapter when a Savvy executable is installed
 *   - honest unavailable client when neither is present
 *
 * The unavailable client fails closed: health reports the reason, every
 * operation throws `engine_unavailable` with that same reason, and nothing
 * pretends to be running.
 */

import {
  SavvyBridgeError,
  errorReason,
  type SavvyCapabilities,
  type SavvyHealth,
  type SavvyTaskClient,
} from "./contract.js";
import { SAVVY_INSTALL_HINT, detectSavvy } from "../mcp/savvy-mcp.js";
import {
  SavvyHttpAdapter,
  SAVVY_HTTP_ROUTES,
  SAVVY_HTTP_ROUTE_TABLE,
  loadSavvyTokenFile,
  parseSseText,
  SseParser,
  validateActionInput,
  type FetchLike,
  type FetchResponseLike,
  type HttpAdapterOptions,
  type SavvyHttpRouteName,
  type SseFrame,
} from "./httpAdapter.js";
import { SavvyProcessAdapter, type CommandRunner } from "./processAdapter.js";

export * from "./contract.js";
export { createApprovedSavvyClient, type ApprovedSavvyOptions } from "./approval.js";
export { redactText, redactTaskEvent, redactTaskEvents } from "./redact.js";
export {
  SavvyHttpAdapter,
  SAVVY_HTTP_ROUTES,
  SAVVY_HTTP_ROUTE_TABLE,
  loadSavvyTokenFile,
  parseSseText,
  SseParser,
  validateActionInput,
  resolveSavvyEndpoint,
  type FetchLike,
  type FetchResponseLike,
  type HttpAdapterOptions,
  type SavvyHttpMethod,
  type SavvyHttpRouteName,
  type SseFrame,
} from "./httpAdapter.js";
export {
  SavvyProcessAdapter,
  createSpawnRunner,
  type CommandResult,
  type CommandRunner,
  type ProcessAdapterOptions,
} from "./processAdapter.js";
export {
  FakeSavvyTaskClient,
  createFakeSavvyClient,
  type FakeSavvyOptions,
} from "./fakeAdapter.js";

/** Honest offline client: says why the engine is unavailable, never guesses. */
export function createUnavailableSavvyClient(reason: string): SavvyTaskClient {
  const unavailable = (): never => {
    throw new SavvyBridgeError("engine_unavailable", reason);
  };
  const capabilities: SavvyCapabilities = {
    engine: "savvy",
    version: null,
    dryRunDefault: true,
    taskControl: false,
    approvals: true,
    screenshots: false,
    surfaces: [],
  };
  return {
    async health(): Promise<SavvyHealth> {
      return { available: false, reason, engine: null, version: null };
    },
    async capabilities(): Promise<SavvyCapabilities> {
      return unavailable();
    },
    async startTask() {
      return unavailable();
    },
    async pause() {
      return unavailable();
    },
    async stop() {
      return unavailable();
    },
    async inject() {
      return unavailable();
    },
    async respond() {
      return unavailable();
    },
    async status() {
      return unavailable();
    },
    async events() {
      return unavailable();
    },
    async screenshots() {
      return unavailable();
    },
  };
}

export interface SavvyBridgeConfig {
  /** Force one transport instead of auto-detection. */
  mode?: "auto" | "process" | "http" | "unavailable";
  /** Explicit client (tests or an embedding product). */
  adapter?: SavvyTaskClient;
  binary?: string;
  baseUrl?: string;
  token?: string;
  /** Path to a 0600 bearer token file (env: DIRGHA_SAVVY_TOKEN_FILE). */
  tokenFile?: string;
  allowNonLocalEndpoints?: boolean;
  env?: Record<string, string | undefined>;
  runner?: CommandRunner;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}

/**
 * Resolve the client for this process. Explicit adapters win; otherwise a
 * configured URL selects HTTP, an installed executable selects the process
 * adapter, and anything else is the honest unavailable client. A refused
 * non-local endpoint throws `invalid_endpoint` so the caller reports it.
 */
export function createSavvyClient(config: SavvyBridgeConfig = {}): SavvyTaskClient {
  if (config.adapter) return config.adapter;
  const env = config.env ?? process.env;
  const mode = config.mode ?? "auto";

  if (mode === "unavailable") {
    return createUnavailableSavvyClient("Savvy bridge disabled by configuration");
  }

  const envUrl = env["DIRGHA_SAVVY_URL"]?.trim() || env["SAVVY_BRIDGE_URL"]?.trim();
  const baseUrl = config.baseUrl ?? envUrl;
  if (mode === "http" || (mode === "auto" && baseUrl)) {
    if (!baseUrl) {
      throw new SavvyBridgeError(
        "invalid_endpoint",
        "HTTP mode requires a base URL (set DIRGHA_SAVVY_URL or pass baseUrl)",
      );
    }
    const tokenFile =
      config.tokenFile ??
      env["DIRGHA_SAVVY_TOKEN_FILE"] ??
      env["SAVVY_TASK_TOKEN_FILE"];
    return new SavvyHttpAdapter({
      baseUrl,
      token: config.token ?? env["DIRGHA_SAVVY_TOKEN"],
      ...(tokenFile ? { tokenFile } : {}),
      allowNonLocalEndpoints:
        config.allowNonLocalEndpoints ?? env["DIRGHA_SAVVY_ALLOW_REMOTE"] === "1",
      fetchFn: config.fetchFn,
      timeoutMs: config.timeoutMs,
    });
  }

  const detection = detectSavvy({ env });
  const binary = config.binary ?? detection.command ?? undefined;
  if (mode === "process" || binary) {
    if (!binary) {
      return createUnavailableSavvyClient(
        `Savvy executable not found (install with: ${SAVVY_INSTALL_HINT}, or set SAVVY_BIN)`,
      );
    }
    return new SavvyProcessAdapter({
      binary,
      runner: config.runner,
      timeoutMs: config.timeoutMs,
    });
  }

  return createUnavailableSavvyClient(
    `Savvy engine not found (install with: ${SAVVY_INSTALL_HINT}, or set SAVVY_BIN / DIRGHA_SAVVY_URL)`,
  );
}

export { errorReason };
