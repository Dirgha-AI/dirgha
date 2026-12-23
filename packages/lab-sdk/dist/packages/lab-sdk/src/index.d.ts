/**
 * High-level, offline Dirgha Lab SDK.
 *
 * The SDK composes the frozen contracts and existing lab packages. It never
 * opens a network connection or contacts hardware.
 * Licensed under the Apache License, Version 2.0.
 */
import { type CampaignObjective, type LabProtocol, type LabWorkcell, type OptimizationPolicy } from "../../lab-contracts/src/index.js";
import { compileProtocol } from "../../lab-compiler/src/index.js";
import { WorkcellSimulator } from "../../lab-sim/src/index.js";
import { type ShadowCampaignInput, type ShadowCampaignReport } from "../../lab-shadow/src/index.js";
import { type SupervisedAssayInput, type SupervisedAssayReport } from "../../lab-supervised/src/index.js";
import { type CampaignRunResult } from "../../lab-campaign/src/index.js";
import { type CampaignSealOptions, type CampaignVerificationOptions, type CampaignVerificationResult } from "../../lab-evidence/src/index.js";
import { type SupervisedSample } from "./templates.js";
export { runCli, type CliOutput } from "./cli.js";
export { runVerifierCli, type VerifierCliOutput } from "./verifier-cli.js";
export { LAB_DEMO_SCHEMA, runOfflineDemo, runOfflineDemoIn, type LabDemoReport, type LabDemoStage, } from "./demo.js";
export { ASSAY_SCHEDULE_SCHEMA, scheduleAssays, validateAssaySchedulePlan, validateAssayScheduleRequest, type AssayScheduleConflict, type AssayScheduleEntry, type AssaySchedulePlan, type AssayScheduleRequest, type AssayScheduleReservation, } from "./schedule.js";
export { LabSdkError } from "./io.js";
export type { LabDriver } from "../../lab-contracts/src/index.js";
export { OfflineDriver } from "./offline-driver.js";
export { quadraticInstrument } from "./campaign.js";
export type { SupervisedSample } from "./templates.js";
export type { ShadowCampaignInput, ShadowCampaignReport } from "../../lab-shadow/src/index.js";
export type { SupervisedAssayInput, SupervisedAssayReport } from "../../lab-supervised/src/index.js";
export { DRIVER_CONFORMANCE_SCHEMA, runDriverConformance, runSimulatedDriverConformance, validateDriverConformanceReport, certifyDriverReport, createDriverRegistry, validateDriverCertificationRecord, validateDriverRegistry, verifyDriverRegistry, type DriverConformanceCheck, type DriverConformanceOptions, type DriverConformanceReport, type DriverCertificationRecord, type DriverRegistry, type DriverRegistryVerificationReport, type SimulatedConformanceDriver, } from "../../lab-conformance/src/index.js";
export { createProtocolPackSubmission, loadProtocolPack, reviewProtocolPack, validateProtocolPackManifest, validateProtocolPackReview, validateProtocolPackSubmission, type ProtocolPackManifest, type ProtocolPackReview, type ProtocolPackSubmission, } from "../../lab-packs/src/index.js";
export { ELN_ROLES, ELN_PERMISSIONS, ELN_ROLE_PERMISSIONS, ELN_SIGNATURE_MEANINGS, ELN_MEANING_ROLE, ELN_MEANING_PERMISSION, ELN_SIGNATURE_SCHEMA, ELN_SAMPLE_SCHEMA, ELN_AUDIT_EVENT_SCHEMA, ELN_AUDIT_GENESIS_SHA256, ELN_MIMETYPE, ELN_ARCHIVE_MEDIA_TYPE, RO_CRATE_CONTEXT, RO_CRATE_PROFILE, ElnError, ElnStore, roleGrantsEln, permissionsForEln, roleCanSignMeaning, verifyElnSignature, verifyElnRecordSnapshot, verifyElnSample, verifyElnAuditTrail, exportElnAudit, verifyElnAuditExport, buildElnArchive, validateElnArchive, createZip, readZipEntries, type ElnActor, type ElnRole, type ElnPermission, type ElnSignatureMeaning, type ElnErrorCode, type ElnRecordSnapshot, type ElnSignature, type ElnSampleSnapshot, type ElnAuditEvent, type ElnArchiveOptions, type ElnArchiveValidation, } from "../../lab-eln/src/index.js";
export { buildFluorescenceTemplate, buildThermostabilityTemplate, getAssayTemplate, listAssayTemplates, runFluorescenceAssay, type AssayTemplateBuild, type AssayTemplateDefinition, type AssayTemplateMetadata, type AssayTemplateSummary, type FluorescenceInput, type FluorescenceSampleInput, } from "../../lab-assay/src/index.js";
export { SCHEDULE_OPTIMIZATION_SCHEMA, optimizeSchedule, validateScheduleOptimization, type ScheduleAssignment, type ScheduleHeuristic, type ScheduleOptimization, type ScheduleTask, } from "../../lab-optimize/src/index.js";
export { assertLabBenchmarkReport, runLabBenchmarks, validateLabBenchmarkReport, type LabBenchmarkReport, } from "../../lab-bench/src/index.js";
export { CONSOLE_NAME, CONSOLE_VERSION, buildInventory, createConsoleServer, renderConsolePage, scanArtifacts, type ConsoleServer, type ConsoleServerOptions, } from "../../lab-console/src/index.js";
export { AUDIT_EXPORT_SCHEMES, AUDIT_EXPORT_SIGNATURE_DOMAIN, LAB_PERMISSIONS, LAB_ROLES, LAB_ROLE_PERMISSIONS, TenantRegistry, authorize, exportAuditLog, permissionsFor, StaticEntitlementProvider, verifyAuditExport, type AuditAnchor, type AuditAnchorHook, type AuditAnchorInput, type AuditExportManifest, type AuditExportOptions, type AuditExportScheme, type AuditExportVerifyOptions, type EntitlementProvider, type LabPermission, type LabRole, type Principal, type SiteRecord, type TenantRecord, } from "../../lab-ops/src/index.js";
export { TRUST_KEY_STATUSES, TRUST_STORE_SCHEMA, resolveTrustedEd25519Keys, validateTrustStore, type LabTrustStore, type TrustKeyStatus, type TrustStoreKey, } from "../../lab-evidence/src/index.js";
export { ASSAY_FAMILIES, REFERENCE_PROTOCOL_CATALOG, ProtocolCatalogError, compileProtocolEntry, createProtocolCatalog, getProtocol, listProtocols, type AssayFamily, type ProtocolCatalog, type ProtocolCatalogEntry, type ProtocolFilter, type ProtocolSummary, } from "../../lab-protocols/src/index.js";
export { FLEET_REGISTRY_SCHEMA, FLEET_HEALTH_SCHEMA, FLEET_CALIBRATION_SCHEMA, FLEET_RELEASE_LEGACY_HMAC_SCHEME, FLEET_RELEASE_SCHEMA, FLEET_RELEASE_SIGNATURE_SCHEME, FLEET_ROLLBACK_SCHEMA, addFleetMember, aggregateFleetHealth, calibrationExpirySweep, compareSemver, createFleetRegistry, isSemver, parseSemver, planRollback, removeFleetMember, sealFleetRelease, validateFleetMember, validateFleetRegistry, validateFleetReleaseManifest, verifyFleetRelease, applyFleetRelease, rollbackFleetRelease, FileUpdateChannel, FleetUpdateAgent, createFleetUpdateState, loadFleetUpdateState, saveFleetUpdateState, restoreFleetUpdateState, validateFleetUpdateState, validateFleetRollbackPlan, type FleetCalibrationReport, type FleetEd25519Key, type FleetHealthReport, type FleetMember, type FleetRegistry, type FleetReleaseManifest, type FleetReleaseScheme, type FleetReleaseSealOptions, type FleetReleaseVerification, type FleetReleaseVerifyOptions, type FleetRollbackPlan, type FleetUpdateAgentReport, type FleetUpdateReport, type FleetUpdateResult, type FleetUpdateState, type ReleaseEntry, type SealedFleetRelease, type UpdateChannel, } from "../../lab-fleet/src/index.js";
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
export declare function loadWorkcell(path: string): Promise<LabWorkcell>;
export declare function loadProtocol(path: string): Promise<LabProtocol>;
export declare function verifyEvidenceFile(path: string, options?: CampaignVerificationOptions): Promise<CampaignVerificationResult>;
/** Write the four self-contained starter JSON files, refusing to overwrite. */
export declare function initWorkcell(dir: string): Promise<{
    readonly ok: true;
    readonly directory: string;
    readonly files: readonly string[];
}>;
export declare function runShadowRequest(request: ShadowCampaignInput): Promise<ShadowCampaignReport>;
export declare function runSupervisedRequest(request: SupervisedRequest): Promise<SupervisedAssayReport>;
/** Compile and simulate in memory; useful to callers that need incremental state. */
export declare function checkAndCompile(protocol: LabProtocol, workcell: LabWorkcell): ReturnType<typeof compileProtocol>;
export declare function simulateProtocol(protocol: LabProtocol, workcell: LabWorkcell): ReturnType<WorkcellSimulator["run"]>;
export declare function runOptimizationCampaign(request: OptimizationCampaignRequest): Promise<CampaignRunResult>;
export { SIMULATION_FAULT_TYPES, WorkcellSimulator, canonicalJson, simulateCompiledProtocol, verifyEventTrace, type SimulationActionStatus, type SimulationEvent, type SimulationFault, type SimulationFaultType, type SimulationInstrumentState, type SimulationOptions, type SimulationReport, type SimulationState, type SimulationStatus, } from "../../lab-sim/src/index.js";
export { AUDIT_EXPORT_SCHEMA, AUDIT_GENESIS_SHA256, CalibrationStore, InventoryStore, LAB_FEATURES, LabOpsError, ResourceScheduler, WorkcellRegistry, isLabPermission, isLabRole, roleGrants, validateSiteRecord, validateTenantRecord, type AuditChainLink, type AuditEntry, type AuditExport, type AuditExportVerification, type AuditJsonValue, type CalibrationInput, type EntitlementContext, type InstrumentAssignment, type InventoryKind, type InventoryRecord, type InventoryReservation, type LabFeature, type LabOpsErrorCode, type ReserveResourceInput, type SampleRegistration, type StaticEntitlementOptions, type StockRegistration, type WorkcellReady, } from "../../lab-ops/src/index.js";
export { DEFAULT_FLEET_REGISTRY_UPDATED_AT, DEFAULT_FLEET_UPDATE_STATE_UPDATED_AT, FLEET_UPDATE_AGENT_SCHEMA, FLEET_UPDATE_CHANNEL_SCHEMA, FLEET_UPDATE_REPORT_SCHEMA, FLEET_UPDATE_STATE_SCHEMA, FleetError, validateFleetUpdateChannelIndex, type FileUpdateChannelIndex, type FileUpdateChannelIndexRelease, type FileUpdateChannelOptions, type FleetApplyReleaseOptions, type FleetCalibrationBucket, type FleetCalibrationEntry, type FleetErrorCode, type FleetHealthState, type FleetHealthSummary, type FleetHmacKey, type FleetInstrumentHealth, type FleetMemberDriver, type FleetMemberHealth, type FleetRegistryOptions, type FleetReleaseMember, type FleetRollbackMember, type FleetRollbackReleaseOptions, type FleetUpdateAction, type FleetUpdateAgentAction, type FleetUpdateAgentHealthCheck, type FleetUpdateAgentOptions, type FleetUpdateApplied, type FleetUpdateRefused, type FleetUpdateStateMember, type FleetUpdateStateOptions, type Semver, } from "../../lab-fleet/src/index.js";
export { runCampaign, type CampaignInput, type CampaignInstrument, type CampaignRunResult, } from "../../lab-campaign/src/index.js";
export { ARTIFACT_CATEGORIES, CLI_USAGE, CONSOLE_PAGE_TITLE, DEFAULT_MAX_DEPTH, DEFAULT_MAX_FILE_BYTES, SCHEMA_CATEGORIES, SKIPPED_DIRECTORIES, classifySchema, main as runConsoleCli, parseCliArgs, resolveArtifactPath, resolveScanLimits, type ArtifactCategory, type ArtifactCounts, type ArtifactInventory, type CliOptions, type PathRejectionReason, type PathResolution, type ResolvedScanLimits, type ScanLimits, type ScannedArtifact, } from "../../lab-console/src/index.js";
export { LocalArtifactStore, type ArtifactPutInput, type ArtifactVerification, type StoredArtifact, } from "./artifacts.js";
export { LAB_ARTIFACT_INDEX_SCHEMA, LAB_ARTIFACT_SCHEMA } from "../../lab-contracts/src/index.js";
export { ELN_ENTRY_KINDS, ELN_RECORD_SCHEMA, ELN_SEAL_SCHEMA, appendElnEntry, createElnRecord, exportElnRecord, sealElnRecord, validateElnEntry, validateElnRecord, type CreateElnRecordInput, type ElnEntry, type ElnEntryKind, type ElnRecord, type ElnSeal, } from "./eln.js";
export { STANDARDS_FORMATS, STANDARDS_IMPORT_SCHEMA, importLadsFixture, importOpcUaFixture, importSila2Fixture, type ProtocolDraft, type StandardsConformance, type StandardsFormat, type StandardsImportResult, type StandardsImportSource, } from "./standards/index.js";
export { SWEEP_DEFAULT_CONCURRENCY, SWEEP_MAX_CONCURRENCY, SWEEP_MAX_GRID_RUNS, SWEEP_SPEC_SCHEMA, SWEEP_STOP_REASONS, SWEEP_SUMMARY_SCHEMA, SWEEP_SOLVER_KINDS, expandSweepGrid, renderSweepSvg, runSweep, validateSweepSpec, type SweepBudget, type SweepGridPoint, type SweepObjective, type SweepOutcome, type SweepRunEntry, type SweepRunOptions, type SweepSolverKind, type SweepSolverSpec, type SweepSpec, type SweepStopReason, type SweepSummary, } from "./sweep.js";
