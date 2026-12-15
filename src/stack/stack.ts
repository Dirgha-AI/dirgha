/**
 * Exact-version/API stack resolution and compatibility checks.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { compareVersions, isExactVersionRange, parseVersion, satisfiesRange } from "./semver.js";
import {
  isNonEmptyString,
  isObject,
  isSha256Digest,
  validateStackManifest,
  validateStackModuleManifest,
} from "./validation.js";
import type {
  ModuleCompatibility,
  ResolvedStackModule,
  StackManifest,
  StackModuleManifest,
  StackModuleSource,
  StackResolution,
} from "./types.js";

function sourceFor(module: StackModuleManifest): StackModuleSource | undefined {
  if (isObject(module.source)) return { ...module.source };
  if (isNonEmptyString(module.sourceCommit)) return { commit: module.sourceCommit };
  return undefined;
}

function sourceCommitFor(module: StackModuleManifest): string | undefined {
  if (isObject(module.source) && isNonEmptyString(module.source.commit)) {
    return module.source.commit;
  }
  return isNonEmptyString(module.sourceCommit) ? module.sourceCommit : undefined;
}

function disabledModule(name: string, api: number): ResolvedStackModule {
  return { name, version: "none", apiVersion: api, artifact: null };
}

/**
 * Resolve desired state against the available module registry.
 *
 * A constraint version is either exact or a semver range (`^1.3.3`,
 * `~1.4.0`, `>=1.0.0 <2.0.0`, ...). Ranges resolve to the highest satisfying
 * candidate; the resolution records that exact version so the lockfile stays
 * an exact pin. Every active module must match the API, carry a valid
 * SHA-256 artifact digest and a signer identity, and satisfy any optional
 * desired-state capability, signer, digest or source-commit pin. When the
 * manifest sets `compatibility.refuseUnsigned`, an active module without an
 * artifact signature is refused by name.
 */
export function resolveStack(
  manifest: StackManifest,
  availableModules: readonly StackModuleManifest[] = [],
): StackResolution {
  const errors: string[] = [];
  const resolved: ResolvedStackModule[] = [];
  const compatibility: ModuleCompatibility[] = [];

  errors.push(...validateStackManifest(manifest));
  if (errors.length > 0) return { ok: false, resolved, compatibility, errors };

  const byName = new Map<string, StackModuleManifest[]>();
  for (const [index, module] of availableModules.entries()) {
    const moduleErrors = validateStackModuleManifest(module, `module registry[${index}]`);
    errors.push(...moduleErrors);
    if (isObject(module) && isNonEmptyString(module.name) && isNonEmptyString(module.version)) {
      // Multiple versions of one module may be present (range resolution
      // picks among them); the same name+version twice is ambiguous.
      const candidates = byName.get(module.name) ?? [];
      if (candidates.some((candidate) => candidate.version === module.version)) {
        errors.push(`duplicate available module: ${module.name}@${module.version}`);
      } else {
        candidates.push(module);
        byName.set(module.name, candidates);
      }
    }
  }

  for (const [name, constraint] of Object.entries(manifest.modules)) {
    const checks = { api: false, version: false, digest: false, signer: false };
    const moduleErrors: string[] = [];

    if (constraint.version === "none") {
      checks.api = true;
      checks.version = true;
      checks.digest = true;
      checks.signer = true;
      resolved.push(disabledModule(name, constraint.api));
      compatibility.push({ name, compatible: true, checks, errors: [] });
      continue;
    }

    const candidates = byName.get(name) ?? [];
    if (candidates.length === 0) {
      moduleErrors.push(`missing module: ${name}`);
      compatibility.push({ name, compatible: false, checks, errors: moduleErrors });
      errors.push(...moduleErrors);
      continue;
    }

    // Version selection: exact pins match by string; ranges resolve to the
    // highest satisfying candidate. On mismatch keep the first candidate so
    // the remaining checks still produce precise diagnostics.
    const exact = isExactVersionRange(constraint.version);
    let module: StackModuleManifest;
    if (exact) {
      module = candidates.find((candidate) => candidate.version === constraint.version) ?? candidates[0]!;
      checks.version = module.version === constraint.version;
      if (!checks.version) {
        moduleErrors.push(
          `module ${name} version mismatch: want ${constraint.version}, found ${module.version}`,
        );
      }
    } else {
      const satisfying = candidates.filter((candidate) =>
        satisfiesRange(candidate.version, constraint.version),
      );
      if (satisfying.length > 0) {
        module = satisfying.reduce((best, candidate) => {
          const bestParsed = parseVersion(best.version);
          const candidateParsed = parseVersion(candidate.version);
          return bestParsed && candidateParsed && compareVersions(candidateParsed, bestParsed) > 0
            ? candidate
            : best;
        });
        checks.version = true;
      } else {
        module = candidates[0]!;
        checks.version = false;
        moduleErrors.push(
          `module ${name} version ${module.version} does not satisfy range ${constraint.version}` +
            ` (available: ${candidates.map((candidate) => candidate.version).join(", ")})`,
        );
      }
    }

    checks.api = module.apiVersion === constraint.api;
    if (!checks.api) {
      moduleErrors.push(
        `module ${name} API mismatch: want ${constraint.api}, found ${module.apiVersion}`,
      );
    }

    checks.digest = isSha256Digest(module.artifact?.digest);
    if (!checks.digest) {
      moduleErrors.push(`module ${name} has no verified sha256 artifact digest`);
    } else if (constraint.digest !== undefined && module.artifact.digest !== constraint.digest) {
      checks.digest = false;
      moduleErrors.push(
        `module ${name} artifact digest mismatch: want ${constraint.digest}, found ${module.artifact.digest}`,
      );
    }

    checks.signer = isNonEmptyString(module.artifact?.signatureRef);
    if (!checks.signer) {
      moduleErrors.push(`module ${name} has no artifact signatureRef`);
    } else if (
      constraint.signatureRef !== undefined &&
      module.artifact.signatureRef !== constraint.signatureRef
    ) {
      checks.signer = false;
      moduleErrors.push(
        `module ${name} signer mismatch: want ${constraint.signatureRef}, found ${module.artifact.signatureRef}`,
      );
    }

    if (manifest.compatibility?.refuseUnsigned === true && !isNonEmptyString(module.artifact?.signature)) {
      moduleErrors.push(
        `REFUSE_UNSIGNED: module ${name} artifact is unsigned but compatibility.refuseUnsigned=true`,
      );
    }

    if (constraint.capabilities !== undefined) {
      const available = new Set(module.capabilities ?? []);
      for (const capability of constraint.capabilities) {
        if (!available.has(capability)) {
          moduleErrors.push(`module ${name} missing required capability: ${capability}`);
        }
      }
    }

    if (constraint.sourceCommit !== undefined) {
      const found = sourceCommitFor(module);
      if (found !== constraint.sourceCommit) {
        moduleErrors.push(
          `module ${name} source commit mismatch: want ${constraint.sourceCommit}, found ${found ?? "missing"}`,
        );
      }
    }

    const compatible = moduleErrors.length === 0;
    compatibility.push({ name, compatible, checks, errors: moduleErrors });
    errors.push(...moduleErrors);
    if (compatible) {
      resolved.push({
        name,
        version: module.version,
        apiVersion: module.apiVersion,
        artifact: { ...module.artifact },
        ...(sourceFor(module) ? { source: sourceFor(module) } : {}),
        ...(!exact ? { requestedVersion: constraint.version } : {}),
      });
    }
  }

  return { ok: errors.length === 0, resolved, compatibility, errors };
}

export function summarizeStack(result: StackResolution): string {
  if (!result.ok) return `STACK_INVALID: ${result.errors.join("; ")}`;
  const modules = result.resolved.map((item) => `${item.name}@${item.version}`).join(", ");
  return `STACK_OK: ${modules}`;
}
