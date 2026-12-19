/**
 * @dirgha/lab-console: a dependency-free, loopback-only, read-only operations
 * console over a directory of Dirgha Lab JSON artifacts.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export { CONSOLE_NAME, CONSOLE_VERSION } from "./version.js";
export {
  ARTIFACT_CATEGORIES,
  SCHEMA_CATEGORIES,
  classifySchema,
  type ArtifactCategory,
} from "./schema.js";
export {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILE_BYTES,
  SKIPPED_DIRECTORIES,
  buildInventory,
  resolveScanLimits,
  scanArtifacts,
  type ArtifactCounts,
  type ArtifactInventory,
  type ResolvedScanLimits,
  type ScanLimits,
  type ScannedArtifact,
} from "./scan.js";
export { resolveArtifactPath, type PathRejectionReason, type PathResolution } from "./paths.js";
export { CONSOLE_PAGE_TITLE, renderConsolePage } from "./page.js";
export {
  buildReportView,
  classifyEvidenceBadge,
  type EvidenceBadge,
  type EvidenceBadgeStatus,
  type EvidenceBadgeTone,
  type EvidenceReceiptView,
  type EvidenceReportView,
  type EvidenceVerificationLike,
  type GenericReportView,
  type ProtocolReportView,
  type ProtocolStepView,
  type ReportArtifactRef,
  type ReportEvent,
  type ReportView,
} from "./report.js";
export {
  createConsoleServer,
  type ConsoleServer,
  type ConsoleServerOptions,
  type ConsoleVerificationKeys,
} from "./server.js";
export { CLI_USAGE, main, parseCliArgs, type CliOptions } from "./cli.js";
