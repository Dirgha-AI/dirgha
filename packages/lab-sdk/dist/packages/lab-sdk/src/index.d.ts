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
export { ELN_ROLES, ELN_PERMISSIONS, ELN_ROLE_PERMISSIONS, ELN_SIGNATURE_MEANINGS, ELN_MEANING_ROLE, ELN_MEANING_PERMISSION, ELN_RECORD_SCHEMA, ELN_SIGNATURE_SCHEMA, ELN_SAMPLE_SCHEMA, ELN_AUDIT_EVENT_SCHEMA, ELN_AUDIT_GENESIS_SHA256, ELN_MIMETYPE, ELN_ARCHIVE_MEDIA_TYPE, RO_CRATE_CONTEXT, RO_CRATE_PROFILE, ElnError, ElnStore, roleGrantsEln, permissionsForEln, roleCanSignMeaning, verifyElnSignature, verifyElnRecordSnapshot, verifyElnSample, verifyElnAuditTrail, exportElnAudit, verifyElnAuditExport, buildElnArchive, validateElnArchive, createZip, readZipEntries, type ElnActor, type ElnRole, type ElnPermission, type ElnSignatureMeaning, type ElnErrorCode, type ElnRecordSnapshot, type ElnSignature, type ElnSampleSnapshot, type ElnAuditEvent, type ElnArchiveOptions, type ElnArchiveValidation, type AuditExport, } from "../../lab-eln/src/index.js";
export { buildFluorescenceTemplate, buildThermostabilityTemplate, getAssayTemplate, listAssayTemplates, runFluorescenceAssay, type AssayTemplateBuild, type AssayTemplateDefinition, type AssayTemplateMetadata, type AssayTemplateSummary, type FluorescenceInput, type FluorescenceSampleInput, } from "../../lab-assay/src/index.js";
export { SCHEDULE_OPTIMIZATION_SCHEMA, optimizeSchedule, validateScheduleOptimization, type ScheduleAssignment, type ScheduleHeuristic, type ScheduleOptimization, type ScheduleTask, } from "../../lab-optimize/src/index.js";
export { assertLabBenchmarkReport, runLabBenchmarks, validateLabBenchmarkReport, type LabBenchmarkReport, } from "../../lab-bench/src/index.js";
export { CONSOLE_NAME, CONSOLE_VERSION, buildInventory, createConsoleServer, renderConsolePage, scanArtifacts, type ConsoleServer, type ConsoleServerOptions, } from "../../lab-console/src/index.js";
export { LAB_PERMISSIONS, LAB_ROLES, LAB_ROLE_PERMISSIONS, TenantRegistry, authorize, exportAuditLog, permissionsFor, StaticEntitlementProvider, verifyAuditExport, type AuditExportManifest, type EntitlementProvider, type LabPermission, type LabRole, type Principal, type SiteRecord, type TenantRecord, } from "../../lab-ops/src/index.js";
export { ASSAY_FAMILIES, REFERENCE_PROTOCOL_CATALOG, ProtocolCatalogError, compileProtocolEntry, createProtocolCatalog, getProtocol, listProtocols, type AssayFamily, type ProtocolCatalog, type ProtocolCatalogEntry, type ProtocolFilter, type ProtocolSummary, } from "../../lab-protocols/src/index.js";
export { FLEET_REGISTRY_SCHEMA, FLEET_HEALTH_SCHEMA, FLEET_CALIBRATION_SCHEMA, FLEET_RELEASE_SCHEMA, FLEET_ROLLBACK_SCHEMA, addFleetMember, aggregateFleetHealth, calibrationExpirySweep, compareSemver, createFleetRegistry, isSemver, parseSemver, planRollback, removeFleetMember, sealFleetRelease, validateFleetMember, validateFleetRegistry, validateFleetReleaseManifest, verifyFleetRelease, applyFleetRelease, rollbackFleetRelease, FileUpdateChannel, FleetUpdateAgent, createFleetUpdateState, loadFleetUpdateState, saveFleetUpdateState, restoreFleetUpdateState, validateFleetUpdateState, validateFleetRollbackPlan, type FleetCalibrationReport, type FleetHealthReport, type FleetMember, type FleetRegistry, type FleetReleaseManifest, type FleetReleaseVerification, type FleetRollbackPlan, type FleetUpdateAgentReport, type FleetUpdateReport, type FleetUpdateResult, type FleetUpdateState, type ReleaseEntry, type SealedFleetRelease, type UpdateChannel, } from "../../lab-fleet/src/index.js";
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
