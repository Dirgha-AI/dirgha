/**
 * SIEM exporter: drains the workspace event stream to the configured sink
 * with a replay-safe checkpoint.
 *
 * The checkpoint is the monotonic per-workspace `seq` of the last acknowledged
 * event plus the sequence number and chain digest of the last exported
 * envelope. `seq` comes from a persistent counter and is never reused (unlike
 * a SQLite rowid, which restarts when the table empties), so a retention
 * purge can never make the exporter skip new events. A batch is built
 * deterministically from that position, so a retry after an outage re-sends
 * the exact same event ids, sequences and digests — a receiver can
 * deduplicate on `id`/`sequence` and reconstruct the chain without gaps.
 * A missing `seq` range (events removed out of band) is reported as
 * `gapsDetected` instead of being skipped silently.
 *
 * Failure handling:
 *   - retryable (network, timeout, 429, 5xx): the checkpoint does not move and
 *     the next flush retries the same batch;
 *   - permanent (other 4xx) or `maxAttempts` consecutive failures: the batch
 *     is written to `siem_dead_letters` and the checkpoint advances past it,
 *     so one poison batch cannot block the stream; an admin can replay it.
 */

import type { AppConfig } from "../config.ts";
import type { Repository } from "../db/repository.ts";
import { ApiError } from "../http/errors.ts";
import { decryptSecret, newId } from "../lib/crypto.ts";
import type { SiemConfigRow, SiemDeadLetterRow } from "../types.ts";
import { DEFAULT_SIEM_RUNTIME, type SiemRuntimeConfig } from "./config.ts";
import { buildSiemEvent, type RawEvent, type SiemEvent } from "./schema.ts";
import { deliverBatch, type DeliveryResult, type SinkTarget } from "./sinks.ts";
import { assertSiemDestinationAllowed, normalizeHostname, type HostLookup, type SiemDestination } from "./ssrf.ts";

export interface SiemLogger {
  error?(message: string, fields?: Record<string, unknown>): void;
}

export const stderrSiemLogger: Required<SiemLogger> = {
  error(message, fields) {
    const suffix = fields && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : "";
    process.stderr.write(`dirgha-control-plane: siem: ${message}${suffix}\n`);
  },
};

export function siemRuntime(config: AppConfig): SiemRuntimeConfig {
  return config.siem ?? DEFAULT_SIEM_RUNTIME;
}

function sinkTarget(repo: Repository, config: AppConfig, cfg: SiemConfigRow, timeoutMs: number): SinkTarget {
  let secret: string | null = null;
  if (cfg.secretCiphertext) {
    if (!config.masterKey) {
      throw new ApiError(503, "master_key_unconfigured", "SIEM sink secret cannot be decrypted without DIRGHA_MASTER_KEY");
    }
    try {
      secret = decryptSecret(cfg.secretCiphertext, config.masterKey);
    } catch {
      throw new ApiError(500, "siem_secret_unreadable", "Stored SIEM sink secret cannot be decrypted");
    }
  }
  return {
    sinkType: cfg.sinkType,
    format: cfg.format,
    url: cfg.url,
    // Normalize on read too, so configs saved before normalization (for
    // example a bracketed `[::1]` host) deliver and verify TLS correctly.
    host: cfg.host === null ? null : normalizeHostname(cfg.host),
    port: cfg.port,
    transport: cfg.transport,
    secret,
    timeoutMs,
  };
}

export interface SiemFlushResult {
  workspaceId: string;
  delivered: number;
  batches: number;
  deadLettered: number;
  pending: number;
  failed: boolean;
  error: string | null;
  /** Missing `seq` ranges observed in this flush (events removed out of band). */
  gapsDetected: number;
  skipped?: "not_configured" | "disabled";
  checkpoint: {
    lastSeq: number;
    lastSequence: number;
    lastEventId: string | null;
    lastDigest: string | null;
  };
}

export interface FlushOptions {
  now?: Date;
  fetchImpl?: typeof fetch;
  maxBatches?: number;
  lookup?: HostLookup;
}

function destinationOf(cfg: SiemConfigRow): SiemDestination {
  return cfg.sinkType === "webhook"
    ? { kind: "webhook", url: cfg.url }
    : { kind: "syslog", host: cfg.host, transport: cfg.transport };
}

function emptyResult(workspaceId: string, repo: Repository, skipped?: "not_configured" | "disabled"): SiemFlushResult {
  const checkpoint = repo.siemCheckpoint(workspaceId);
  return {
    workspaceId,
    delivered: 0,
    batches: 0,
    deadLettered: 0,
    pending: repo.countEventsAfterSeq(workspaceId, checkpoint.lastSeq),
    failed: false,
    error: null,
    gapsDetected: 0,
    ...(skipped ? { skipped } : {}),
    checkpoint: {
      lastSeq: checkpoint.lastSeq,
      lastSequence: checkpoint.lastSequence,
      lastEventId: checkpoint.lastEventId,
      lastDigest: checkpoint.lastDigest,
    },
  };
}

// One flush at a time per workspace: the scheduler tick and a manual flush
// route can overlap, and two writers starting from the same checkpoint would
// re-deliver a batch and race the checkpoint update.
const flushChains = new Map<string, Promise<unknown>>();

export async function flushWorkspaceSiem(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  options: FlushOptions = {},
): Promise<SiemFlushResult> {
  const previous = flushChains.get(workspaceId) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => flushWorkspaceSiemUnlocked(repo, config, workspaceId, options));
  flushChains.set(workspaceId, current);
  try {
    return await current;
  } finally {
    if (flushChains.get(workspaceId) === current) flushChains.delete(workspaceId);
  }
}

async function flushWorkspaceSiemUnlocked(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  options: FlushOptions = {},
): Promise<SiemFlushResult> {
  const cfg = repo.siemConfig(workspaceId);
  if (!cfg) return emptyResult(workspaceId, repo, "not_configured");
  if (!cfg.enabled) return emptyResult(workspaceId, repo, "disabled");

  const runtime = siemRuntime(config);
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const fetchImpl = options.fetchImpl;
  const maxBatches = Math.max(1, options.maxBatches ?? runtime.maxBatchesPerRun);
  const batchSize = Math.max(1, cfg.batchSize || runtime.batchSize);
  const target = sinkTarget(repo, config, cfg, runtime.timeoutMs);

  try {
    const allowed = await assertSiemDestinationAllowed(runtime, destinationOf(cfg), { lookup: options.lookup });
    target.addresses = allowed.addresses;
  } catch (error) {
    const message =
      error instanceof ApiError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
    repo.recordSiemFailure(workspaceId, message, nowIso);
    const held = repo.siemCheckpoint(workspaceId);
    return {
      workspaceId,
      delivered: 0,
      batches: 0,
      deadLettered: 0,
      pending: repo.countEventsAfterSeq(workspaceId, held.lastSeq),
      failed: true,
      error: message,
      gapsDetected: 0,
      checkpoint: {
        lastSeq: held.lastSeq,
        lastSequence: held.lastSequence,
        lastEventId: held.lastEventId,
        lastDigest: held.lastDigest,
      },
    };
  }

  let checkpoint = repo.siemCheckpoint(workspaceId);
  let delivered = 0;
  let batches = 0;
  let deadLettered = 0;
  let failed = false;
  let error: string | null = null;
  let gapsDetected = 0;

  for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
    const rows = repo.listEventsAfterSeq(workspaceId, checkpoint.lastSeq, batchSize);
    if (rows.length === 0) break;

    const envelopes: SiemEvent[] = [];
    let prevDigest = checkpoint.lastDigest;
    let sequence = checkpoint.lastSequence;
    let expectedSeq = checkpoint.lastSeq + 1;
    for (const row of rows) {
      if (row.seq > expectedSeq) gapsDetected += 1;
      expectedSeq = row.seq + 1;
      sequence += 1;
      const raw: RawEvent = {
        id: row.id,
        workspaceId: row.workspaceId,
        type: row.type,
        payloadJson: row.payloadJson,
        createdAt: row.createdAt,
      };
      const envelope = buildSiemEvent({ event: raw, sequence, prevDigest });
      envelopes.push(envelope);
      prevDigest = envelope.integrity.digest;
    }

    const result = await deliverBatch(target, envelopes, workspaceId, fetchImpl);
    const lastRow = rows[rows.length - 1] as (typeof rows)[number];
    const lastEnvelope = envelopes[envelopes.length - 1] as SiemEvent;

    if (result.ok) {
      checkpoint = {
        workspaceId,
        lastSeq: lastRow.seq,
        lastSequence: lastEnvelope.sequence,
        lastEventId: lastEnvelope.id,
        lastDigest: lastEnvelope.integrity.digest,
        consecutiveFailures: 0,
        lastError: null,
        lastDeliveryAt: nowIso,
        updatedAt: nowIso,
      };
      repo.saveSiemCheckpoint(checkpoint);
      delivered += envelopes.length;
      batches += 1;
      if (rows.length < batchSize) break;
      continue;
    }

    const failureMessage = result.error ?? "SIEM delivery failed";
    const failures = repo.recordSiemFailure(workspaceId, failureMessage, nowIso);
    error = failureMessage;
    if (!result.retryable || failures >= runtime.maxAttempts) {
      repo.insertSiemDeadLetter({
        id: newId("sdl"),
        workspaceId,
        sinkType: cfg.sinkType,
        format: cfg.format,
        eventIds: envelopes.map((envelope) => envelope.id),
        payloadJson: JSON.stringify(envelopes),
        error: failureMessage,
        attempts: failures,
        createdAt: nowIso,
      });
      checkpoint = {
        workspaceId,
        lastSeq: lastRow.seq,
        lastSequence: lastEnvelope.sequence,
        lastEventId: lastEnvelope.id,
        lastDigest: lastEnvelope.integrity.digest,
        consecutiveFailures: 0,
        lastError: failureMessage,
        lastDeliveryAt: checkpoint.lastDeliveryAt,
        updatedAt: nowIso,
      };
      repo.saveSiemCheckpoint(checkpoint);
      deadLettered += envelopes.length;
      batches += 1;
      break;
    }
    failed = true;
    break;
  }

  checkpoint = repo.siemCheckpoint(workspaceId);
  return {
    workspaceId,
    delivered,
    batches,
    deadLettered,
    pending: repo.countEventsAfterSeq(workspaceId, checkpoint.lastSeq),
    failed,
    error,
    gapsDetected,
    checkpoint: {
      lastSeq: checkpoint.lastSeq,
      lastSequence: checkpoint.lastSequence,
      lastEventId: checkpoint.lastEventId,
      lastDigest: checkpoint.lastDigest,
    },
  };
}

export interface SiemTestResult {
  delivered: boolean;
  result: DeliveryResult;
  event: SiemEvent;
}

/**
 * Send one synthetic `siem.test` event through the configured sink without
 * touching the checkpoint. Test events are out of band: `sequence` is 0 and
 * `prevDigest` is null, so they never collide with the workspace's real
 * export chain (which starts at sequence 1).
 */
export async function sendSiemTestEvent(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  actorUserId: string,
  options: { now?: Date; fetchImpl?: typeof fetch; lookup?: HostLookup } = {},
): Promise<SiemTestResult> {
  const cfg = repo.siemConfig(workspaceId);
  if (!cfg) throw new ApiError(409, "siem_not_configured", "Configure a SIEM sink before sending a test event");
  if (!cfg.enabled) throw new ApiError(409, "siem_disabled", "The SIEM sink is disabled");
  const runtime = siemRuntime(config);
  const allowed = await assertSiemDestinationAllowed(runtime, destinationOf(cfg), { lookup: options.lookup });
  const now = options.now ?? new Date();
  const raw: RawEvent = {
    id: newId("evt"),
    workspaceId,
    type: "siem.test",
    payloadJson: JSON.stringify({ actorUserId, message: "SIEM test event", workspaceId }),
    createdAt: now.toISOString(),
  };
  const event = buildSiemEvent({
    event: raw,
    sequence: 0,
    prevDigest: null,
  });
  const target = sinkTarget(repo, config, cfg, runtime.timeoutMs);
  target.addresses = allowed.addresses;
  const result = await deliverBatch(target, [event], workspaceId, options.fetchImpl);
  return { delivered: result.ok, result, event };
}

export interface SiemReplayResult {
  replayed: boolean;
  delivered: number;
  result: DeliveryResult;
}

export async function replaySiemDeadLetter(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  deadLetterId: string,
  options: { now?: Date; fetchImpl?: typeof fetch; lookup?: HostLookup } = {},
): Promise<SiemReplayResult | undefined> {
  const row: SiemDeadLetterRow | undefined = repo.siemDeadLetterById(deadLetterId);
  if (!row || row.workspaceId !== workspaceId) return undefined;
  const cfg = repo.siemConfig(workspaceId);
  if (!cfg) throw new ApiError(409, "siem_not_configured", "Configure a SIEM sink before replaying a dead letter");
  const runtime = siemRuntime(config);
  const allowed = await assertSiemDestinationAllowed(runtime, destinationOf(cfg), { lookup: options.lookup });
  let envelopes: SiemEvent[];
  try {
    const parsed: unknown = JSON.parse(row.payloadJson);
    envelopes = Array.isArray(parsed) ? (parsed as SiemEvent[]) : [];
  } catch {
    throw new ApiError(500, "siem_dead_letter_corrupt", "Stored dead-letter payload is not valid JSON");
  }
  const target = sinkTarget(repo, config, cfg, runtime.timeoutMs);
  target.addresses = allowed.addresses;
  const result = await deliverBatch(target, envelopes, workspaceId, options.fetchImpl);
  if (result.ok) {
    repo.markSiemDeadLetterReplayed(row.id, (options.now ?? new Date()).toISOString());
    return { replayed: true, delivered: envelopes.length, result };
  }
  return { replayed: false, delivered: 0, result };
}

export interface SiemScheduler {
  intervalMs: number;
  /** Clear the timer and resolve once any in-flight flush has finished. */
  stop(): Promise<void>;
}

export interface SiemSchedulerContext {
  repo: Repository;
  config: AppConfig;
}

/**
 * Periodic flush for every enabled workspace sink. `intervalMs <= 0` disables
 * the timer and returns null. Overlapping ticks are skipped, and a failed
 * workspace is logged without stopping the others.
 *
 * `stop()` clears the timer and waits for the in-flight run, so a caller that
 * closes the database right after stopping never leaves a flush racing it.
 */
export function startSiemScheduler(
  ctx: SiemSchedulerContext,
  logger: SiemLogger = stderrSiemLogger,
): SiemScheduler | null {
  const runtime = siemRuntime(ctx.config);
  if (runtime.intervalMs <= 0) return null;
  let running = false;
  let inflight: Promise<void> | null = null;
  const run = (): void => {
    if (running) return;
    running = true;
    inflight = (async () => {
      try {
        for (const cfg of ctx.repo.listEnabledSiemConfigs()) {
          try {
            const result = await flushWorkspaceSiem(ctx.repo, ctx.config, cfg.workspaceId);
            if (result.failed) {
              logger.error?.("flush failed; checkpoint held for retry", {
                workspaceId: cfg.workspaceId,
                error: result.error,
              });
            }
            if (result.gapsDetected > 0) {
              logger.error?.("event sequence gap detected; events were removed before export", {
                workspaceId: cfg.workspaceId,
                gapsDetected: result.gapsDetected,
              });
            }
          } catch (error) {
            logger.error?.("flush aborted", {
              workspaceId: cfg.workspaceId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } catch (error) {
        logger.error?.("siem scheduler run aborted", {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        running = false;
      }
    })().finally(() => {
      inflight = null;
    });
  };
  run();
  const timer = setInterval(run, runtime.intervalMs);
  timer.unref?.();
  return {
    intervalMs: runtime.intervalMs,
    async stop() {
      clearInterval(timer);
      await inflight;
    },
  };
}
