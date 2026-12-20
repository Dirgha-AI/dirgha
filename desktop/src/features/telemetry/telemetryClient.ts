/**
 * The telemetry sender, and the transport seam it talks through.
 *
 * Sending is gated in one place — `enabled()` reads the consent record, and
 * `record()` refuses to queue anything while it is false — so "off" cannot
 * be bypassed by a caller that forgets to check. `flush()` checks the
 * record again at send time and drops the queue if consent was withdrawn
 * in between, which is what makes opt-out take effect immediately.
 *
 * The network is not this module's business. A transport is any function
 * that takes one batch and resolves whether it was accepted; the desktop
 * build ships `noopTransport`, which accepts nothing and therefore sends
 * nothing, so consent alone never produces traffic to an endpoint that has
 * not been agreed. Tests inject a fake and assert exactly what a transport
 * would have received.
 *
 * Payloads are built by `telemetryCatalog.buildTelemetryEvent`, so an event
 * carrying an undeclared or forbidden field is refused before it reaches a
 * transport — and a preview of the same catalog is what the UI shows.
 */

import {
  TELEMETRY_PAYLOAD_VERSION,
  buildTelemetryEvent,
  previewTelemetryBatch,
  type TelemetryBatch,
  type TelemetryEvent,
  type TelemetryEventName,
} from "./telemetryCatalog";
import {
  readTelemetryConsent,
  telemetryConsentState,
  telemetryEnabled,
  writeTelemetryConsent,
  type ConsentStorage,
  type TelemetryConsentRecord,
  type TelemetryConsentState,
} from "./telemetryConsent";
import type { TelemetryConsentClient } from "./telemetryConsentRpc";

/** Resolves true when the batch was accepted. Anything else is a drop. */
export type TelemetryTransport = (batch: TelemetryBatch) => Promise<boolean>;

/**
 * The transport a build without an ingestion endpoint ships: it refuses
 * every batch. Consent still gates the call, but even a bug that called
 * this would put nothing on a socket.
 */
export function noopTransport(): TelemetryTransport {
  return async () => false;
}

/** Where consent answers are persisted, so a surface can be honest about it. */
export interface TelemetryPersistenceState {
  kind: "rpc" | "storage" | "memory";
  /** True only when an answer survives a restart. */
  durable: boolean;
  /** Explains the in-memory fallback when the backend is unavailable. */
  message?: string;
}

export interface TelemetryClientOptions {
  /** Desktop persistence through `telemetry/consent/get|set`. */
  consent?: TelemetryConsentClient;
  /** Legacy/test seam: synchronous storage. Never defaulted to localStorage. */
  storage?: ConsentStorage | null;
  transport?: TelemetryTransport;
  now?: () => Date;
  /** Called whenever the consent record changes, for the UI to follow. */
  onChange?: (state: TelemetryConsentState) => void;
}

export interface TelemetryClient {
  /** True only for a current, opted-in record. Never guesses. */
  enabled(): boolean;
  consent(): TelemetryConsentState;
  /**
   * Queue one catalogued event. Returns the built event when it was queued,
   * and null when telemetry is off or the fields do not match the catalog —
   * the caller learns both from the same return value.
   */
  record(
    event: TelemetryEventName,
    fields: Record<string, unknown>,
  ): TelemetryEvent | null;
  /** Send everything queued. Resolves how many events the transport took. */
  flush(): Promise<number>;
  /** The consent surfaces' write path; also empties the queue on opt-out. */
  setOptIn(optedIn: boolean): TelemetryConsentRecord;
  /** How many events are waiting to be sent. */
  queued(): readonly TelemetryEvent[];
  /** Follow consent changes, including async backend hydration. */
  subscribe(listener: (state: TelemetryConsentState) => void): () => void;
  /** False while the backend read is still in flight. */
  hydrated(): boolean;
  /** Where the current answer is persisted; `memory` means session-only. */
  persistence(): TelemetryPersistenceState;
}

/**
 * The local preview: the batch the sender would build, produced from the
 * catalog's own sample values, sharing the sender's schema. Rendering this
 * never touches a transport and never reads consent.
 */
export function previewTelemetry(): TelemetryBatch {
  return previewTelemetryBatch();
}

function unavailableConsentMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message.trim()
      : typeof error === "object" &&
          error !== null &&
          "message" in error &&
          typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message.trim()
        : "";
  return raw
    ? `The app server could not save telemetry consent (${raw}); this answer lasts for this session only.`
    : "The app server is unavailable for telemetry consent; this answer lasts for this session only.";
}

export function createTelemetryClient(
  options: TelemetryClientOptions = {},
): TelemetryClient {
  const consentRpc = options.consent ?? null;
  const useRpc = consentRpc !== null;
  const legacyStorage = !useRpc && options.storage !== undefined;
  const storage = legacyStorage ? options.storage : null;
  const transport = options.transport ?? noopTransport();
  const now = options.now ?? (() => new Date());

  // In RPC mode the record is hydrated from the app server once and then
  // updated on writes; a failed read/write leaves an honest in-memory record.
  // Storage mode keeps the old synchronous re-read semantics for tests and
  // embedded hosts that inject their own ConsentStorage.
  let cached: TelemetryConsentRecord | null = null;
  let lastWrite: TelemetryConsentRecord | null = null;
  let ready = !useRpc;
  let mutation = 0;
  let queue: TelemetryEvent[] = [];
  let persistence: TelemetryPersistenceState = useRpc
    ? { kind: "rpc", durable: true }
    : legacyStorage && options.storage
      ? { kind: "storage", durable: true }
      : {
          kind: "memory",
          durable: false,
          message:
            options.storage === null
              ? "Consent storage is unavailable; this answer lasts for this session only."
              : "No consent backend is attached; this answer lasts for this session only.",
        };
  const listeners = new Set<(state: TelemetryConsentState) => void>();

  const currentRecord = useRpc
    ? () => cached
    : () => readTelemetryConsent(storage) ?? lastWrite;
  const snapshotQueue = () => queue.slice();
  const notify = () => {
    const next = telemetryConsentState(currentRecord());
    options.onChange?.(next);
    for (const listener of [...listeners]) listener(next);
  };

  if (consentRpc) {
    const startedAt = mutation;
    void consentRpc
      .read()
      .then((record) => {
        if (startedAt === mutation) {
          cached = record;
          persistence = { kind: "rpc", durable: true };
        }
        ready = true;
        notify();
      })
      .catch((error) => {
        ready = true;
        persistence = {
          kind: "memory",
          durable: false,
          message: unavailableConsentMessage(error),
        };
        notify();
      });
  }

  return {
    enabled: () => telemetryEnabled(currentRecord()),
    consent: () => telemetryConsentState(currentRecord()),
    queued: snapshotQueue,
    hydrated: () => ready,
    persistence: () => ({ ...persistence }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    record(event, fields) {
      if (!telemetryEnabled(currentRecord())) return null;
      // The builder also refuses an event name the catalog no longer has,
      // which is what a stale bundle would call with.
      const built = buildTelemetryEvent(event, fields);
      if (!built) return null;
      queue.push(built);
      return built;
    },
    async flush() {
      const batchEvents = snapshotQueue();
      queue = [];
      // Re-read consent now: an opt-out between record() and flush() wins,
      // whether it happened in this client or in another surface's client.
      if (!telemetryEnabled(currentRecord())) return 0;
      if (batchEvents.length === 0) return 0;
      const batch: TelemetryBatch = {
        payloadVersion: TELEMETRY_PAYLOAD_VERSION,
        events: batchEvents,
      };
      try {
        return (await transport(batch)) ? batchEvents.length : 0;
      } catch {
        // A failing transport is a dropped batch, not a retry loop.
        return 0;
      }
    },
    setOptIn(optedIn) {
      const record = writeTelemetryConsent(
        useRpc ? null : storage,
        optedIn,
        now(),
      );
      if (optedIn === false) queue = [];
      if (!consentRpc) {
        lastWrite = record;
        notify();
        return record;
      }
      cached = record;
      lastWrite = record;
      mutation += 1;
      const writeId = mutation;
      notify();
      void consentRpc
        .write(optedIn, TELEMETRY_PAYLOAD_VERSION)
        .then((saved) => {
          if (writeId !== mutation) return;
          cached = saved;
          lastWrite = saved;
          persistence = { kind: "rpc", durable: true };
          notify();
        })
        .catch((error) => {
          if (writeId !== mutation) return;
          persistence = {
            kind: "memory",
            durable: false,
            message: unavailableConsentMessage(error),
          };
          notify();
        });
      return record;
    },
  };
}
