/**
 * High-level, offline Dirgha Lab SDK.
 *
 * The SDK composes the frozen contracts and existing lab packages. It never
 * opens a network connection or contacts hardware.
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  validateProtocol,
  validateWorkcell,
  type CampaignObjective,
  type CampaignEvidenceBundle,
  type LabProtocol,
  type LabWorkcell,
  type OptimizationPolicy,
} from "../../lab-contracts/src/index.js";
import { compileProtocol } from "../../lab-compiler/src/index.js";
import { WorkcellSimulator } from "../../lab-sim/src/index.js";
import { ShadowWorkcell, type ShadowCampaignInput, type ShadowCampaignReport } from "../../lab-shadow/src/index.js";
import { SupervisedWorkcell, type SupervisedAssayInput, type SupervisedAssayReport } from "../../lab-supervised/src/index.js";
import { runCampaign, type CampaignRunResult } from "../../lab-campaign/src/index.js";
import {
  verifyCampaignBundle,
  type CampaignSealOptions,
  type CampaignVerificationOptions,
  type CampaignVerificationResult,
  type LabTrustStore,
  type TrustStoreKey,
  type TrustKeyStatus,
} from "../../lab-evidence/src/index.js";
import { InventoryStore, ResourceScheduler, WorkcellRegistry } from "../../lab-ops/src/index.js";
import { OfflineDriver } from "./offline-driver.js";
import { LabSdkError, readJsonFile } from "./io.js";
import { quadraticInstrument } from "./campaign.js";
import {
  protocolTemplate,
  shadowRequestTemplate,
  supervisedRequestTemplate,
  workcellTemplate,
  type SupervisedSample,
} from "./templates.js";

export { runCli, type CliOutput } from "./cli.js";
export { runVerifierCli, type VerifierCliOutput } from "./verifier-cli.js";
export {
  LAB_DEMO_SCHEMA,
  runOfflineDemo,
  runOfflineDemoIn,
  type LabDemoReport,
  type LabDemoStage,
} from "./demo.js";
export {
  ASSAY_SCHEDULE_SCHEMA,
  scheduleAssays,
  validateAssaySchedulePlan,
  validateAssayScheduleRequest,
  type AssayScheduleConflict,
  type AssayScheduleEntry,
  type AssaySchedulePlan,
  type AssayScheduleRequest,
  type AssayScheduleReservation,
} from "./schedule.js";
export { LabSdkError } from "./io.js";
export type { LabDriver } from "../../lab-contracts/src/index.js";
export { OfflineDriver } from "./offline-driver.js";
export { quadraticInstrument } from "./campaign.js";
export type { SupervisedSample } from "./templates.js";
export type { ShadowCampaignInput, ShadowCampaignReport } from "../../lab-shadow/src/index.js";
export type { SupervisedAssayInput, SupervisedAssayReport } from "../../lab-supervised/src/index.js";
export {
  DRIVER_CONFORMANCE_SCHEMA,
  runDriverConformance,
  runSimulatedDriverConformance,
  validateDriverConformanceReport,
  certifyDriverReport,
  createDriverRegistry,
  validateDriverCertificationRecord,
  validateDriverRegistry,
  verifyDriverRegistry,
  type DriverConformanceCheck,
  type DriverConformanceOptions,
  type DriverConformanceReport,
  type DriverCertificationRecord,
  type DriverRegistry,
  type DriverRegistryVerificationReport,
  type SimulatedConformanceDriver,
} from "../../lab-conformance/src/index.js";
export {
  createProtocolPackSubmission,
  loadProtocolPack,
  reviewProtocolPack,
  validateProtocolPackManifest,
  validateProtocolPackReview,
  validateProtocolPackSubmission,
  type ProtocolPackManifest,
  type ProtocolPackReview,
  type ProtocolPackSubmission,
} from "../../lab-packs/src/index.js";
export {
  ELN_ROLES,
  ELN_PERMISSIONS,
  ELN_ROLE_PERMISSIONS,
  ELN_SIGNATURE_MEANINGS,
  ELN_MEANING_ROLE,
  ELN_MEANING_PERMISSION,
  ELN_SIGNATURE_SCHEMA,
  ELN_SAMPLE_SCHEMA,
  ELN_AUDIT_EVENT_SCHEMA,
  ELN_AUDIT_GENESIS_SHA256,
  ELN_MIMETYPE,
  ELN_ARCHIVE_MEDIA_TYPE,
  RO_CRATE_CONTEXT,
  RO_CRATE_PROFILE,
  ElnError,
  ElnStore,
  roleGrantsEln,
  permissionsForEln,
  roleCanSignMeaning,
  verifyElnSignature,
  verifyElnRecordSnapshot,
  verifyElnSample,
  verifyElnAuditTrail,
  exportElnAudit,
  verifyElnAuditExport,
  buildElnArchive,
  validateElnArchive,
  createZip,
  readZipEntries,
  type ElnActor,
  type ElnRole,
  type ElnPermission,
  type ElnSignatureMeaning,
  type ElnErrorCode,
  type ElnRecordSnapshot,
  type ElnSignature,
  type ElnSampleSnapshot,
  type ElnAuditEvent,
  type ElnArchiveOptions,
  type ElnArchiveValidation,
} from "../../lab-eln/src/index.js";
export {
  buildFluorescenceTemplate,
  buildThermostabilityTemplate,
  getAssayTemplate,
  listAssayTemplates,
  runFluorescenceAssay,
  type AssayTemplateBuild,
  type AssayTemplateDefinition,
  type AssayTemplateMetadata,
  type AssayTemplateSummary,
  type FluorescenceInput,
  type FluorescenceSampleInput,
} from "../../lab-assay/src/index.js";
export {
  SCHEDULE_OPTIMIZATION_SCHEMA,
  optimizeSchedule,
  validateScheduleOptimization,
  type ScheduleAssignment,
  type ScheduleHeuristic,
  type ScheduleOptimization,
  type ScheduleTask,
} from "../../lab-optimize/src/index.js";
export {
  assertLabBenchmarkReport,
  runLabBenchmarks,
  validateLabBenchmarkReport,
  type LabBenchmarkReport,
} from "../../lab-bench/src/index.js";
export {
  CONSOLE_NAME,
  CONSOLE_VERSION,
  buildInventory,
  createConsoleServer,
  renderConsolePage,
  scanArtifacts,
  type ConsoleServer,
  type ConsoleServerOptions,
} from "../../lab-console/src/index.js";
export {
  AUDIT_EXPORT_SCHEMES,
  AUDIT_EXPORT_SIGNATURE_DOMAIN,
  LAB_PERMISSIONS,
  LAB_ROLES,
  LAB_ROLE_PERMISSIONS,
  TenantRegistry,
  authorize,
  exportAuditLog,
  permissionsFor,
  StaticEntitlementProvider,
  verifyAuditExport,
  type AuditAnchor,
  type AuditAnchorHook,
  type AuditAnchorInput,
  type AuditExportManifest,
  type AuditExportOptions,
  type AuditExportScheme,
  type AuditExportVerifyOptions,
  type EntitlementProvider,
  type LabPermission,
  type LabRole,
  type Principal,
  type SiteRecord,
  type TenantRecord,
} from "../../lab-ops/src/index.js";
export {
  TRUST_KEY_STATUSES,
  TRUST_STORE_SCHEMA,
  resolveTrustedEd25519Keys,
  validateTrustStore,
  type LabTrustStore,
  type TrustKeyStatus,
  type TrustStoreKey,
} from "../../lab-evidence/src/index.js";
export {
  ASSAY_FAMILIES,
  REFERENCE_PROTOCOL_CATALOG,
  ProtocolCatalogError,
  compileProtocolEntry,
  createProtocolCatalog,
  getProtocol,
  listProtocols,
  type AssayFamily,
  type ProtocolCatalog,
  type ProtocolCatalogEntry,
  type ProtocolFilter,
  type ProtocolSummary,
} from "../../lab-protocols/src/index.js";
export {
  FLEET_REGISTRY_SCHEMA,
  FLEET_HEALTH_SCHEMA,
  FLEET_CALIBRATION_SCHEMA,
  FLEET_RELEASE_LEGACY_HMAC_SCHEME,
  FLEET_RELEASE_SCHEMA,
  FLEET_RELEASE_SIGNATURE_SCHEME,
  FLEET_ROLLBACK_SCHEMA,
  addFleetMember,
  aggregateFleetHealth,
  calibrationExpirySweep,
  compareSemver,
  createFleetRegistry,
  isSemver,
  parseSemver,
  planRollback,
  removeFleetMember,
  sealFleetRelease,
  validateFleetMember,
  validateFleetRegistry,
  validateFleetReleaseManifest,
  verifyFleetRelease,
  applyFleetRelease,
  rollbackFleetRelease,
  FileUpdateChannel,
  FleetUpdateAgent,
  createFleetUpdateState,
  loadFleetUpdateState,
  saveFleetUpdateState,
  restoreFleetUpdateState,
  validateFleetUpdateState,
  validateFleetRollbackPlan,
  type FleetCalibrationReport,
  type FleetEd25519Key,
  type FleetHealthReport,
  type FleetMember,
  type FleetRegistry,
  type FleetReleaseManifest,
  type FleetReleaseScheme,
  type FleetReleaseSealOptions,
  type FleetReleaseVerification,
  type FleetReleaseVerifyOptions,
  type FleetRollbackPlan,
  type FleetUpdateAgentReport,
  type FleetUpdateReport,
  type FleetUpdateResult,
  type FleetUpdateState,
  type ReleaseEntry,
  type SealedFleetRelease,
  type UpdateChannel,
} from "../../lab-fleet/src/index.js";

export interface SupervisedRequest extends Omit<SupervisedAssayInput, "controls"> {
  readonly samples: readonly SupervisedSample[];
  readonly controls?: SupervisedAssayInput["controls"];
}

export interface OptimizationCampaignRequest {
  readonly campaign_id: string;
  readonly objective: CampaignObjective;
  readonly policy: OptimizationPolicy;
  readonly seed?: number;
  readonly seal?: CampaignSealOptions;
}

function validationFailure(kind: "workcell" | "protocol", errors: readonly string[]): never {
  throw new LabSdkError("INVALID_INPUT", `Invalid ${kind}: ${errors.join("; ")}`);
}

export async function loadWorkcell(path: string): Promise<LabWorkcell> {
  const value = await readJsonFile(path);
  const errors = validateWorkcell(value);
  if (errors.length > 0) validationFailure("workcell", errors);
  return value as LabWorkcell;
}

export async function loadProtocol(path: string): Promise<LabProtocol> {
  const value = await readJsonFile(path);
  const errors = validateProtocol(value);
  if (errors.length > 0) validationFailure("protocol", errors);
  return value as LabProtocol;
}

export async function verifyEvidenceFile(
  path: string,
  options: CampaignVerificationOptions = {},
): Promise<CampaignVerificationResult> {
  const bundle = await readJsonFile(path);
  return verifyCampaignBundle(bundle as CampaignEvidenceBundle, options);
}

/** Write the four self-contained starter JSON files, refusing to overwrite. */
export async function initWorkcell(dir: string): Promise<{ readonly ok: true; readonly directory: string; readonly files: readonly string[] }> {
  if (typeof dir !== "string" || dir.trim().length === 0) throw new LabSdkError("INVALID_INPUT", "dir must be a non-empty string");
  const directory = resolve(dir);
  const files = ["workcell.json", "protocol.json", "shadow-request.json", "supervised-request.json"] as const;
  const templates = [workcellTemplate(), protocolTemplate(), shadowRequestTemplate(), supervisedRequestTemplate()];
  await mkdir(directory, { recursive: true });
  const written: string[] = [];
  try {
    for (const [index, file] of files.entries()) {
      const path = join(directory, file);
      await writeFile(path, `${JSON.stringify(templates[index], null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      written.push(path);
    }
  } catch (error) {
    throw new LabSdkError("INIT_FAILED", `Cannot initialize ${directory}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { ok: true, directory, files: written };
}

async function registryFor(workcell: LabWorkcell, sampleTm: Readonly<Record<string, number>> = {}): Promise<WorkcellRegistry> {
  const registry = new WorkcellRegistry();
  for (const instrument of workcell.instruments) {
    await registry.register(new OfflineDriver(instrument, { sample_tm: sampleTm }));
  }
  return registry;
}

export async function runShadowRequest(request: ShadowCampaignInput): Promise<ShadowCampaignReport> {
  const workcellErrors = validateWorkcell(request?.workcell);
  if (workcellErrors.length > 0) validationFailure("workcell", workcellErrors);
  const registry = await registryFor(request.workcell);
  return new ShadowWorkcell(registry, new ResourceScheduler()).run(request);
}

export async function runSupervisedRequest(request: SupervisedRequest): Promise<SupervisedAssayReport> {
  const workcellErrors = validateWorkcell(request?.workcell);
  if (workcellErrors.length > 0) validationFailure("workcell", workcellErrors);
  if (request.workcell.provenance !== "simulated") {
    throw new LabSdkError("OFFLINE_ONLY", "The SDK supervised runner accepts only simulated workcells; it cannot actuate real hardware.");
  }
  if (!Array.isArray(request.samples)) throw new LabSdkError("INVALID_INPUT", "samples must be an array");
  const sampleTm: Record<string, number> = {};
  for (const sample of request.samples) {
    if (typeof sample?.sample_id !== "string" || sample.sample_id.trim().length === 0) {
      throw new LabSdkError("INVALID_INPUT", "Each sample must have a non-empty sample_id");
    }
    if (!Number.isFinite(sample.quantity) || sample.quantity < 0) {
      throw new LabSdkError("INVALID_INPUT", `Sample ${sample.sample_id} quantity must be a non-negative finite number`);
    }
    if (typeof sample.unit !== "string" || sample.unit.trim().length === 0) {
      throw new LabSdkError("INVALID_INPUT", `Sample ${sample.sample_id} unit must be a non-empty string`);
    }
    const tm = request.protocol?.steps?.flatMap((step) => step.parameters?.sample_id === sample.sample_id && typeof step.parameters.tm_c === "number" ? [step.parameters.tm_c] : []).at(-1);
    if (tm !== undefined) sampleTm[sample.sample_id] = tm;
  }
  const registry = await registryFor(request.workcell, sampleTm);
  const inventory = new InventoryStore();
  for (const sample of request.samples) {
    inventory.registerSample({
      sample_id: sample.sample_id,
      kind: sample.kind,
      quantity: sample.quantity,
      unit: sample.unit,
      ...(sample.metadata === undefined ? {} : { metadata: sample.metadata }),
    });
  }
  return new SupervisedWorkcell(registry, new ResourceScheduler(), inventory).run({
    campaign_id: request.campaign_id,
    approval_ref: request.approval_ref,
    protocol: request.protocol,
    workcell: request.workcell,
    ...(request.controls === undefined ? {} : { controls: request.controls }),
    ...(request.agent === undefined ? {} : { agent: request.agent }),
    ...(request.seal === undefined ? {} : { seal: request.seal }),
  });
}

/** Compile and simulate in memory; useful to callers that need incremental state. */
export function checkAndCompile(protocol: LabProtocol, workcell: LabWorkcell): ReturnType<typeof compileProtocol> {
  return compileProtocol(protocol, workcell);
}

export function simulateProtocol(protocol: LabProtocol, workcell: LabWorkcell): ReturnType<WorkcellSimulator["run"]> {
  const compiled = compileProtocol(protocol, workcell);
  if (!compiled.ok || compiled.protocol === null) {
    throw new LabSdkError("COMPILATION_FAILED", compiled.errors.join("; "));
  }
  return new WorkcellSimulator(compiled.protocol, workcell).run();
}

export async function runOptimizationCampaign(request: OptimizationCampaignRequest): Promise<CampaignRunResult> {
  if (typeof request?.campaign_id !== "string" || request.campaign_id.trim().length === 0) {
    throw new LabSdkError("INVALID_INPUT", "campaign_id must be a non-empty string");
  }
  return runCampaign({
    campaign_id: request.campaign_id,
    objective: request.objective,
    policy: request.policy,
    ...(request.seed === undefined ? {} : { seed: request.seed }),
    ...(request.seal === undefined ? {} : { seal: request.seal }),
    instrument: quadraticInstrument(request.objective),
    agent: "dirgha-lab-sdk",
  });
}

// Stable surface re-exports (LB8). These are the key APIs of each composed Lab
// package; names are unique within this module and covered by the public
// surface check (`scripts/lab-sdk-surface.mjs`). Add names here, never remove
// one without a deprecation note in docs/lab/SDK-SURFACE.md.

export {
  SIMULATION_FAULT_TYPES,
  WorkcellSimulator,
  canonicalJson,
  simulateCompiledProtocol,
  verifyEventTrace,
  type SimulationActionStatus,
  type SimulationEvent,
  type SimulationFault,
  type SimulationFaultType,
  type SimulationInstrumentState,
  type SimulationOptions,
  type SimulationReport,
  type SimulationState,
  type SimulationStatus,
} from "../../lab-sim/src/index.js";

export {
  AUDIT_EXPORT_SCHEMA,
  AUDIT_GENESIS_SHA256,
  CalibrationStore,
  InventoryStore,
  LAB_FEATURES,
  LabOpsError,
  ResourceScheduler,
  WorkcellRegistry,
  isLabPermission,
  isLabRole,
  roleGrants,
  validateSiteRecord,
  validateTenantRecord,
  type AuditChainLink,
  type AuditEntry,
  type AuditExport,
  type AuditExportVerification,
  type AuditJsonValue,
  type CalibrationInput,
  type EntitlementContext,
  type InstrumentAssignment,
  type InventoryKind,
  type InventoryRecord,
  type InventoryReservation,
  type LabFeature,
  type LabOpsErrorCode,
  type ReserveResourceInput,
  type SampleRegistration,
  type StaticEntitlementOptions,
  type StockRegistration,
  type WorkcellReady,
} from "../../lab-ops/src/index.js";

export {
  DEFAULT_FLEET_REGISTRY_UPDATED_AT,
  DEFAULT_FLEET_UPDATE_STATE_UPDATED_AT,
  FLEET_UPDATE_AGENT_SCHEMA,
  FLEET_UPDATE_CHANNEL_SCHEMA,
  FLEET_UPDATE_REPORT_SCHEMA,
  FLEET_UPDATE_STATE_SCHEMA,
  FleetError,
  validateFleetUpdateChannelIndex,
  type FileUpdateChannelIndex,
  type FileUpdateChannelIndexRelease,
  type FileUpdateChannelOptions,
  type FleetApplyReleaseOptions,
  type FleetCalibrationBucket,
  type FleetCalibrationEntry,
  type FleetErrorCode,
  type FleetHealthState,
  type FleetHealthSummary,
  type FleetHmacKey,
  type FleetInstrumentHealth,
  type FleetMemberDriver,
  type FleetMemberHealth,
  type FleetRegistryOptions,
  type FleetReleaseMember,
  type FleetRollbackMember,
  type FleetRollbackReleaseOptions,
  type FleetUpdateAction,
  type FleetUpdateAgentAction,
  type FleetUpdateAgentHealthCheck,
  type FleetUpdateAgentOptions,
  type FleetUpdateApplied,
  type FleetUpdateRefused,
  type FleetUpdateStateMember,
  type FleetUpdateStateOptions,
  type Semver,
} from "../../lab-fleet/src/index.js";

export {
  runCampaign,
  type CampaignInput,
  type CampaignInstrument,
  type CampaignRunResult,
} from "../../lab-campaign/src/index.js";

export {
  ARTIFACT_CATEGORIES,
  CLI_USAGE,
  CONSOLE_PAGE_TITLE,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILE_BYTES,
  SCHEMA_CATEGORIES,
  SKIPPED_DIRECTORIES,
  classifySchema,
  main as runConsoleCli,
  parseCliArgs,
  resolveArtifactPath,
  resolveScanLimits,
  type ArtifactCategory,
  type ArtifactCounts,
  type ArtifactInventory,
  type CliOptions,
  type PathRejectionReason,
  type PathResolution,
  type ResolvedScanLimits,
  type ScanLimits,
  type ScannedArtifact,
} from "../../lab-console/src/index.js";

export {
  LocalArtifactStore,
  type ArtifactPutInput,
  type ArtifactVerification,
  type StoredArtifact,
} from "./artifacts.js";
export { LAB_ARTIFACT_INDEX_SCHEMA, LAB_ARTIFACT_SCHEMA } from "../../lab-contracts/src/index.js";
export {
  ELN_ENTRY_KINDS,
  ELN_RECORD_SCHEMA,
  ELN_SEAL_SCHEMA,
  appendElnEntry,
  createElnRecord,
  exportElnRecord,
  sealElnRecord,
  validateElnEntry,
  validateElnRecord,
  type CreateElnRecordInput,
  type ElnEntry,
  type ElnEntryKind,
  type ElnRecord,
  type ElnSeal,
} from "./eln.js";
export {
  STANDARDS_FORMATS,
  STANDARDS_IMPORT_SCHEMA,
  importLadsFixture,
  importOpcUaFixture,
  importSila2Fixture,
  type ProtocolDraft,
  type StandardsConformance,
  type StandardsFormat,
  type StandardsImportResult,
  type StandardsImportSource,
} from "./standards/index.js";
export {
  SWEEP_DEFAULT_CONCURRENCY,
  SWEEP_MAX_CONCURRENCY,
  SWEEP_MAX_GRID_RUNS,
  SWEEP_SPEC_SCHEMA,
  SWEEP_STOP_REASONS,
  SWEEP_SUMMARY_SCHEMA,
  SWEEP_SOLVER_KINDS,
  expandSweepGrid,
  renderSweepSvg,
  runSweep,
  validateSweepSpec,
  type SweepBudget,
  type SweepGridPoint,
  type SweepObjective,
  type SweepOutcome,
  type SweepRunEntry,
  type SweepRunOptions,
  type SweepSolverKind,
  type SweepSolverSpec,
  type SweepSpec,
  type SweepStopReason,
  type SweepSummary,
} from "./sweep.js";
