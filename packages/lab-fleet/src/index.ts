/**
 * Offline fleet operations for Dirgha Lab: registry, health aggregation,
 * calibration sweeps, sealed releases and rollback planning.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export { FleetError, type FleetErrorCode } from "./errors.js";
export { compareSemver, isSemver, parseSemver, type Semver } from "./semver.js";
export { validateFleetMember, type FleetMember, type FleetMemberDriver } from "./member.js";
export {
  DEFAULT_FLEET_REGISTRY_UPDATED_AT,
  FLEET_REGISTRY_SCHEMA,
  addFleetMember,
  createFleetRegistry,
  removeFleetMember,
  validateFleetRegistry,
  type FleetRegistry,
  type FleetRegistryOptions,
} from "./registry.js";
export {
  FLEET_HEALTH_SCHEMA,
  aggregateFleetHealth,
  type FleetHealthReport,
  type FleetHealthState,
  type FleetHealthSummary,
  type FleetInstrumentHealth,
  type FleetMemberHealth,
} from "./health.js";
export {
  FLEET_CALIBRATION_SCHEMA,
  calibrationExpirySweep,
  type FleetCalibrationBucket,
  type FleetCalibrationEntry,
  type FleetCalibrationReport,
} from "./calibration.js";
export {
  FLEET_RELEASE_LEGACY_HMAC_SCHEME,
  FLEET_RELEASE_SCHEMA,
  FLEET_RELEASE_SIGNATURE_SCHEME,
  sealFleetRelease,
  validateFleetReleaseManifest,
  verifyFleetRelease,
  type FleetEd25519Key,
  type FleetHmacKey,
  type FleetReleaseManifest,
  type FleetReleaseMember,
  type FleetReleaseScheme,
  type FleetReleaseSealOptions,
  type FleetReleaseVerification,
  type FleetReleaseVerifyOptions,
  type SealedFleetRelease,
} from "./release.js";
export {
  FLEET_ROLLBACK_SCHEMA,
  planRollback,
  validateFleetRollbackPlan,
  type FleetRollbackMember,
  type FleetRollbackPlan,
} from "./rollback.js";
export {
  DEFAULT_FLEET_UPDATE_STATE_UPDATED_AT,
  FLEET_UPDATE_STATE_SCHEMA,
  createFleetUpdateState,
  loadFleetUpdateState,
  restoreFleetUpdateState,
  saveFleetUpdateState,
  validateFleetUpdateState,
  type FleetUpdateState,
  type FleetUpdateStateMember,
  type FleetUpdateStateOptions,
} from "./state.js";
export {
  FLEET_UPDATE_REPORT_SCHEMA,
  applyFleetRelease,
  rollbackFleetRelease,
  type FleetApplyReleaseOptions,
  type FleetRollbackReleaseOptions,
  type FleetUpdateAction,
  type FleetUpdateApplied,
  type FleetUpdateRefused,
  type FleetUpdateReport,
  type FleetUpdateResult,
} from "./update.js";
export {
  FLEET_UPDATE_CHANNEL_SCHEMA,
  FileUpdateChannel,
  validateFleetUpdateChannelIndex,
  type FileUpdateChannelIndex,
  type FileUpdateChannelIndexRelease,
  type FileUpdateChannelOptions,
  type ReleaseEntry,
  type UpdateChannel,
} from "./channel.js";
export {
  FLEET_UPDATE_AGENT_SCHEMA,
  FleetUpdateAgent,
  type FleetUpdateAgentAction,
  type FleetUpdateAgentHealthCheck,
  type FleetUpdateAgentOptions,
  type FleetUpdateAgentReport,
} from "./agent.js";
export {
  FLEET_ROLLBACK_DRILL_SCHEMA,
  runFleetRollbackDrill,
  type FleetRollbackDrillChecks,
  type FleetRollbackDrillInput,
  type FleetRollbackDrillReport,
} from "./drill.js";
