/**
 * Opt-in telemetry boundary.
 *
 * Telemetry is off unless the user explicitly opted in, and the sender is
 * injected rather than reached through a global: when the gate is closed
 * no sender is ever called, which is exactly what the tests assert. The
 * production sender lives in `src/telemetry/sender.ts` and performs the
 * HTTP request; this module only owns the decision and the failure
 * containment (telemetry must never affect the user's command).
 */

export const DEFAULT_TELEMETRY_ENDPOINT = 'https://t.dirgha.ai/v1/cli';

export interface TelemetryGateConfig {
  /** Explicit user opt-in. Defaults to false everywhere. */
  enabled: boolean;
  /** Environment kill switch (DIRGHA_TELEMETRY=0/false/off). */
  hardDisabled?: boolean;
  endpoint?: string;
  /** Anonymous id minted on opt-in; absent means nothing can be sent. */
  sessionId?: string;
}

/** The only place the opt-in decision is made. */
export function telemetryGateOpen(cfg: TelemetryGateConfig): boolean {
  return cfg.enabled === true && cfg.hardDisabled !== true;
}

export type TelemetryPayload = Record<string, unknown>;

/** Injected transport. Must perform the network request, if any. */
export type TelemetrySender = (
  payload: TelemetryPayload,
  endpoint: string,
) => Promise<unknown>;

export interface TelemetryClient {
  readonly enabled: boolean;
  readonly endpoint: string;
  /** Returns true only when a sender actually ran and resolved. */
  emit(payload: TelemetryPayload): Promise<boolean>;
}

/**
 * Build a client around an injected sender. A disabled client never
 * invokes the sender; a failing sender is swallowed and reported as
 * `false`.
 */
export function createTelemetryClient(
  cfg: TelemetryGateConfig,
  sender: TelemetrySender,
): TelemetryClient {
  const endpoint = cfg.endpoint ?? DEFAULT_TELEMETRY_ENDPOINT;
  const enabled = telemetryGateOpen(cfg);
  return {
    enabled,
    endpoint,
    async emit(payload) {
      if (!enabled) return false;
      try {
        await sender(payload, endpoint);
        return true;
      } catch {
        return false;
      }
    },
  };
}
