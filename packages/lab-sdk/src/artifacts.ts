/**
 * Local, content-addressed artifact store for the Dirgha Lab SDK.
 *
 * Layout under `<root>`:
 *   index.json          deterministic LabArtifactIndex, sorted by artifact_id
 *   objects/<sha256>    raw artifact bytes
 *
 * The store never opens a network connection. Every read re-hashes the bytes
 * and fails closed on a mismatch; `verify()` audits the whole index.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  LAB_ARTIFACT_INDEX_SCHEMA,
  LAB_ARTIFACT_SCHEMA,
  validateArtifact,
  validateArtifactIndex,
  type LabArtifact,
  type LabArtifactIndex,
} from "../../lab-contracts/src/index.js";
import { LabSdkError } from "./io.js";

export interface ArtifactPutInput {
  readonly kind: string;
  readonly media_type: string;
  readonly data: string | Uint8Array;
  readonly producer?: string;
  /** ISO timestamp; defaults to the current clock. Pass a fixed value for reproducible stores. */
  readonly created_at?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ArtifactVerification {
  readonly ok: boolean;
  readonly checked: number;
  readonly schema_version: string;
  readonly errors: readonly string[];
}

export interface StoredArtifact {
  readonly artifact: LabArtifact;
  readonly data: Buffer;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function toBytes(data: string | Uint8Array): Buffer {
  return typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
}

const byArtifactId = (left: LabArtifact, right: LabArtifact): number =>
  left.artifact_id < right.artifact_id ? -1 : left.artifact_id > right.artifact_id ? 1 : 0;

export class LocalArtifactStore {
  readonly root: string;
  private readonly indexFile: string;
  private readonly objectsDir: string;

  constructor(root: string) {
    if (typeof root !== "string" || root.trim().length === 0) {
      throw new LabSdkError("INVALID_INPUT", "artifact store root must be a non-empty string");
    }
    this.root = resolve(root);
    this.indexFile = join(this.root, "index.json");
    this.objectsDir = join(this.root, "objects");
  }

  private objectPath(artifactId: string): string {
    return join(this.objectsDir, artifactId);
  }

  async index(): Promise<LabArtifactIndex> {
    try {
      const raw: unknown = JSON.parse(await readFile(this.indexFile, "utf8"));
      const errors = validateArtifactIndex(raw);
      if (errors.length > 0) throw new LabSdkError("INVALID_INDEX", `Invalid artifact index: ${errors.join("; ")}`);
      return raw as LabArtifactIndex;
    } catch (error) {
      if (error instanceof LabSdkError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { schema: LAB_ARTIFACT_INDEX_SCHEMA, artifacts: [] };
      }
      throw new LabSdkError("INVALID_INDEX", `Cannot read artifact index: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async writeIndex(index: LabArtifactIndex): Promise<void> {
    const errors = validateArtifactIndex(index);
    if (errors.length > 0) throw new LabSdkError("INVALID_INDEX", `Refusing to write invalid index: ${errors.join("; ")}`);
    await mkdir(dirname(this.indexFile), { recursive: true });
    const temp = `${this.indexFile}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(index, null, 2)}\n`, "utf8");
    await rename(temp, this.indexFile);
  }

  /** Store bytes once. Identical content is idempotent and returns the existing record. */
  async put(input: ArtifactPutInput): Promise<LabArtifact> {
    if (typeof input?.kind !== "string" || input.kind.trim().length === 0) {
      throw new LabSdkError("INVALID_INPUT", "kind must be a non-empty string");
    }
    if (typeof input.media_type !== "string" || input.media_type.trim().length === 0) {
      throw new LabSdkError("INVALID_INPUT", "media_type must be a non-empty string");
    }
    const bytes = toBytes(input.data);
    const digest = sha256(bytes);
    const index = await this.index();
    const existing = index.artifacts.find((artifact) => artifact.artifact_id === digest);
    if (existing !== undefined) return existing;
    const artifact: LabArtifact = {
      schema: LAB_ARTIFACT_SCHEMA,
      artifact_id: digest,
      kind: input.kind,
      media_type: input.media_type,
      sha256: digest,
      bytes: bytes.byteLength,
      created_at: input.created_at ?? new Date().toISOString(),
      producer: input.producer ?? "dirgha-lab-sdk",
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    };
    const errors = validateArtifact(artifact);
    if (errors.length > 0) throw new LabSdkError("INVALID_INPUT", `Invalid artifact: ${errors.join("; ")}`);
    await mkdir(this.objectsDir, { recursive: true });
    const target = this.objectPath(digest);
    const temp = `${target}.${process.pid}.tmp`;
    await writeFile(temp, bytes);
    await rename(temp, target);
    await this.writeIndex({
      schema: LAB_ARTIFACT_INDEX_SCHEMA,
      artifacts: [...index.artifacts, artifact].sort(byArtifactId),
    });
    return artifact;
  }

  async has(artifactId: string): Promise<boolean> {
    const index = await this.index();
    return index.artifacts.some((artifact) => artifact.artifact_id === artifactId);
  }

  async list(): Promise<readonly LabArtifact[]> {
    return (await this.index()).artifacts;
  }

  /** Read one artifact, re-hashing the stored bytes before returning them. */
  async get(artifactId: string): Promise<StoredArtifact> {
    const index = await this.index();
    const artifact = index.artifacts.find((candidate) => candidate.artifact_id === artifactId);
    if (artifact === undefined) throw new LabSdkError("NOT_FOUND", `Unknown artifact: ${artifactId}`);
    let data: Buffer;
    try {
      data = await readFile(this.objectPath(artifactId));
    } catch (error) {
      throw new LabSdkError("NOT_FOUND", `Cannot read artifact ${artifactId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const digest = sha256(data);
    if (digest !== artifact.sha256 || data.byteLength !== artifact.bytes) {
      throw new LabSdkError("TAMPERED", `Artifact ${artifactId} does not match its recorded sha256/bytes`);
    }
    return { artifact, data };
  }

  /** Audit every indexed artifact against the bytes on disk. */
  async verify(): Promise<ArtifactVerification> {
    const errors: string[] = [];
    let index: LabArtifactIndex;
    try {
      index = await this.index();
    } catch (error) {
      return {
        ok: false,
        checked: 0,
        schema_version: LAB_ARTIFACT_INDEX_SCHEMA,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }
    for (const artifact of index.artifacts) {
      try {
        await this.get(artifact.artifact_id);
      } catch (error) {
        errors.push(`${artifact.artifact_id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ok: errors.length === 0, checked: index.artifacts.length, schema_version: LAB_ARTIFACT_INDEX_SCHEMA, errors };
  }
}
