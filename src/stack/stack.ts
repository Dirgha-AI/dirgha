/**
 * Exact-version/API stack resolution and compatibility checks.
 *
 * Licensed under the Apache License, Version 2.0.
 */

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
 * Every active module must match the exact version and API, carry a valid
 * SHA-256 artifact digest and a signer identity, and satisfy any optional
 * desired-state capability, signer, digest or source-commit pin.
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

  const byName = new Map<string, StackModuleManifest>();
  for (const [index, module] of availableModules.entries()) {
    const moduleErrors = validateStackModuleManifest(module, `module registry[${index}]`);
    errors.push(...moduleErrors);
    if (isObject(module) && isNonEmptyString(module.name)) {
      if (byName.has(module.name)) {
        errors.push(`duplicate available module: ${module.name}`);
      } else {
        // Keep a named module visible for precise compatibility diagnostics.
        // Its validation errors already make the overall resolution fail.
        byName.set(module.name, module);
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

    const module = byName.get(name);
    if (!module) {
      moduleErrors.push(`missing module: ${name}`);
      compatibility.push({ name, compatible: false, checks, errors: moduleErrors });
      errors.push(...moduleErrors);
      continue;
    }

    checks.api = module.apiVersion === constraint.api;
    if (!checks.api) {
      moduleErrors.push(
        `module ${name} API mismatch: want ${constraint.api}, found ${module.apiVersion}`,
      );
    }

    checks.version = module.version === constraint.version;
    if (!checks.version) {
      moduleErrors.push(
        `module ${name} version mismatch: want ${constraint.version}, found ${module.version}`,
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
