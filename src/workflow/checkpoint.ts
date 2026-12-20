/**
 * Versioned checkpoint envelope with checksum integrity and v1 migration (MO1).
 *
 * Wire format (current, v2):
 *   {
 *     "schema": "dirgha.checkpoint",
 *     "version": 2,
 *     "checksum": "sha256:<hex>",
 *     "payload": <JSON value>
 *   }
 *
 * The checksum covers the RFC 8785 canonical JSON of
 * `{ schema, version, payload }`, so editing the payload, schema or version
 * invalidates it. v1 envelopes (`{ schema, version: 1, payload }`) carry no
 * checksum and are migrated in memory on read. A legacy flat session
 * checkpoint (no schema/version wrapper) is accepted as v1 only when the
 * caller opts in via `acceptLegacyPayload`. Unknown or newer versions fail
 * closed with `UnsupportedCheckpointVersionError`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { canonicalizeJcs, sha256Hex } from "../evidence/canonical.js";
import {
  CheckpointFormatError,
  CheckpointIntegrityError,
  UnsupportedCheckpointVersionError,
} from "./errors.js";
import { isPlainObject } from "./schema.js";

export const CHECKPOINT_ENVELOPE_SCHEMA = "dirgha.checkpoint" as const;
export const CHECKPOINT_SCHEMA_VERSION = 2 as const;
export const SUPPORTED_CHECKPOINT_VERSIONS: readonly number[] = [1, 2];

export interface CheckpointEnvelope<T = unknown> {
  schema: typeof CHECKPOINT_ENVELOPE_SCHEMA;
  version: typeof CHECKPOINT_SCHEMA_VERSION;
  checksum: string;
  payload: T;
}

export interface CheckpointEnvelopeV1<T = unknown> {
  schema: typeof CHECKPOINT_ENVELOPE_SCHEMA;
  version: 1;
  payload: T;
}

export interface DecodeCheckpointOptions {
  /**
   * Treat a flat object with no schema/version wrapper as a legacy v1
   * payload. Used by the session checkpoint tool for pre-envelope files.
   */
  acceptLegacyPayload?: boolean;
}

export interface DecodedCheckpoint<T = unknown> {
  payload: T;
  envelope: CheckpointEnvelope<T>;
  migrated: boolean;
  fromVersion: number;
}

const CHECKSUM_RE = /^sha256:[a-f0-9]{64}$/;

function checksumMaterial(
  schema: string,
  version: number,
  payload: unknown,
): string {
  try {
    return canonicalizeJcs({ schema, version, payload });
  } catch (error) {
    throw new CheckpointFormatError(
      `checkpoint payload is not canonical JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Deterministic SHA-256 checksum over `{schema, version, payload}`. */
export function computeCheckpointChecksum(
  schema: string,
  version: number,
  payload: unknown,
): string {
  return `sha256:${sha256Hex(checksumMaterial(schema, version, payload))}`;
}

/** Wrap a payload in the current v2 envelope with a fresh checksum. */
export function createCheckpointEnvelope<T>(payload: T): CheckpointEnvelope<T> {
  if (payload === undefined) {
    throw new CheckpointFormatError("checkpoint payload is required");
  }
  return {
    schema: CHECKPOINT_ENVELOPE_SCHEMA,
    version: CHECKPOINT_SCHEMA_VERSION,
    checksum: computeCheckpointChecksum(
      CHECKPOINT_ENVELOPE_SCHEMA,
      CHECKPOINT_SCHEMA_VERSION,
      payload,
    ),
    payload,
  };
}

/** Migrate a v1 payload to the current v2 envelope (checksum added). */
export function migrateCheckpointV1<T>(payload: T): CheckpointEnvelope<T> {
  return createCheckpointEnvelope(payload);
}

/** Serialize a checkpoint envelope deterministically for disk/storage. */
export function serializeCheckpointEnvelope<T>(envelope: CheckpointEnvelope<T>): string {
  return JSON.stringify(envelope, null, 2);
}

function parseRaw(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new CheckpointFormatError(
        `checkpoint is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new CheckpointFormatError("checkpoint must be a JSON object");
    }
    return parsed;
  }
  if (!isPlainObject(raw)) {
    throw new CheckpointFormatError("checkpoint must be an object or JSON string");
  }
  return raw;
}

function decodeV2<T>(record: Record<string, unknown>): CheckpointEnvelope<T> {
  const checksum = record.checksum;
  if (typeof checksum !== "string" || !CHECKSUM_RE.test(checksum)) {
    throw new CheckpointIntegrityError("checkpoint checksum is missing or malformed");
  }
  const payload = record.payload;
  if (payload === undefined) {
    throw new CheckpointFormatError("checkpoint payload is required");
  }
  const expected = computeCheckpointChecksum(
    CHECKPOINT_ENVELOPE_SCHEMA,
    CHECKPOINT_SCHEMA_VERSION,
    payload,
  );
  if (checksum !== expected) {
    throw new CheckpointIntegrityError("checkpoint checksum mismatch");
  }
  return {
    schema: CHECKPOINT_ENVELOPE_SCHEMA,
    version: CHECKPOINT_SCHEMA_VERSION,
    checksum,
    payload: payload as T,
  };
}

/**
 * Decode, verify and (when needed) migrate a checkpoint envelope. Throws
 * named fail-closed errors: CheckpointFormatError, CheckpointIntegrityError
 * or UnsupportedCheckpointVersionError.
 */
export function decodeCheckpointEnvelope<T = unknown>(
  raw: unknown,
  options: DecodeCheckpointOptions = {},
): DecodedCheckpoint<T> {
  const record = parseRaw(raw);

  if (!("schema" in record) && !("version" in record)) {
    if (!options.acceptLegacyPayload) {
      throw new CheckpointFormatError(
        "checkpoint envelope is missing schema and version fields",
      );
    }
    const payload = record as T;
    return {
      payload,
      envelope: createCheckpointEnvelope(payload),
      migrated: true,
      fromVersion: 1,
    };
  }

  if (record.schema !== CHECKPOINT_ENVELOPE_SCHEMA) {
    throw new CheckpointFormatError(
      `unsupported checkpoint schema: ${String(record.schema)}`,
    );
  }
  if (typeof record.version !== "number" || !Number.isInteger(record.version)) {
    throw new CheckpointFormatError("checkpoint version must be an integer");
  }
  if (record.version === 1) {
    if (!("payload" in record) || record.payload === undefined) {
      throw new CheckpointFormatError("checkpoint payload is required");
    }
    const payload = record.payload as T;
    return {
      payload,
      envelope: migrateCheckpointV1(payload),
      migrated: true,
      fromVersion: 1,
    };
  }
  if (record.version !== CHECKPOINT_SCHEMA_VERSION) {
    throw new UnsupportedCheckpointVersionError(
      record.version,
      SUPPORTED_CHECKPOINT_VERSIONS,
    );
  }
  const envelope = decodeV2<T>(record);
  return {
    payload: envelope.payload,
    envelope,
    migrated: false,
    fromVersion: CHECKPOINT_SCHEMA_VERSION,
  };
}

/** Convenience: decode and return just the payload. */
export function readCheckpointPayload<T = unknown>(
  raw: unknown,
  options: DecodeCheckpointOptions = {},
): T {
  return decodeCheckpointEnvelope<T>(raw, options).payload;
}
