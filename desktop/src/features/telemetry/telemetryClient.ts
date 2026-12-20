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
  telemetryBrowserStorage,
  telemetryConsentState,
  telemetryEnabled,
  writeTelemetryConsent,
  type ConsentStorage,
  type TelemetryConsentRecord,
  type TelemetryConsentState,
} from "./telemetryConsent";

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

export interface TelemetryClientOptions {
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
}

/**
 * The local preview: the batch the sender would build, produced from the
 * catalog's own sample values, sharing the sender's schema. Rendering this
 * never touches a transport and never reads consent.
 */
export function previewTelemetry(): TelemetryBatch {
  return previewTelemetryBatch();
}

export function createTelemetryClient(
  options: TelemetryClientOptions = {},
): TelemetryClient {
  const storage =
    options.storage === undefined ? telemetryBrowserStorage() : options.storage;
  const transport = options.transport ?? noopTransport();
  const now = options.now ?? (() => new Date());

  // The record is re-read from storage on every gate rather than cached:
  // two surfaces hold a client (the first-run prompt and the settings card),
  // and an opt-out in one must stop the other before its next flush. The
  // last write is only a fallback for storage that cannot be read back.
  let lastWrite: TelemetryConsentRecord | null = null;
  let queue: TelemetryEvent[] = [];

  const currentRecord = () => readTelemetryConsent(storage) ?? lastWrite;
  const snapshotQueue = () => queue.slice();
  const notify = () =>
    options.onChange?.(telemetryConsentState(currentRecord()));

  return {
    enabled: () => telemetryEnabled(currentRecord()),
    consent: () => telemetryConsentState(currentRecord()),
    queued: snapshotQueue,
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
      const record = writeTelemetryConsent(storage, optedIn, now());
      lastWrite = record;
      if (!optedIn) queue = [];
      notify();
      return record;
    },
  };
}
