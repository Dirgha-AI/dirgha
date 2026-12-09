/**
 * Public surface for the standalone Dirgha module host.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export {
  DECISIONS,
  composeDecisions,
  isDecision,
  mapDecision,
  type Decision,
} from "./decisions.js";
export {
  ACTION_EFFECTS,
  ISOLATION_MODES,
  MODULE_API_VERSION,
  REVERSIBILITY_VALUES,
  validateActionContext,
  validateActionResult,
  validateEvidenceBundle,
  validateEvidenceReference,
  validateModuleManifest,
  type ActionContext,
  type ActionEffect,
  type ActionResult,
  type DependencyConstraint,
  type DirghaModule,
  type EvidenceBundle,
  type EvidenceReference,
  type EvidenceState,
  type EstimatedSpend,
  type IsolationMode,
  type ModuleArtifact,
  type ModuleCallContext,
  type ModuleContext,
  type ModuleDecision,
  type ModuleEvidence,
  type ModuleHealth,
  type ModuleManifest,
  type Reversibility,
  type ResourceRequirements,
  type VerificationResult,
} from "./contracts.js";
export {
  canonicalBundleToHostBundle,
  evidenceRefsToCanonical,
  hostBundleToCanonicalReceiptInput,
  type CanonicalEvidencePublicKey,
  type HostBundleCanonicalReceiptInput,
} from "./evidence-canonical.js";
export {
  ModuleHost,
  createModuleHost,
  type AfterActionResult,
  type BeforeActionResult,
  type HostVerificationResult,
  type ModuleEvidenceEvaluation,
  type ModuleEvaluation,
  type ModuleFailure,
  type ModuleFailureCode,
  type ModuleHostHealth,
  type ModuleHostOptions,
  type ModuleHostState,
  type ModuleInitializationResult,
  type ModuleLifecycleState,
  type ModuleLifecycleStatus,
  type ModuleOperation,
  type ModuleShutdownResult,
  type ModuleShutdownStatus,
  type ModuleVerificationEvaluation,
  type RegisterModuleOptions,
} from "./host.js";
