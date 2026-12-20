/**
 * Release & Migration Captain (AV12) public surface.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export * from "./types.js";
export {
  ReleasePlanError,
  compareVersions,
  isValidVersion,
  normalizeVersion,
  planRelease,
} from "./planner.js";
export {
  ReleaseApprovalError,
  appendReleaseApproval,
  checkGitAllowlist,
  checkReleaseActionAllowlist,
  checkReleaseCommandAllowlist,
  classifyGitCommand,
  classifyReleaseCommand,
  createReleaseApprovalRecord,
  executeReleaseStep,
  loadReleaseApprovalsFromFile,
  readReleaseApprovals,
  releaseActionDigest,
  releaseActionInput,
  releaseActionToolName,
  releaseApprovalStorePath,
  verifyReleaseApproval,
  writeReleaseApprovals,
  writeSingleApprovalFile,
  type CreateReleaseApprovalInput,
  type ExecuteReleaseStepOptions,
  type ReleaseAllowlistOptions,
  type ReleaseApprovalVerifyOptions,
  type ReleaseCommandClassification,
} from "./approvals.js";
