/**
 * Offline mode guard.
 *
 * When `DIRGHA_OFFLINE` is set to a truthy value (or the CLI is invoked with
 * `--offline`), every outbound network call is refused before it reaches the
 * network stack. Provider adapters call `assertNetworkAllowed()` directly;
 * `installOfflineFetchGuard()` additionally replaces `globalThis.fetch` with
 * a guard that throws `OfflineModeError` so non-provider callers (update
 * checks, telemetry, probes) cannot leak a request either.
 *
 * The error is deliberately named so callers and tests can distinguish an
 * offline refusal from a transport failure.
 */

export const OFFLINE_ENV = "DIRGHA_OFFLINE";

export class OfflineModeError extends Error {
  readonly code = "OFFLINE_MODE_BLOCKED";
  constructor(readonly url?: string) {
    super(
      `Offline mode is enabled: network request${
        url ? ` to ${url}` : ""
      } was blocked. Unset ${OFFLINE_ENV} or remove --offline to allow network access.`,
    );
    this.name = "OfflineModeError";
  }
}

function truthy(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export function isOfflineMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return truthy(env[OFFLINE_ENV]);
}

/** Throw `OfflineModeError` when offline mode is active. */
export function assertNetworkAllowed(
  url?: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isOfflineMode(env)) throw new OfflineModeError(url);
}

const GUARD_MARKER = Symbol.for("dirgha.offline.fetchGuard");

type FetchTarget = {
  fetch?: (typeof fetch) & { [GUARD_MARKER]?: boolean };
};

/**
 * Replace `target.fetch` (default `globalThis.fetch`) with a refusing guard.
 * Idempotent; returns a restore function. The guard never invokes the
 * previous fetch implementation.
 */
export function installOfflineFetchGuard(
  target: FetchTarget = globalThis as unknown as FetchTarget,
): () => void {
  const previous = target.fetch;
  if (previous && previous[GUARD_MARKER] === true) return () => {};
  const guarded = (async (input: unknown): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : typeof (input as { url?: unknown })?.url === "string"
            ? String((input as { url: string }).url)
            : undefined;
    throw new OfflineModeError(url);
  }) as FetchTarget["fetch"] & { [GUARD_MARKER]?: boolean };
  if (guarded) guarded[GUARD_MARKER] = true;
  target.fetch = guarded;
  return () => {
    if (target.fetch === guarded) target.fetch = previous;
  };
}

/** Enable offline mode in `env` and install the process-wide fetch guard. */
export function enableOfflineMode(env: NodeJS.ProcessEnv = process.env): () => void {
  env[OFFLINE_ENV] = "1";
  return installOfflineFetchGuard();
}
