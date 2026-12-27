/**
 * SIEM exporter: drains the workspace event stream to the configured sink
 * with a replay-safe checkpoint.
 *
 * The checkpoint is the `rowid` of the last acknowledged event plus the
 * sequence number and chain digest of the last exported envelope. A batch is
 * built deterministically from that position, so a retry after an outage
 * re-sends the exact same event ids, sequences and digests — a receiver can
 * deduplicate on `id`/`sequence` and reconstruct the chain without gaps.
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
    host: cfg.host,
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
  skipped?: "not_configured" | "disabled";
  checkpoint: {
    lastRowid: number;
    lastSequence: number;
    lastEventId: string | null;
    lastDigest: string | null;
  };
}

export interface FlushOptions {
  now?: Date;
  fetchImpl?: typeof fetch;
  maxBatches?: number;
}

function emptyResult(workspaceId: string, repo: Repository, skipped?: "not_configured" | "disabled"): SiemFlushResult {
  const checkpoint = repo.siemCheckpoint(workspaceId);
  return {
    workspaceId,
    delivered: 0,
    batches: 0,
    deadLettered: 0,
    pending: repo.countEventsAfterRowid(workspaceId, checkpoint.lastRowid),
    failed: false,
    error: null,
    ...(skipped ? { skipped } : {}),
    checkpoint: {
      lastRowid: checkpoint.lastRowid,
      lastSequence: checkpoint.lastSequence,
      lastEventId: checkpoint.lastEventId,
      lastDigest: checkpoint.lastDigest,
    },
  };
}

export async function flushWorkspaceSiem(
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
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxBatches = Math.max(1, options.maxBatches ?? runtime.maxBatchesPerRun);
  const batchSize = Math.max(1, cfg.batchSize || runtime.batchSize);
  const target = sinkTarget(repo, config, cfg, runtime.timeoutMs);

  let checkpoint = repo.siemCheckpoint(workspaceId);
  let delivered = 0;
  let batches = 0;
  let deadLettered = 0;
  let failed = false;
  let error: string | null = null;

  for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
    const rows = repo.listEventsAfterRowid(workspaceId, checkpoint.lastRowid, batchSize);
    if (rows.length === 0) break;

    const envelopes: SiemEvent[] = [];
    let prevDigest = checkpoint.lastDigest;
    let sequence = checkpoint.lastSequence;
    for (const row of rows) {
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
        lastRowid: lastRow.rowid,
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
        lastRowid: lastRow.rowid,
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
    pending: repo.countEventsAfterRowid(workspaceId, checkpoint.lastRowid),
    failed,
    error,
    checkpoint: {
      lastRowid: checkpoint.lastRowid,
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

/** Send one synthetic `siem.test` event through the configured sink without touching the checkpoint. */
export async function sendSiemTestEvent(
  repo: Repository,
  config: AppConfig,
  workspaceId: string,
  actorUserId: string,
  options: { now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<SiemTestResult> {
  const cfg = repo.siemConfig(workspaceId);
  if (!cfg) throw new ApiError(409, "siem_not_configured", "Configure a SIEM sink before sending a test event");
  if (!cfg.enabled) throw new ApiError(409, "siem_disabled", "The SIEM sink is disabled");
  const runtime = siemRuntime(config);
  const now = options.now ?? new Date();
  const checkpoint = repo.siemCheckpoint(workspaceId);
  const raw: RawEvent = {
    id: newId("evt"),
    workspaceId,
    type: "siem.test",
    payloadJson: JSON.stringify({ actorUserId, message: "SIEM test event", workspaceId }),
    createdAt: now.toISOString(),
  };
  const event = buildSiemEvent({
    event: raw,
    sequence: checkpoint.lastSequence,
    prevDigest: checkpoint.lastDigest,
  });
  const target = sinkTarget(repo, config, cfg, runtime.timeoutMs);
  const result = await deliverBatch(target, [event], workspaceId, options.fetchImpl ?? fetch);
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
  options: { now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<SiemReplayResult | undefined> {
  const row: SiemDeadLetterRow | undefined = repo.siemDeadLetterById(deadLetterId);
  if (!row || row.workspaceId !== workspaceId) return undefined;
  const cfg = repo.siemConfig(workspaceId);
  if (!cfg) throw new ApiError(409, "siem_not_configured", "Configure a SIEM sink before replaying a dead letter");
  const runtime = siemRuntime(config);
  let envelopes: SiemEvent[];
  try {
    const parsed: unknown = JSON.parse(row.payloadJson);
    envelopes = Array.isArray(parsed) ? (parsed as SiemEvent[]) : [];
  } catch {
    throw new ApiError(500, "siem_dead_letter_corrupt", "Stored dead-letter payload is not valid JSON");
  }
  const target = sinkTarget(repo, config, cfg, runtime.timeoutMs);
  const result = await deliverBatch(target, envelopes, workspaceId, options.fetchImpl ?? fetch);
  if (result.ok) {
    repo.markSiemDeadLetterReplayed(row.id, (options.now ?? new Date()).toISOString());
    return { replayed: true, delivered: envelopes.length, result };
  }
  return { replayed: false, delivered: 0, result };
}

export interface SiemScheduler {
  intervalMs: number;
  stop(): void;
}

export interface SiemSchedulerContext {
  repo: Repository;
  config: AppConfig;
}

/**
 * Periodic flush for every enabled workspace sink. `intervalMs <= 0` disables
 * the timer and returns null. Overlapping ticks are skipped, and a failed
 * workspace is logged without stopping the others.
 */
export function startSiemScheduler(
  ctx: SiemSchedulerContext,
  logger: SiemLogger = stderrSiemLogger,
): SiemScheduler | null {
  const runtime = siemRuntime(ctx.config);
  if (runtime.intervalMs <= 0) return null;
  let running = false;
  const run = (): void => {
    if (running) return;
    running = true;
    void (async () => {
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
          } catch (error) {
            logger.error?.("flush aborted", {
              workspaceId: cfg.workspaceId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } finally {
        running = false;
      }
    })();
  };
  run();
  const timer = setInterval(run, runtime.intervalMs);
  timer.unref?.();
  return {
    intervalMs: runtime.intervalMs,
    stop() {
      clearInterval(timer);
    },
  };
}
