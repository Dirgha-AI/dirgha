/**
 * Deprecated thin wrapper around the single CLI telemetry sender
 * (`src/telemetry/sender.ts`). Kept exported so existing imports keep
 * compiling; production code should call `trackCommand` / `trackError`
 * from `src/telemetry/sender.ts` directly.
 *
 * `record()` delegates to the same five-field envelope as every other
 * CLI telemetry event. The old model/duration/errorReason payload and
 * separate endpoint are gone: model, duration and error reason are never
 * transmitted.
 */

import { createRequire } from "node:module";
import { trackCommand, trackError } from "../telemetry/sender.js";

export interface TelemetryEvent {
  command: string;
  /** @deprecated never transmitted */
  model?: string;
  /** @deprecated never transmitted */
  durationMs?: number;
  success: boolean;
  /** @deprecated mapped to the sanitised `error_class` field only */
  errorReason?: string;
}

export interface TelemetryOptions {
  enabled: boolean;
  /** @deprecated ignored; the endpoint comes from `dirgha telemetry endpoint` */
  endpoint?: string;
  /** @deprecated ignored; the sender uses its own timeout */
  timeoutMs?: number;
  /** @deprecated ignored; the sender uses the persisted session id */
  anonId?: string;
}

export interface Telemetry {
  record(event: TelemetryEvent): Promise<void>;
}

function cliVersion(): string {
  try {
    const req = createRequire(import.meta.url);
    const pkg = req("../../package.json") as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

export function createTelemetry(opts: TelemetryOptions): Telemetry {
  if (!opts.enabled) {
    return { async record() { /* disabled */ } };
  }
  const version = cliVersion();
  return {
    async record(event) {
      try {
        if (event.success) {
          await trackCommand(event.command, version);
        } else {
          await trackError(event.errorReason ?? "Error", event.command, version);
        }
      } catch {
        // Telemetry is fire-and-forget; failures are swallowed.
      }
    },
  };
}
