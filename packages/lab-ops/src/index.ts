/**
 * Offline, fail-closed operations for Dirgha Lab workcells.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export { CalibrationStore, type CalibrationInput } from "./calibration-store.js";
export { ResourceScheduler, type ReserveResourceInput } from "./resource-scheduler.js";
export {
  JobScheduler,
  type EnqueueJobInput,
  type JobRecord,
  type JobState,
} from "./job-scheduler.js";
export {
  InventoryStore,
  type InventoryKind,
  type InventoryRecord,
  type InventoryReservation,
  type SampleRegistration,
  type StockRegistration,
} from "./inventory-store.js";
export { WorkcellRegistry, type WorkcellReady } from "./workcell-registry.js";
export {
  TenantRegistry,
  validateSiteRecord,
  validateTenantRecord,
  type InstrumentAssignment,
  type SiteRecord,
  type TenantRecord,
} from "./tenancy.js";
export {
  LAB_PERMISSIONS,
  LAB_ROLES,
  LAB_ROLE_PERMISSIONS,
  authorize,
  isLabPermission,
  isLabRole,
  permissionsFor,
  roleGrants,
  type LabPermission,
  type LabRole,
  type Principal,
} from "./rbac.js";
export {
  AUDIT_EXPORT_SCHEMA,
  AUDIT_EXPORT_SCHEMES,
  AUDIT_EXPORT_SIGNATURE_DOMAIN,
  AUDIT_GENESIS_SHA256,
  exportAuditLog,
  verifyAuditExport,
  type AuditAnchor,
  type AuditAnchorHook,
  type AuditAnchorInput,
  type AuditChainLink,
  type AuditEntry,
  type AuditExport,
  type AuditExportManifest,
  type AuditExportOptions,
  type AuditExportScheme,
  type AuditExportVerification,
  type AuditExportVerifyOptions,
  type AuditJsonValue,
} from "./audit-export.js";
export {
  LAB_FEATURES,
  StaticEntitlementProvider,
  type EntitlementContext,
  type EntitlementProvider,
  type LabFeature,
  type StaticEntitlementOptions,
} from "./entitlements.js";
export { LabOpsError, type LabOpsErrorCode } from "./errors.js";
