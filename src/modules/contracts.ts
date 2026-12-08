/**
 * Language-neutral-shaped contracts for the standalone Dirgha module host.
 *
 * The host returns decisions and evidence only. Decision receipts are created
 * and signed by the core action pipeline, never by a module or this host.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { Decision } from "./decisions.js";

export const MODULE_API_VERSION = 1 as const;

export const ACTION_EFFECTS = Object.freeze([
  "read",
  "write",
  "delete",
  "spend",
  "communicate",
  "deploy",
  "physical",
  "external-commitment",
] as const);

export type ActionEffect = (typeof ACTION_EFFECTS)[number];

export const REVERSIBILITY_VALUES = Object.freeze([
  "reversible",
  "compensable",
  "irreversible",
] as const);

export type Reversibility = (typeof REVERSIBILITY_VALUES)[number];

export const ISOLATION_MODES = Object.freeze([
  "in-process",
  "wasm",
  "sidecar",
  "container",
  "remote",
] as const);

export type IsolationMode = (typeof ISOLATION_MODES)[number];

export interface EstimatedSpend {
  readonly amountMinor: number;
  readonly currency: string;
  readonly window: string;
}

export interface ActionContext {
  readonly schema: "dirgha.action-context/1";
  readonly actionId: string;
  readonly argumentsDigest: string;
  /** Exact canonical tool arguments when policy must evaluate argument-aware rules. */
  readonly arguments?: unknown;
  readonly timestamp: string;
  readonly nonce: string;
  readonly principal: {
    readonly id: string;
    readonly type?: string;
    readonly orgId?: string;
    readonly [key: string]: unknown;
  };
  readonly agent: {
    readonly id: string;
    readonly version: string;
    readonly delegationRef?: string;
    readonly [key: string]: unknown;
  };
  readonly workspace: {
    readonly id: string;
    readonly profile?: string;
    readonly [key: string]: unknown;
  };
  readonly session: {
    readonly id: string;
    readonly traceId: string;
    readonly [key: string]: unknown;
  };
  readonly tool: {
    readonly id: string;
    readonly version: string;
    readonly [key: string]: unknown;
  };
  readonly target: {
    readonly resource: string;
    readonly destination?: string;
    readonly jurisdiction: string;
    readonly dataClass: string;
    readonly [key: string]: unknown;
  };
  readonly effect: ActionEffect;
  readonly reversibility: Reversibility;
  readonly estimatedSpend?: EstimatedSpend;
  readonly policy: {
    readonly pack: string;
    readonly digest: string;
    readonly [key: string]: unknown;
  };
  readonly approvals: readonly unknown[];
  readonly model?: {
    readonly provider?: string;
    readonly model?: string;
    readonly version?: string;
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export interface DependencyConstraint {
  readonly name: string;
  readonly version: string;
  readonly api?: number;
}

export interface ResourceRequirements {
  readonly maxRssMb: number;
  readonly startupBudgetMs: number;
  readonly decisionBudgetP95Ms: number;
}

export interface ModuleArtifact {
  readonly digest: string;
  readonly signatureRef: string;
  /** Artifact path relative to the module registry that declares it. */
  readonly path?: string;
  /** Base64url Ed25519 signature over the exact artifact bytes. */
  readonly signature?: string;
}

export interface ModuleManifest {
  readonly name: string;
  readonly version: string;
  readonly apiVersion: number;
  readonly capabilities: readonly string[];
  readonly decisionOwnership: readonly string[];
  readonly licenses: readonly string[];
  readonly platforms: readonly string[];
  readonly isolation: IsolationMode;
  readonly resources: ResourceRequirements;
  readonly requires?: readonly DependencyConstraint[];
  readonly evidenceSchemas?: readonly string[];
  readonly artifact: ModuleArtifact;
}

export interface ModuleHealth {
  readonly healthy: boolean;
  readonly message?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface ModuleCallContext {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}

export interface ModuleContext {
  readonly apiVersion: typeof MODULE_API_VERSION;
  readonly platform: string;
  readonly signal: AbortSignal;
}

export type EvidenceState = "present" | "missing" | "invalid";

export interface EvidenceReference {
  readonly type: string;
  readonly digest?: string;
  readonly state?: EvidenceState;
  readonly uri?: string;
  readonly [key: string]: unknown;
}

export interface ModuleDecision {
  readonly decision: Decision;
  readonly reasonCode?: string;
  readonly obligations?: readonly unknown[];
  readonly evidenceRefs?: readonly EvidenceReference[];
}

export interface ModuleEvidence {
  readonly evidenceRefs: readonly EvidenceReference[];
  readonly reasonCode?: string;
  readonly observations?: readonly unknown[];
}

export interface EvidenceBundle {
  readonly schema: string;
  readonly actionId: string;
  readonly evidenceRefs: readonly EvidenceReference[];
  readonly [key: string]: unknown;
}

export interface VerificationResult {
  readonly valid: boolean;
  readonly reasonCode?: string;
  readonly checks?: readonly unknown[];
  readonly evidenceRefs?: readonly EvidenceReference[];
}

export interface ActionResult {
  readonly status: "succeeded" | "failed" | "unknown";
  readonly outcomeRef?: EvidenceReference;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export interface DirghaModule {
  readonly manifest: () => ModuleManifest;
  readonly init: (
    ctx: ModuleContext,
  ) => ModuleHealth | Promise<ModuleHealth>;
  readonly beforeAction?: (
    ctx: ActionContext,
    call?: ModuleCallContext,
  ) => ModuleDecision | Promise<ModuleDecision>;
  readonly afterAction?: (
    ctx: ActionContext,
    result: ActionResult,
    call?: ModuleCallContext,
  ) => ModuleEvidence | Promise<ModuleEvidence>;
  readonly verifyEvidence?: (
    bundle: EvidenceBundle,
    call?: ModuleCallContext,
  ) => VerificationResult | Promise<VerificationResult>;
  readonly health?: (
    call?: ModuleCallContext,
  ) => ModuleHealth | Promise<ModuleHealth>;
  readonly shutdown?: (
    call?: ModuleCallContext,
  ) => void | Promise<void>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isSha256Digest(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[A-Za-z0-9_-]{16,}$/.test(value);
}

function requireString(
  errors: string[],
  object: Record<string, unknown>,
  key: string,
  path: string,
): void {
  if (!isNonEmptyString(object[key])) {
    errors.push(`${path}.${key} must be a non-empty string`);
  }
}

function requireObject(
  errors: string[],
  object: Record<string, unknown>,
  key: string,
  path: string,
): Record<string, unknown> | null {
  if (!isObject(object[key])) {
    errors.push(`${path}.${key} must be an object`);
    return null;
  }
  return object[key];
}

/** Mirrors dirgha-stack validateActionContext for the frozen /1 contract. */
export function validateActionContext(document: unknown): string[] {
  const errors: string[] = [];
  if (!isObject(document)) return ["document must be an object"];
  if (document.schema !== "dirgha.action-context/1") {
    errors.push('schema must be "dirgha.action-context/1"');
  }

  for (const key of ["actionId", "argumentsDigest", "timestamp", "nonce"]) {
    requireString(errors, document, key, "$");
  }
  if (!isSha256Digest(document.argumentsDigest)) {
    errors.push("$.argumentsDigest must be a sha256 digest");
  }

  const principal = requireObject(errors, document, "principal", "$");
  if (principal) requireString(errors, principal, "id", "$.principal");

  const agent = requireObject(errors, document, "agent", "$");
  if (agent) {
    requireString(errors, agent, "id", "$.agent");
    requireString(errors, agent, "version", "$.agent");
  }

  const workspace = requireObject(errors, document, "workspace", "$");
  if (workspace) requireString(errors, workspace, "id", "$.workspace");

  const session = requireObject(errors, document, "session", "$");
  if (session) {
    requireString(errors, session, "id", "$.session");
    requireString(errors, session, "traceId", "$.session");
  }

  const tool = requireObject(errors, document, "tool", "$");
  if (tool) {
    requireString(errors, tool, "id", "$.tool");
    requireString(errors, tool, "version", "$.tool");
  }

  const target = requireObject(errors, document, "target", "$");
  if (target) {
    requireString(errors, target, "resource", "$.target");
    requireString(errors, target, "jurisdiction", "$.target");
    requireString(errors, target, "dataClass", "$.target");
  }

  if (!ACTION_EFFECTS.includes(document.effect as ActionEffect)) {
    errors.push(`$.effect must be one of ${ACTION_EFFECTS.join(", ")}`);
  }
  if (!REVERSIBILITY_VALUES.includes(document.reversibility as Reversibility)) {
    errors.push(`$.reversibility must be one of ${REVERSIBILITY_VALUES.join(", ")}`);
  }

  const policy = requireObject(errors, document, "policy", "$");
  if (policy) {
    requireString(errors, policy, "pack", "$.policy");
    if (!isSha256Digest(policy.digest)) {
      errors.push("$.policy.digest must be a sha256 digest");
    }
  }

  if (!Array.isArray(document.approvals)) {
    errors.push("$.approvals must be an array");
  }

  if (document.effect === "spend") {
    const spend = requireObject(errors, document, "estimatedSpend", "$");
    if (spend) {
      if (!Number.isInteger(spend.amountMinor) || (spend.amountMinor as number) < 0) {
        errors.push("$.estimatedSpend.amountMinor must be a non-negative integer");
      }
      requireString(errors, spend, "currency", "$.estimatedSpend");
      requireString(errors, spend, "window", "$.estimatedSpend");
    }
  }

  return errors;
}

/** Mirrors the frozen module-manifest contract and validates optional fields. */
export function validateModuleManifest(document: unknown): string[] {
  const errors: string[] = [];
  if (!isObject(document)) return ["document must be an object"];

  requireString(errors, document, "name", "$");
  requireString(errors, document, "version", "$");
  if (!Number.isInteger(document.apiVersion) || (document.apiVersion as number) < 1) {
    errors.push("$.apiVersion must be a positive integer");
  }
  if (!isStringArray(document.capabilities)) {
    errors.push("$.capabilities must be a string array");
  }
  if (!isStringArray(document.decisionOwnership)) {
    errors.push("$.decisionOwnership must be a string array");
  }
  if (!isStringArray(document.licenses)) {
    errors.push("$.licenses must be a string array");
  }
  if (!isStringArray(document.platforms)) {
    errors.push("$.platforms must be a string array");
  }
  if (!ISOLATION_MODES.includes(document.isolation as IsolationMode)) {
    errors.push(`$.isolation must be one of ${ISOLATION_MODES.join(", ")}`);
  }

  const resources = requireObject(errors, document, "resources", "$");
  if (resources) {
    for (const key of ["maxRssMb", "startupBudgetMs", "decisionBudgetP95Ms"]) {
      if (!Number.isFinite(resources[key]) || (resources[key] as number) < 0) {
        errors.push(`$.resources.${key} must be a non-negative number`);
      }
    }
  }

  const artifact = requireObject(errors, document, "artifact", "$");
  if (artifact) {
    if (!isSha256Digest(artifact.digest)) {
      errors.push("$.artifact.digest must be a sha256 digest");
    }
    requireString(errors, artifact, "signatureRef", "$.artifact");
    if (
      artifact.path !== undefined &&
      (typeof artifact.path !== "string" || artifact.path.trim().length === 0)
    ) {
      errors.push("$.artifact.path must be a non-empty string");
    }
    if (
      artifact.signature !== undefined &&
      (typeof artifact.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(artifact.signature))
    ) {
      errors.push("$.artifact.signature must be base64url");
    }
  }

  if (document.requires !== undefined) {
    if (!Array.isArray(document.requires)) {
      errors.push("$.requires must be an array");
    } else {
      document.requires.forEach((entry, index) => {
        if (!isObject(entry)) {
          errors.push(`$.requires[${index}] must be an object`);
          return;
        }
        requireString(errors, entry, "name", `$.requires[${index}]`);
        requireString(errors, entry, "version", `$.requires[${index}]`);
        if (
          entry.api !== undefined &&
          (!Number.isInteger(entry.api) || (entry.api as number) < 1)
        ) {
          errors.push(`$.requires[${index}].api must be a positive integer`);
        }
      });
    }
  }

  if (document.evidenceSchemas !== undefined && !isStringArray(document.evidenceSchemas)) {
    errors.push("$.evidenceSchemas must be a string array");
  }

  return errors;
}

export function validateActionResult(document: unknown): string[] {
  if (!isObject(document)) return ["result must be an object"];
  const errors: string[] = [];
  if (!["succeeded", "failed", "unknown"].includes(document.status as string)) {
    errors.push('$.status must be one of "succeeded", "failed", "unknown"');
  }
  return errors;
}

export function validateEvidenceBundle(document: unknown): string[] {
  const errors: string[] = [];
  if (!isObject(document)) return ["bundle must be an object"];
  requireString(errors, document, "schema", "$");
  requireString(errors, document, "actionId", "$");
  if (!Array.isArray(document.evidenceRefs)) {
    errors.push("$.evidenceRefs must be an array");
  } else {
    document.evidenceRefs.forEach((entry, index) => {
      errors.push(...validateEvidenceReference(entry, `$.evidenceRefs[${index}]`));
    });
  }
  return errors;
}

export function validateEvidenceReference(
  document: unknown,
  path = "$.evidenceRefs",
): string[] {
  const errors: string[] = [];
  if (!isObject(document)) return [`${path} must be an object`];
  requireString(errors, document, "type", path);
  if (document.digest !== undefined && !isSha256Digest(document.digest)) {
    errors.push(`${path}.digest must be a sha256 digest`);
  }
  if (
    document.state !== undefined &&
    !["present", "missing", "invalid"].includes(document.state as string)
  ) {
    errors.push(`${path}.state must be one of "present", "missing", "invalid"`);
  }
  if (document.uri !== undefined && !isNonEmptyString(document.uri)) {
    errors.push(`${path}.uri must be a non-empty string`);
  }
  return errors;
}
