/**
 * Stack lockfile creation and verification.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { resolveStack } from "./stack.js";
import { verifyLockfileSignature } from "./signing.js";
import {
  cloneResolvedModule,
  isNonEmptyString,
  isObject,
  validateStackLockfile,
  validateStackModuleManifest,
} from "./validation.js";
import type {
  CreateLockfileOptions,
  ResolvedStackModule,
  StackLockfile,
  StackLockVerification,
  StackLockVerificationOptions,
  StackManifest,
  StackModuleManifest,
} from "./types.js";

/** Create an exact lockfile, or throw when the desired stack is incompatible. */
export function createLockfile(
  manifest: StackManifest,
  availableModules: readonly StackModuleManifest[],
  options: CreateLockfileOptions = {},
): StackLockfile {
  const result = resolveStack(manifest, availableModules);
  if (!result.ok) {
    throw new Error(`cannot lock invalid stack: ${result.errors.join("; ")}`);
  }

  return {
    schema: "dirgha.stack-lock/1",
    stack: "dirgha/1",
    profile: manifest.profile,
    createdAt: options.createdAt ?? new Date().toISOString(),
    modules: result.resolved.map(cloneResolvedModule),
    policy: { ...manifest.policy },
    evidence: { ...manifest.evidence },
    controlPlane: { ...manifest.controlPlane },
    ...(manifest.compatibility ? { compatibility: { ...manifest.compatibility } } : {}),
    ...(manifest.services ? { services: structuredClone(manifest.services) } : {}),
  };
}

function sourceCommitFor(module: StackModuleManifest): string | undefined {
  if (isObject(module.source) && isNonEmptyString(module.source.commit)) {
    return module.source.commit;
  }
  return isNonEmptyString(module.sourceCommit) ? module.sourceCommit : undefined;
}

function lockedSourceCommit(module: ResolvedStackModule): string | undefined {
  return isObject(module.source) && isNonEmptyString(module.source.commit)
    ? module.source.commit
    : undefined;
}

/**
 * Compare a lockfile with the module registry now available. Any substitution
 * of version, API, artifact digest, signer or pinned source commit fails closed.
 *
 * `options.publicKeyPem` turns on cryptographic verification of the lock's own
 * signature; `options.requireSignature` refuses an unsigned lock. A lock
 * carrying `compatibility.refuseUnsigned=true` (copied from the manifest at
 * creation) is refused by name when unsigned, even without options. Without
 * options and without that flag the behaviour is unchanged.
 */
export function verifyLockfile(
  lock: StackLockfile,
  availableModules: readonly StackModuleManifest[],
  options: StackLockVerificationOptions = {},
): StackLockVerification {
  const errors: string[] = [...validateStackLockfile(lock)];
  if (errors.length > 0) return { ok: false, verified: [], errors };

  if (options.requireSignature && !isObject(lock.signature)) {
    errors.push("stack lock is unsigned but the stack requires a signature");
  }
  if (lock.compatibility?.refuseUnsigned === true && !isObject(lock.signature)) {
    errors.push(
      "REFUSE_UNSIGNED: stack lock is unsigned but compatibility.refuseUnsigned=true",
    );
  }
  if (options.publicKeyPem) {
    const signatureCheck = verifyLockfileSignature(lock, options.publicKeyPem);
    errors.push(...signatureCheck.errors);
  }

  const byName = new Map<string, StackModuleManifest[]>();
  for (const [index, module] of availableModules.entries()) {
    const moduleErrors = validateStackModuleManifest(module, `module registry[${index}]`);
    errors.push(...moduleErrors);
    if (isObject(module) && isNonEmptyString(module.name) && isNonEmptyString(module.version)) {
      const candidates = byName.get(module.name) ?? [];
      if (candidates.some((candidate) => candidate.version === module.version)) {
        errors.push(`duplicate available module: ${module.name}@${module.version}`);
      } else {
        candidates.push(module);
        byName.set(module.name, candidates);
      }
    }
  }

  for (const locked of lock.modules) {
    if (locked.version === "none") continue;

    const candidates = byName.get(locked.name) ?? [];
    if (candidates.length === 0) {
      errors.push(`missing module: ${locked.name}`);
      continue;
    }
    const module = candidates.find((candidate) => candidate.version === locked.version);
    if (!module) {
      errors.push(
        `version mismatch for ${locked.name}: lock ${locked.version}, found ${candidates
          .map((candidate) => candidate.version)
          .join(", ")}`,
      );
      continue;
    }
    if (module.apiVersion !== locked.apiVersion) {
      errors.push(
        `API mismatch for ${locked.name}: lock ${locked.apiVersion}, found ${module.apiVersion}`,
      );
    }
    if (module.artifact?.digest !== locked.artifact?.digest) {
      errors.push(`artifact digest mismatch for ${locked.name}`);
    }
    if (module.artifact?.signatureRef !== locked.artifact?.signatureRef) {
      errors.push(`signature identity mismatch for ${locked.name}`);
    }
    if ((module.artifact?.path ?? null) !== (locked.artifact?.path ?? null)) {
      errors.push(`artifact path mismatch for ${locked.name}`);
    }
    if ((module.artifact?.signature ?? null) !== (locked.artifact?.signature ?? null)) {
      errors.push(`artifact signature mismatch for ${locked.name}`);
    }

    const lockedCommit = lockedSourceCommit(locked);
    if (lockedCommit !== undefined) {
      const foundCommit = sourceCommitFor(module);
      if (foundCommit !== lockedCommit) {
        errors.push(
          `source commit mismatch for ${locked.name}: lock ${lockedCommit}, found ${foundCommit ?? "missing"}`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    verified: errors.length === 0 ? lock.modules.map(cloneResolvedModule) : [],
    errors,
  };
}
