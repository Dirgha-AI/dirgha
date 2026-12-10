/**
 * Runtime validation for stack manifests, module manifests and lockfiles.
 *
 * Validation is deliberately fail-closed: a missing digest or signer is an
 * error, not an invitation to fall back to an unpinned module.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { isValidProfile } from "../safety/modules-config.js";
import { isValidVersionRange } from "./semver.js";
import {
  STACK_CONTRACT,
  STACK_LOCK_SCHEMA,
  type ResolvedStackModule,
  type StackLockfile,
  type StackManifest,
  type StackModuleManifest,
} from "./types.js";

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function isSha256Digest(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[A-Za-z0-9_-]{16,}$/.test(value);
}

export function isBase64urlSignature(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{86}$/.test(value);
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function validatePolicy(document: unknown, path: string): string[] {
  if (!isObject(document)) return [`${path} must be an object`];
  const errors: string[] = [];
  if (!isNonEmptyString(document.pack)) errors.push(`${path}.pack must be a non-empty string`);
  if (
    document.mode !== undefined &&
    document.mode !== "off" &&
    document.mode !== "advisory" &&
    document.mode !== "enforce"
  ) {
    errors.push(`${path}.mode must be one of off, advisory, enforce`);
  }
  if (document.digest !== undefined && !isSha256Digest(document.digest)) {
    errors.push(`${path}.digest must be a sha256 digest`);
  }
  if (
    document.expiresAt !== undefined &&
    (typeof document.expiresAt !== "string" || Number.isNaN(Date.parse(document.expiresAt)))
  ) {
    errors.push(`${path}.expiresAt must be an ISO timestamp string`);
  }
  return errors;
}

function validateCompatibility(document: unknown, path: string): string[] {
  if (document === undefined) return [];
  if (!isObject(document)) return [`${path} must be an object`];
  const errors: string[] = [];
  if (document.refuseUnsigned !== undefined && typeof document.refuseUnsigned !== "boolean") {
    errors.push(`${path}.refuseUnsigned must be a boolean`);
  }
  return errors;
}

function validateEvidence(document: unknown, path: string): string[] {
  if (!isObject(document)) return [`${path} must be an object`];
  const errors: string[] = [];
  if (!isNonEmptyString(document.receipt)) {
    errors.push(`${path}.receipt must be a non-empty string`);
  }
  if (document.export !== undefined && !isNonEmptyString(document.export)) {
    errors.push(`${path}.export must be a non-empty string`);
  }
  return errors;
}

function validateControlPlane(document: unknown, path: string): string[] {
  if (!isObject(document)) return [`${path} must be an object`];
  const errors: string[] = [];
  if (typeof document.enabled !== "boolean") errors.push(`${path}.enabled must be a boolean`);
  if (
    document.requiredForEnforcement !== undefined &&
    typeof document.requiredForEnforcement !== "boolean"
  ) {
    errors.push(`${path}.requiredForEnforcement must be a boolean`);
  }
  return errors;
}

function validateServices(document: unknown, path: string): string[] {
  if (document === undefined) return [];
  if (!isObject(document)) return [`${path} must be an object`];
  const errors: string[] = [];
  for (const [name, service] of Object.entries(document)) {
    const servicePath = `${path}.${name}`;
    if (!isObject(service)) {
      errors.push(`${servicePath} must be an object`);
      continue;
    }
    if (!Array.isArray(service.command) || service.command.length === 0 || !service.command.every(isNonEmptyString)) {
      errors.push(`${servicePath}.command must be a non-empty string array`);
    }
    if (service.cwd !== undefined && !isNonEmptyString(service.cwd)) {
      errors.push(`${servicePath}.cwd must be a non-empty string`);
    }
    if (service.env !== undefined) {
      if (!isObject(service.env)) errors.push(`${servicePath}.env must be an object`);
      else for (const [key, value] of Object.entries(service.env)) {
        if (!isNonEmptyString(key) || typeof value !== "string") {
          errors.push(`${servicePath}.env must contain string keys and values`);
        }
      }
    }
    for (const key of ["startupTimeoutMs", "shutdownTimeoutMs"] as const) {
      if (service[key] !== undefined && (!isPositiveInteger(service[key]))) {
        errors.push(`${servicePath}.${key} must be a positive integer`);
      }
    }
    if (service.health !== undefined) {
      if (!isObject(service.health)) {
        errors.push(`${servicePath}.health must be an object`);
      } else if (service.health.type === "http") {
        try {
          const url = new URL(String(service.health.url));
          if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol");
        } catch {
          errors.push(`${servicePath}.health.url must be an absolute HTTP(S) URL`);
        }
      } else if (service.health.type === "tcp") {
        if (!isNonEmptyString(service.health.host) || !isPositiveInteger(service.health.port) || (service.health.port as number) > 65535) {
          errors.push(`${servicePath}.health must name a host and port from 1 to 65535`);
        }
      } else {
        errors.push(`${servicePath}.health.type must be http or tcp`);
      }
    }
  }
  return errors;
}

export function validateStackManifest(document: unknown): string[] {
  if (!isObject(document)) return ["stack manifest must be an object"];

  const errors: string[] = [];
  if (document.stack !== STACK_CONTRACT) {
    errors.push(`unsupported stack contract; expected ${STACK_CONTRACT}`);
  }
  if (!isValidProfile(document.profile)) {
    errors.push("stack manifest.profile must be a valid Dirgha profile");
  }
  if (!isObject(document.modules)) {
    errors.push("stack manifest.modules must be an object");
  } else {
    for (const [name, constraint] of Object.entries(document.modules)) {
      const path = `stack manifest.modules.${name}`;
      if (!isObject(constraint)) {
        errors.push(`${path} must be an object`);
        continue;
      }
      if (!isNonEmptyString(constraint.version)) {
        errors.push(`${path}.version must be a non-empty string`);
      } else if (constraint.version !== "none" && !isValidVersionRange(constraint.version)) {
        errors.push(
          `${path}.version is not a valid semver version or range: ${constraint.version}`,
        );
      }
      if (!isPositiveInteger(constraint.api)) {
        errors.push(`${path}.api must be a positive integer`);
      }
      if (constraint.signatureRef !== undefined && !isNonEmptyString(constraint.signatureRef)) {
        errors.push(`${path}.signatureRef must be a non-empty string`);
      }
      if (constraint.digest !== undefined && !isSha256Digest(constraint.digest)) {
        errors.push(`${path}.digest must be a sha256 digest`);
      }
      if (constraint.capabilities !== undefined && !isStringArray(constraint.capabilities)) {
        errors.push(`${path}.capabilities must be a string array`);
      }
      if (constraint.sourceCommit !== undefined && !isNonEmptyString(constraint.sourceCommit)) {
        errors.push(`${path}.sourceCommit must be a non-empty string`);
      }
    }
  }

  errors.push(...validatePolicy(document.policy, "stack manifest.policy"));
  errors.push(...validateEvidence(document.evidence, "stack manifest.evidence"));
  errors.push(...validateControlPlane(document.controlPlane, "stack manifest.controlPlane"));
  errors.push(...validateCompatibility(document.compatibility, "stack manifest.compatibility"));
  errors.push(...validateServices(document.services, "stack manifest.services"));
  return errors;
}

export function assertStackManifest(document: unknown): StackManifest {
  const errors = validateStackManifest(document);
  if (errors.length > 0) throw new Error(errors.join("; "));
  return document as StackManifest;
}

export function validateStackModuleManifest(document: unknown, path = "module"): string[] {
  if (!isObject(document)) return [`${path} must be an object`];
  const errors: string[] = [];
  if (!isNonEmptyString(document.name)) errors.push(`${path}.name must be a non-empty string`);
  if (!isNonEmptyString(document.version)) errors.push(`${path}.version must be a non-empty string`);
  if (!isPositiveInteger(document.apiVersion)) {
    errors.push(`${path}.apiVersion must be a positive integer`);
  }

  if (!isObject(document.artifact)) {
    errors.push(`${path}.artifact must be an object`);
  } else {
    if (!isSha256Digest(document.artifact.digest)) {
      errors.push(`${path}.artifact.digest must be a sha256 digest`);
    }
    if (!isNonEmptyString(document.artifact.signatureRef)) {
      errors.push(`${path}.artifact.signatureRef must be a non-empty string`);
    }
    if (document.artifact.path !== undefined && !isNonEmptyString(document.artifact.path)) {
      errors.push(`${path}.artifact.path must be a non-empty string`);
    }
    if (document.artifact.signature !== undefined && !isBase64urlSignature(document.artifact.signature)) {
      errors.push(`${path}.artifact.signature must be a base64url Ed25519 signature`);
    }
  }

  if (document.source !== undefined) {
    if (!isObject(document.source)) {
      errors.push(`${path}.source must be an object`);
    } else {
      if (document.source.repository !== undefined && !isNonEmptyString(document.source.repository)) {
        errors.push(`${path}.source.repository must be a non-empty string`);
      }
      if (document.source.commit !== undefined && !isNonEmptyString(document.source.commit)) {
        errors.push(`${path}.source.commit must be a non-empty string`);
      }
    }
  }
  if (document.sourceCommit !== undefined && !isNonEmptyString(document.sourceCommit)) {
    errors.push(`${path}.sourceCommit must be a non-empty string`);
  }
  if (document.capabilities !== undefined && !isStringArray(document.capabilities)) {
    errors.push(`${path}.capabilities must be a string array`);
  }
  if (document.platforms !== undefined && !isStringArray(document.platforms)) {
    errors.push(`${path}.platforms must be a string array`);
  }
  if (document.health !== undefined) {
    if (!isObject(document.health)) {
      errors.push(`${path}.health must be an object`);
    } else {
      if (typeof document.health.healthy !== "boolean") {
        errors.push(`${path}.health.healthy must be a boolean`);
      }
      if (document.health.message !== undefined && !isNonEmptyString(document.health.message)) {
        errors.push(`${path}.health.message must be a non-empty string`);
      }
      if (document.health.details !== undefined && !isObject(document.health.details)) {
        errors.push(`${path}.health.details must be an object`);
      }
    }
  }

  return errors;
}

export function assertStackModuleManifests(document: unknown): StackModuleManifest[] {
  if (!Array.isArray(document)) throw new Error("module registry must be an array");
  const errors: string[] = [];
  document.forEach((module, index) => {
    errors.push(...validateStackModuleManifest(module, `module registry[${index}]`));
  });
  if (errors.length > 0) throw new Error(errors.join("; "));
  return document as StackModuleManifest[];
}

function validateLockedModule(document: unknown, index: number): string[] {
  const path = `stack lock modules[${index}]`;
  if (!isObject(document)) return [`${path} must be an object`];
  const errors: string[] = [];
  if (!isNonEmptyString(document.name)) errors.push(`${path}.name must be a non-empty string`);
  if (!isNonEmptyString(document.version)) errors.push(`${path}.version must be a non-empty string`);
  if (!isPositiveInteger(document.apiVersion)) {
    errors.push(`${path}.apiVersion must be a positive integer`);
  }

  if (document.version === "none") {
    if (document.artifact !== null) errors.push(`${path}.artifact must be null for a disabled module`);
  } else if (!isObject(document.artifact)) {
    errors.push(`${path}.artifact must be an object`);
  } else {
    if (!isSha256Digest(document.artifact.digest)) {
      errors.push(`${path}.artifact.digest must be a sha256 digest`);
    }
    if (!isNonEmptyString(document.artifact.signatureRef)) {
      errors.push(`${path}.artifact.signatureRef must be a non-empty string`);
    }
    if (document.artifact.path !== undefined && !isNonEmptyString(document.artifact.path)) {
      errors.push(`${path}.artifact.path must be a non-empty string`);
    }
    if (document.artifact.signature !== undefined && !isBase64urlSignature(document.artifact.signature)) {
      errors.push(`${path}.artifact.signature must be a base64url Ed25519 signature`);
    }
  }

  if (document.source !== undefined) {
    if (!isObject(document.source)) {
      errors.push(`${path}.source must be an object`);
    } else if (document.source.commit !== undefined && !isNonEmptyString(document.source.commit)) {
      errors.push(`${path}.source.commit must be a non-empty string`);
    }
  }
  return errors;
}

export function validateStackLockfile(document: unknown): string[] {
  if (!isObject(document)) return ["stack lock must be an object"];
  const errors: string[] = [];
  if (document.schema !== STACK_LOCK_SCHEMA) {
    errors.push(`unsupported or missing stack lock schema; expected ${STACK_LOCK_SCHEMA}`);
  }
  if (document.stack !== STACK_CONTRACT) {
    errors.push(`unsupported stack lock contract; expected ${STACK_CONTRACT}`);
  }
  if (document.profile !== undefined && !isValidProfile(document.profile)) {
    errors.push("stack lock.profile must be a valid Dirgha profile");
  }
  if (document.createdAt !== undefined && !isNonEmptyString(document.createdAt)) {
    errors.push("stack lock.createdAt must be a non-empty string");
  }
  if (!Array.isArray(document.modules)) {
    errors.push("stack lock modules must be an array");
  } else {
    const names = new Set<string>();
    document.modules.forEach((module, index) => {
      errors.push(...validateLockedModule(module, index));
      if (isObject(module) && isNonEmptyString(module.name)) {
        if (names.has(module.name)) errors.push(`duplicate locked module: ${module.name}`);
        names.add(module.name);
      }
    });
  }
  if (document.policy !== undefined) errors.push(...validatePolicy(document.policy, "stack lock.policy"));
  if (document.evidence !== undefined) {
    errors.push(...validateEvidence(document.evidence, "stack lock.evidence"));
  }
  if (document.controlPlane !== undefined) {
    errors.push(...validateControlPlane(document.controlPlane, "stack lock.controlPlane"));
  }
  errors.push(...validateCompatibility(document.compatibility, "stack lock.compatibility"));
  errors.push(...validateServices(document.services, "stack lock.services"));
  return errors;
}

export function assertStackLockfile(document: unknown): StackLockfile {
  const errors = validateStackLockfile(document);
  if (errors.length > 0) throw new Error(errors.join("; "));
  return document as StackLockfile;
}

export function cloneResolvedModule(module: ResolvedStackModule): ResolvedStackModule {
  return {
    name: module.name,
    version: module.version,
    apiVersion: module.apiVersion,
    artifact: module.artifact ? { ...module.artifact } : null,
    ...(module.source ? { source: { ...module.source } } : {}),
    ...(module.requestedVersion ? { requestedVersion: module.requestedVersion } : {}),
  };
}
