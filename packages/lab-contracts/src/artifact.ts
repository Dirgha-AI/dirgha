/**
 * Versioned artifact contracts for local Dirgha Lab stores.
 *
 * An artifact is a content-addressed record: `artifact_id` and `sha256` are
 * the lowercase SHA-256 of the stored bytes and `bytes` is their length. The
 * validators are structural only; they do not re-hash content (the store that
 * writes the bytes does that) and they are not a safety certification.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const LAB_ARTIFACT_SCHEMA = "dirgha.lab.artifact/1" as const;
export const LAB_ARTIFACT_INDEX_SCHEMA = "dirgha.lab.artifact-index/1" as const;

export interface LabArtifact {
  readonly schema: typeof LAB_ARTIFACT_SCHEMA;
  /** Lowercase SHA-256 hex of the stored bytes; also the store key. */
  readonly artifact_id: string;
  readonly kind: string;
  readonly media_type: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly created_at: string;
  readonly producer: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LabArtifactIndex {
  readonly schema: typeof LAB_ARTIFACT_INDEX_SCHEMA;
  /** Sorted by artifact_id so the index file is deterministic. */
  readonly artifacts: readonly LabArtifact[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isTimestamp(value: unknown): value is string {
  return isNonEmptyString(value) && !Number.isNaN(Date.parse(value));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** Return the declared contract version, or null when the value has none. */
export function artifactSchemaVersion(value: unknown): string | null {
  return isRecord(value) && typeof value.schema === "string" ? value.schema : null;
}

export function validateArtifact(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["artifact must be an object"];
  if (raw.schema !== LAB_ARTIFACT_SCHEMA) errors.push(`schema must be ${LAB_ARTIFACT_SCHEMA}`);
  if (!isSha256(raw.artifact_id)) errors.push("artifact_id must be lowercase sha256 hex");
  if (!isNonEmptyString(raw.kind)) errors.push("kind must be a non-empty string");
  if (!isNonEmptyString(raw.media_type)) errors.push("media_type must be a non-empty string");
  if (!isSha256(raw.sha256)) errors.push("sha256 must be lowercase sha256 hex");
  if (raw.artifact_id !== undefined && raw.sha256 !== undefined && raw.artifact_id !== raw.sha256) {
    errors.push("artifact_id must equal sha256");
  }
  if (!isNonNegativeInteger(raw.bytes)) errors.push("bytes must be a non-negative integer");
  if (!isTimestamp(raw.created_at)) errors.push("created_at must be an ISO timestamp");
  if (!isNonEmptyString(raw.producer)) errors.push("producer must be a non-empty string");
  if (raw.metadata !== undefined && !isRecord(raw.metadata)) errors.push("metadata must be an object");
  return errors;
}

export function validateArtifactIndex(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["artifact index must be an object"];
  if (raw.schema !== LAB_ARTIFACT_INDEX_SCHEMA) errors.push(`schema must be ${LAB_ARTIFACT_INDEX_SCHEMA}`);
  if (!Array.isArray(raw.artifacts)) {
    errors.push("artifacts must be an array");
    return errors;
  }
  const seen = new Set<string>();
  raw.artifacts.forEach((artifact, index) => {
    const path = `artifacts[${index}]`;
    for (const error of validateArtifact(artifact)) errors.push(`${path}: ${error}`);
    if (isRecord(artifact) && typeof artifact.artifact_id === "string") {
      if (seen.has(artifact.artifact_id)) errors.push(`${path}.artifact_id must be unique`);
      seen.add(artifact.artifact_id);
    }
  });
  const ids = raw.artifacts
    .filter((artifact): artifact is LabArtifact => isRecord(artifact) && typeof artifact.artifact_id === "string")
    .map((artifact) => artifact.artifact_id);
  const sorted = [...ids].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  if (ids.some((id, index) => id !== sorted[index])) errors.push("artifacts must be sorted by artifact_id");
  return errors;
}
