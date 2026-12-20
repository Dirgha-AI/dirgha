/**
 * Named errors for the workflow/checkpoint contract (MO1).
 *
 * Every failure path is fail-closed and carries a stable machine-readable
 * `code` so callers can distinguish invalid contracts, unsupported
 * checkpoint versions and integrity failures without string matching.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export class WorkflowError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkflowError";
    this.code = code;
  }
}

export class WorkflowValidationError extends WorkflowError {
  constructor(message: string) {
    super("WORKFLOW_INVALID", message);
    this.name = "WorkflowValidationError";
  }
}

export class StepTimeoutError extends WorkflowError {
  readonly timeoutMs: number;
  constructor(stepId: string, timeoutMs: number) {
    super("STEP_TIMEOUT", `step "${stepId}" timed out after ${timeoutMs}ms`);
    this.name = "StepTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class StepApprovalRequiredError extends WorkflowError {
  readonly stepId: string;
  constructor(stepId: string) {
    super(
      "STEP_APPROVAL_REQUIRED",
      `step "${stepId}" requires approval but no approval hook was provided`,
    );
    this.name = "StepApprovalRequiredError";
    this.stepId = stepId;
  }
}

export class StepApprovalDeniedError extends WorkflowError {
  readonly stepId: string;
  constructor(stepId: string, reason?: string) {
    super(
      "STEP_APPROVAL_DENIED",
      `step "${stepId}" approval denied${reason ? `: ${reason}` : ""}`,
    );
    this.name = "StepApprovalDeniedError";
    this.stepId = stepId;
  }
}

export class StepOutputValidationError extends WorkflowError {
  readonly stepId: string;
  constructor(stepId: string, message: string) {
    super("STEP_OUTPUT_INVALID", `step "${stepId}" output invalid: ${message}`);
    this.name = "StepOutputValidationError";
    this.stepId = stepId;
  }
}

export class CheckpointError extends WorkflowError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "CheckpointError";
  }
}

export class CheckpointFormatError extends CheckpointError {
  constructor(message: string) {
    super("CHECKPOINT_FORMAT_INVALID", message);
    this.name = "CheckpointFormatError";
  }
}

export class UnsupportedCheckpointVersionError extends CheckpointError {
  readonly version: number;
  readonly supportedVersions: readonly number[];
  constructor(version: number, supportedVersions: readonly number[]) {
    super(
      "CHECKPOINT_VERSION_UNSUPPORTED",
      `unsupported checkpoint schema version ${version} (supported: ${supportedVersions.join(", ")})`,
    );
    this.name = "UnsupportedCheckpointVersionError";
    this.version = version;
    this.supportedVersions = supportedVersions;
  }
}

export class CheckpointIntegrityError extends CheckpointError {
  constructor(message: string) {
    super("CHECKPOINT_INTEGRITY_FAILED", message);
    this.name = "CheckpointIntegrityError";
  }
}
