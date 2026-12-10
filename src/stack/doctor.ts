/**
 * Stack compatibility and declared-health diagnostics.
 *
 * `doctorStack` reports module-provided health metadata only. It does not
 * start a module or claim that a service is running.
 *
 * `doctorStackStrict` additionally gates on what `stack up` would refuse:
 * resolution (missing/incompatible modules), artifact content digests
 * recomputed from registry bytes, Ed25519 signatures when trusted keys are
 * supplied (or `compatibility.refuseUnsigned` demands them), lock drift,
 * stale policy, and control-plane reachability. Every failure is a named
 * check so `doctor --strict` exit codes say which artifact or module broke.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { verifyArtifactContents, verifyStackArtifacts, type ArtifactKeyring } from "./artifacts.js";
import { createLockfile, verifyLockfile } from "./lockfile.js";
import { resolveStack } from "./stack.js";
import { checkStackServiceHealth } from "./supervisor.js";
import { isNonEmptyString, isObject } from "./validation.js";
import type {
  StackDoctorCheck,
  StackDoctorReport,
  StackLockfile,
  StackManifest,
  StackModuleHealth,
  StackModuleManifest,
  StackStrictDoctorReport,
} from "./types.js";

function declaredHealth(
  manifest: StackManifest,
  availableModules: readonly StackModuleManifest[],
): StackModuleHealth[] {
  const byName = new Map<string, StackModuleManifest[]>();
  for (const module of availableModules) {
    const candidates = byName.get(module.name) ?? [];
    candidates.push(module);
    byName.set(module.name, candidates);
  }
  const constraints = isObject(manifest.modules) ? manifest.modules : {};
  return Object.entries(constraints).map(([name, constraint]) => {
    if (constraint.version === "none") return { name, status: "disabled" };

    const candidates = byName.get(name) ?? [];
    const module = candidates[0];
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
}

export function doctorStack(
  manifest: StackManifest,
  availableModules: readonly StackModuleManifest[],
): StackDoctorReport {
  const resolution = resolveStack(manifest, availableModules);
  const health = declaredHealth(manifest, availableModules);
  const constraints = isObject(manifest.modules) ? manifest.modules : {};

  const warnings = health
    .filter((entry) => entry.status === "unknown")
    .map((entry) => `${entry.name}: ${entry.message ?? "health unknown"}`);
  for (const [name, constraint] of Object.entries(constraints)) {
    if (constraint.version === "none") continue;
    const module = (availableModules.find((candidate) => candidate.name === name));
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

export interface DoctorStackStrictOptions {
  /** Directory holding the module registry and artifact bytes. */
  readonly registryDir: string;
  /** Trusted signer keys; when supplied, Ed25519 signatures are verified. */
  readonly keys?: ArtifactKeyring;
  /** Existing lockfile, when one is present to check for drift. */
  readonly lock?: StackLockfile;
  /** Clock override for policy-expiry checks (tests). */
  readonly now?: Date;
  /** Control-plane health probe timeout. */
  readonly healthTimeoutMs?: number;
}

function controlPlaneHealth(manifest: StackManifest): {
  readonly health?: { type: "http"; url: string } | { type: "tcp"; host: string; port: number };
  readonly label?: string;
} {
  const declaredUrl = [manifest.controlPlane["url"], manifest.controlPlane["healthUrl"]].find(
    isNonEmptyString,
  );
  if (declaredUrl) return { health: { type: "http", url: declaredUrl }, label: declaredUrl };
  for (const [name, service] of Object.entries(manifest.services ?? {})) {
    if (name.toLowerCase().includes("control") && service.health) {
      return { health: service.health, label: `service ${name}` };
    }
  }
  return {};
}

/** Strict doctor: see module header. Never throws for a broken stack. */
export async function doctorStackStrict(
  manifest: StackManifest,
  availableModules: readonly StackModuleManifest[],
  options: DoctorStackStrictOptions,
): Promise<StackStrictDoctorReport> {
  const checks: StackDoctorCheck[] = [];
  const push = (name: string, status: StackDoctorCheck["status"], detail: string): void => {
    checks.push({ name, status, detail });
  };

  const base = doctorStack(manifest, availableModules);
  const resolution = resolveStack(manifest, availableModules);
  const refuseUnsigned = manifest.compatibility?.refuseUnsigned === true;
  const activeResolved = resolution.resolved.filter((module) => module.version !== "none");

  if (resolution.ok) {
    push(
      "stack.resolve",
      "pass",
      `${resolution.resolved.length} module(s) resolved: ${resolution.resolved
        .map((module) => `${module.name}@${module.version}`)
        .join(", ")}`,
    );
  } else {
    push("stack.resolve", "fail", resolution.errors.join("; "));
  }

  if (options.lock) {
    const lockResult = verifyLockfile(options.lock, availableModules);
    if (lockResult.ok) {
      push("stack.lock", "pass", "lockfile matches the available module registry");
    } else {
      push("stack.lock", "fail", lockResult.errors.join("; "));
    }
  }

  for (const module of activeResolved) {
    if (refuseUnsigned && !isNonEmptyString(module.artifact?.signature)) {
      push(
        `stack.unsigned:${module.name}`,
        "fail",
        `REFUSE_UNSIGNED: module ${module.name} artifact is unsigned but compatibility.refuseUnsigned=true`,
      );
    }
  }
  if (refuseUnsigned && activeResolved.length > 0) {
    const unsigned = checks.some((check) => check.name.startsWith("stack.unsigned:"));
    if (!unsigned) {
      push("stack.unsigned", "pass", "every active artifact carries a signature");
    }
  }

  const contents = await verifyArtifactContents(resolution.resolved, availableModules, {
    registryDir: options.registryDir,
  });
  for (const module of activeResolved) {
    const moduleErrors = contents.errors.filter(
      (error) => error.startsWith(`module ${module.name} `) || error.startsWith(`missing module: ${module.name}`),
    );
    if (moduleErrors.length > 0) {
      push(`stack.content:${module.name}`, "fail", moduleErrors.join("; "));
    } else {
      push(
        `stack.content:${module.name}`,
        "pass",
        `artifact bytes recomputed digest matches the lock (${module.artifact?.digest ?? "no digest"})`,
      );
    }
  }
  const strayContentErrors = contents.errors.filter(
    (error) =>
      !activeResolved.some(
        (module) => error.startsWith(`module ${module.name} `) || error.startsWith(`missing module: ${module.name}`),
      ),
  );
  if (strayContentErrors.length > 0) {
    push("stack.content", "fail", strayContentErrors.join("; "));
  }

  const hasKeys = Boolean(options.keys && Object.keys(options.keys).length > 0);
  if (resolution.ok && hasKeys) {
    const lockForVerify = options.lock ?? createLockfile(manifest, availableModules);
    const artifacts = await verifyStackArtifacts(lockForVerify, availableModules, {
      registryDir: options.registryDir,
      keys: options.keys!,
      refuseUnsigned,
    });
    if (artifacts.ok) {
      push(
        "stack.signature",
        "pass",
        `Ed25519 signatures verified for ${artifacts.verified.length} artifact(s)`,
      );
    } else {
      push("stack.signature", "fail", artifacts.errors.join("; "));
    }
  } else if (refuseUnsigned && activeResolved.length > 0) {
    push(
      "stack.signature",
      "fail",
      "REFUSE_UNSIGNED: artifact signature verification requires trusted keys but none were supplied (--key/--keys)",
    );
  } else {
    push(
      "stack.signature",
      "warn",
      "signature not verified (no trusted keys supplied); content digests recomputed from bytes",
    );
  }

  const now = options.now ?? new Date();
  const policyProblems: string[] = [];
  if (manifest.policy.expiresAt) {
    const expiry = Date.parse(manifest.policy.expiresAt);
    if (!Number.isNaN(expiry) && expiry <= now.getTime()) {
      policyProblems.push(
        `STALE_POLICY: policy pack ${manifest.policy.pack} expired at ${manifest.policy.expiresAt}`,
      );
    }
  }
  const lockPolicyDigest = options.lock?.policy?.digest;
  if (lockPolicyDigest && manifest.policy.digest && lockPolicyDigest !== manifest.policy.digest) {
    policyProblems.push(
      `STALE_POLICY: lock policy digest ${lockPolicyDigest} does not match manifest policy digest ${manifest.policy.digest}`,
    );
  }
  if (policyProblems.length > 0) {
    push("stack.policy", "fail", policyProblems.join("; "));
  } else {
    push(
      "stack.policy",
      "pass",
      `policy pack ${manifest.policy.pack}${manifest.policy.mode ? ` (${manifest.policy.mode})` : ""}` +
        `${manifest.policy.expiresAt ? ` expires ${manifest.policy.expiresAt}` : ""}`,
    );
  }

  if (!manifest.controlPlane.enabled) {
    push("stack.control-plane", "pass", "control plane disabled in manifest");
  } else {
    const probe = controlPlaneHealth(manifest);
    if (!probe.health) {
      if (manifest.controlPlane.requiredForEnforcement) {
        push(
          "stack.control-plane",
          "fail",
          "control plane required for enforcement but no health endpoint declared (controlPlane.url or a control-plane service health check)",
        );
      } else {
        push(
          "stack.control-plane",
          "warn",
          "control plane enabled but no health endpoint declared; reachability not checked",
        );
      }
    } else {
      const reachable = await checkStackServiceHealth(
        probe.health,
        options.healthTimeoutMs ?? 1_000,
      );
      if (reachable) {
        push("stack.control-plane", "pass", `control plane reachable: ${probe.label}`);
      } else {
        push("stack.control-plane", "fail", `control plane unreachable: ${probe.label}`);
      }
    }
  }

  const unhealthy = base.health.filter((entry) => entry.status === "unhealthy");
  if (unhealthy.length > 0) {
    push(
      "stack.health",
      "fail",
      unhealthy.map((entry) => `${entry.name}: ${entry.message ?? "reported unhealthy"}`).join("; "),
    );
  }

  const errors = checks.filter((check) => check.status === "fail").map((check) => check.detail);
  return {
    ok: errors.length === 0 && resolution.ok,
    strict: true,
    stack: manifest.stack,
    profile: manifest.profile,
    lifecycle: "not-started",
    checks,
    compatibility: resolution.compatibility,
    health: base.health,
    errors,
    warnings: [
      ...base.warnings,
      ...checks.filter((check) => check.status === "warn").map((check) => check.detail),
    ],
    policy: { ...manifest.policy },
    evidence: { ...manifest.evidence },
    controlPlane: { ...manifest.controlPlane },
  };
}
