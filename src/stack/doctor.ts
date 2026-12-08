/**
 * Stack compatibility and declared-health diagnostics.
 *
 * Doctor reports module-provided health metadata only. It does not start a
 * module or claim that a service is running.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { resolveStack } from "./stack.js";
import { isObject } from "./validation.js";
import type {
  StackDoctorReport,
  StackManifest,
  StackModuleHealth,
  StackModuleManifest,
} from "./types.js";

export function doctorStack(
  manifest: StackManifest,
  availableModules: readonly StackModuleManifest[],
): StackDoctorReport {
  const resolution = resolveStack(manifest, availableModules);
  const byName = new Map(availableModules.map((module) => [module.name, module]));
  const constraints = isObject(manifest.modules) ? manifest.modules : {};
  const health: StackModuleHealth[] = Object.entries(constraints).map(([name, constraint]) => {
    if (constraint.version === "none") return { name, status: "disabled" };

    const module = byName.get(name);
    if (!module?.health) {
      return {
        name,
        status: "unknown",
        message: module ? "health metadata not reported" : "module unavailable",
      };
    }
    return {
      name,
      status: module.health.healthy ? "healthy" : "unhealthy",
      ...(module.health.message ? { message: module.health.message } : {}),
      ...(module.health.details ? { details: module.health.details } : {}),
    };
  });

  const warnings = health
    .filter((entry) => entry.status === "unknown")
    .map((entry) => `${entry.name}: ${entry.message ?? "health unknown"}`);
  for (const [name, constraint] of Object.entries(constraints)) {
    if (constraint.version === "none") continue;
    const module = byName.get(name);
    if (module && !module.artifact.path) warnings.push(`${name}: artifact.path not declared; verify/up will refuse`);
    if (module && !module.artifact.signature) warnings.push(`${name}: artifact.signature not declared; verify/up will refuse`);
  }
  const unhealthy = health.some((entry) => entry.status === "unhealthy");

  return {
    ok: resolution.ok && !unhealthy,
    stack: manifest.stack,
    profile: manifest.profile,
    lifecycle: "not-started",
    compatibility: resolution.compatibility,
    health,
    errors: resolution.errors,
    warnings,
    policy: { ...manifest.policy },
    evidence: { ...manifest.evidence },
    controlPlane: { ...manifest.controlPlane },
  };
}
