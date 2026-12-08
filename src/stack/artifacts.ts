/**
 * Cryptographic verification for stack module artifacts.
 *
 * A module is trusted only when the exact bytes referenced by its registry
 * match the locked SHA-256 digest and carry a valid Ed25519 signature under the
 * key bound to the locked signer reference. Paths are confined to the module
 * registry directory.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { sha256Hex } from "../safety/lokahi-crypto.js";
import type { StackLockfile, StackModuleManifest } from "./types.js";

const SIGNATURE_RE = /^[A-Za-z0-9_-]{86}$/;

export type ArtifactKey = string | KeyObject;
export type ArtifactKeyring = Readonly<Record<string, ArtifactKey>>;

export interface StackArtifactMetadata {
  readonly digest: string;
  readonly signatureRef: string;
  readonly signature: string;
}

export interface VerifiedStackArtifact {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
  readonly signatureRef: string;
}

export interface StackArtifactVerification {
  readonly ok: boolean;
  readonly verified: readonly VerifiedStackArtifact[];
  readonly errors: readonly string[];
}

export interface StackArtifactVerificationOptions {
  readonly registryDir: string;
  readonly keys: ArtifactKeyring;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeSignature(value: string): Buffer | null {
  if (!SIGNATURE_RE.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== 64 || bytes.toString("base64url") !== value) return null;
  return bytes;
}

function publicKeyFor(key: ArtifactKey): KeyObject {
  const publicKey = createPublicKey(key);
  if (publicKey.asymmetricKeyType !== "ed25519") {
    throw new Error("artifact verification keys must be Ed25519");
  }
  return publicKey;
}

async function confinedArtifactPath(registryDir: string, artifactPath: string): Promise<string | null> {
  if (isAbsolute(artifactPath)) return null;
  const root = resolve(registryDir);
  const full = resolve(root, artifactPath);
  const rel = relative(root, full);
  if (rel.length === 0 || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  try {
    const [realRoot, realFull] = await Promise.all([realpath(root), realpath(full)]);
    const realRel = relative(realRoot, realFull);
    if (realRel.length === 0 || realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) return null;
    return realFull;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return full;
    return null;
  }
}

/** Sign exact artifact bytes and return metadata for a module registry entry. */
export function signStackArtifact(
  bytes: Uint8Array,
  privateKey: ArtifactKey,
  keyId: string,
): StackArtifactMetadata {
  if (typeof keyId !== "string" || keyId.trim().length === 0) {
    throw new Error("artifact key id must be a non-empty string");
  }
  const keyObject = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  if (keyObject.asymmetricKeyType !== "ed25519") {
    throw new Error("artifact signing keys must be Ed25519");
  }
  const signature = cryptoSign(null, Buffer.from(bytes), keyObject).toString("base64url");
  return {
    digest: `sha256:${sha256Hex(bytes)}`,
    signatureRef: keyId,
    signature,
  };
}

/** Verify every active locked module against registry bytes and trusted keys. */
export async function verifyStackArtifacts(
  lock: StackLockfile,
  availableModules: readonly StackModuleManifest[],
  options: StackArtifactVerificationOptions,
): Promise<StackArtifactVerification> {
  const errors: string[] = [];
  const verified: VerifiedStackArtifact[] = [];
  const byName = new Map<string, StackModuleManifest>();
  for (const module of availableModules) {
    if (byName.has(module.name)) errors.push(`duplicate available module: ${module.name}`);
    else byName.set(module.name, module);
  }

  for (const locked of lock.modules) {
    if (locked.version === "none") continue;
    const module = byName.get(locked.name);
    if (!module) {
      errors.push(`missing module: ${locked.name}`);
      continue;
    }
    const artifact = locked.artifact;
    if (!artifact) {
      errors.push(`module ${locked.name} has no locked artifact`);
      continue;
    }
    if (
      module.artifact.digest !== artifact.digest ||
      module.artifact.signatureRef !== artifact.signatureRef ||
      (module.artifact.path ?? null) !== (artifact.path ?? null) ||
      (module.artifact.signature ?? null) !== (artifact.signature ?? null)
    ) {
      errors.push(`module ${locked.name} artifact differs from the lockfile`);
      continue;
    }
    if (!artifact.path || !artifact.signature) {
      errors.push(`module ${locked.name} must declare artifact.path and artifact.signature`);
      continue;
    }
    const key = Object.hasOwn(options.keys, artifact.signatureRef)
      ? options.keys[artifact.signatureRef]
      : undefined;
    if (!key) {
      errors.push(`module ${locked.name} has no trusted key for signer ${artifact.signatureRef}`);
      continue;
    }
    const artifactPath = await confinedArtifactPath(options.registryDir, artifact.path);
    if (!artifactPath) {
      errors.push(`module ${locked.name} artifact path escapes the registry directory`);
      continue;
    }

    let bytes: Buffer;
    try {
      bytes = await readFile(artifactPath);
    } catch (error) {
      errors.push(`module ${locked.name} artifact could not be read: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const moduleErrors: string[] = [];
    const actualDigest = `sha256:${sha256Hex(bytes)}`;
    if (actualDigest !== artifact.digest) {
      moduleErrors.push(`digest mismatch: lock ${artifact.digest}, found ${actualDigest}`);
    }
    const signature = decodeSignature(artifact.signature);
    if (!signature) {
      moduleErrors.push("signature encoding invalid");
    } else {
      try {
        if (!cryptoVerify(null, bytes, publicKeyFor(key), signature)) {
          moduleErrors.push("signature verification failed");
        }
      } catch (error) {
        moduleErrors.push(`signature verification failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (moduleErrors.length > 0) {
      errors.push(...moduleErrors.map((message) => `module ${locked.name} ${message}`));
      continue;
    }
    verified.push({
      name: locked.name,
      version: locked.version,
      digest: artifact.digest,
      signatureRef: artifact.signatureRef,
    });
  }

  return { ok: errors.length === 0, verified, errors };
}

/** Load a JSON keyring whose values are inline PEM public keys or key-file paths. */
export async function loadArtifactKeyring(path: string): Promise<Record<string, string>> {
  const document: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!isRecord(document)) throw new Error("artifact keyring must be a JSON object");
  const keys: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [signatureRef, value] of Object.entries(document)) {
    if (signatureRef.trim().length === 0 || typeof value !== "string" || value.trim().length === 0) {
      throw new Error("artifact keyring must map non-empty signer references to public keys");
    }
    keys[signatureRef] = value.includes("-----BEGIN PUBLIC KEY-----")
      ? value
      : await readFile(resolve(dirname(path), value), "utf8");
  }
  return keys;
}

/** Load one PEM key for the single-key CLI form. */
export async function loadArtifactKey(path: string): Promise<string> {
  return readFile(path, "utf8");
}
