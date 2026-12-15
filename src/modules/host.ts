/**
 * Standalone, fail-closed lifecycle host for Dirgha modules.
 *
 * This module deliberately has no dependency on the agent loop, tool executor,
 * CLI, or receipt ledger. A later core action pipeline can compose the returned
 * decisions and create the canonical receipt.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { composeDecisions, isDecision, type Decision } from "./decisions.js";
import {
  MODULE_API_VERSION,
  validateActionContext,
  validateActionResult,
  validateEvidenceBundle,
  validateEvidenceReference,
  validateModuleManifest,
  type ActionContext,
  type ActionResult,
  type DirghaModule,
  type EvidenceBundle,
  type EvidenceReference,
  type ModuleCallContext,
  type ModuleDecision,
  type ModuleEvidence,
  type ModuleHealth,
  type ModuleManifest,
  type VerificationResult,
} from "./contracts.js";

const DEFAULT_TIMEOUT_MS = 5_000;

export type ModuleOperation =
  | "init"
  | "health"
  | "beforeAction"
  | "afterAction"
  | "verifyEvidence"
  | "shutdown";

export type ModuleFailureCode =
  | "HOST_NOT_INITIALIZED"
  | "HOST_SHUTDOWN"
  | "INVALID_ACTION_CONTEXT"
  | "INVALID_ACTION_RESULT"
  | "INVALID_EVIDENCE_BUNDLE"
  | "REQUIRED_MODULE_MISSING"
  | "MODULE_NOT_READY"
  | "MODULE_UNHEALTHY"
  | "MODULE_TIMEOUT"
  | "MODULE_THREW"
  | "MODULE_MALFORMED_RESPONSE"
  | "NO_MODULES"
  | "NO_DECISION_MODULES"
  | "NO_VERIFIER";

export interface ModuleFailure {
  readonly module: string | null;
  readonly operation: ModuleOperation;
  readonly code: ModuleFailureCode;
  readonly message: string;
  readonly durationMs?: number;
}

export interface ModuleEvaluation {
  readonly module: string;
  readonly version: string;
  readonly decision: Decision;
  readonly reasonCode: string;
  readonly obligations: readonly unknown[];
  readonly evidenceRefs: readonly EvidenceReference[];
  readonly durationMs: number;
}

export interface BeforeActionResult {
  readonly decision: Decision;
  readonly reasonCode: string;
  readonly obligations: readonly unknown[];
  readonly evidenceRefs: readonly EvidenceReference[];
  readonly evaluations: readonly ModuleEvaluation[];
  readonly failures: readonly ModuleFailure[];
}

export interface ModuleEvidenceEvaluation {
  readonly module: string;
  readonly version: string;
  readonly reasonCode: string;
  readonly evidenceRefs: readonly EvidenceReference[];
  readonly observations: readonly unknown[];
  readonly durationMs: number;
}

export interface AfterActionResult {
  readonly ok: boolean;
  readonly reasonCode: string;
  readonly evidenceRefs: readonly EvidenceReference[];
  readonly observations: readonly unknown[];
  readonly evaluations: readonly ModuleEvidenceEvaluation[];
  readonly failures: readonly ModuleFailure[];
}

export interface ModuleVerificationEvaluation {
  readonly module: string;
  readonly version: string;
  readonly valid: boolean;
  readonly reasonCode: string;
  readonly checks: readonly unknown[];
  readonly evidenceRefs: readonly EvidenceReference[];
  readonly durationMs: number;
}

export interface HostVerificationResult {
  readonly valid: boolean;
  readonly reasonCode: string;
  readonly verifications: readonly ModuleVerificationEvaluation[];
  readonly failures: readonly ModuleFailure[];
}

export type ModuleLifecycleState =
  | "registered"
  | "initializing"
  | "ready"
  | "failed"
  | "shutdown";

export interface ModuleLifecycleStatus {
  readonly name: string;
  readonly version: string;
  readonly state: ModuleLifecycleState;
  readonly health?: ModuleHealth;
}

export interface ModuleInitializationResult {
  readonly ok: boolean;
  readonly modules: readonly ModuleLifecycleStatus[];
  readonly failures: readonly ModuleFailure[];
}

export interface ModuleShutdownStatus {
  readonly name: string;
  readonly called: boolean;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly failure?: ModuleFailure;
}

export interface ModuleShutdownResult {
  readonly ok: boolean;
  readonly modules: readonly ModuleShutdownStatus[];
  readonly failures: readonly ModuleFailure[];
}

export interface ModuleHostHealth {
  readonly healthy: boolean;
  readonly modules: readonly ModuleLifecycleStatus[];
  readonly failures: readonly ModuleFailure[];
}

export interface ModuleHostOptions {
  readonly modules?: readonly DirghaModule[];
  readonly requiredModules?: readonly string[];
  readonly defaultTimeoutMs?: number;
  readonly timeouts?: Partial<Record<ModuleOperation, number>>;
  /** Defaults to `${process.platform}-${process.arch}`. */
  readonly platform?: string;
}

export interface RegisterModuleOptions {
  readonly required?: boolean;
}

export type ModuleHostState = "new" | "initializing" | "ready" | "failed" | "shutdown";

interface ModuleRecord {
  readonly module: DirghaModule;
  readonly manifest: ModuleManifest;
  state: ModuleLifecycleState;
  health?: ModuleHealth;
  initializationFailure?: ModuleFailure;
}

interface Availability {
  readonly ready: readonly ModuleRecord[];
  readonly unavailable: ReadonlyArray<{
    readonly record: ModuleRecord;
    readonly failure: ModuleFailure;
  }>;
  readonly failures: readonly ModuleFailure[];
}

type InvocationOutcome<T> =
  | { readonly ok: true; readonly value: T; readonly durationMs: number }
  | { readonly ok: false; readonly failure: ModuleFailure };

type HealthOutcome =
  | { readonly ok: true; readonly health: ModuleHealth; readonly durationMs: number }
  | { readonly ok: false; readonly failure: ModuleFailure };

class ModuleTimeoutError extends Error {
  constructor(
    readonly moduleName: string,
    readonly operation: ModuleOperation,
    readonly timeoutMs: number,
  ) {
    super(`Module "${moduleName}" ${operation} timed out after ${timeoutMs}ms`);
    this.name = "ModuleTimeoutError";
  }
}

class MalformedResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedResponseError";
  }
}

class InputValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputValidationError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 1_000 ? `${message.slice(0, 997)}...` : message;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== "object" || value === null) return value;
  const object = value as object;
  if (seen.has(object)) return value;
  seen.add(object);
  Object.freeze(object);
  for (const key of Object.keys(object)) {
    deepFreeze((object as Record<string, unknown>)[key], seen);
  }
  return value;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function normalizeHealth(value: unknown): ModuleHealth {
  if (!isObject(value) || typeof value.healthy !== "boolean") {
    throw new MalformedResponseError("health must be an object with a boolean healthy field");
  }
  if (value.message !== undefined) {
    if (typeof value.message !== "string" || value.message.trim().length === 0) {
      throw new MalformedResponseError("health.message must be a non-empty string");
    }
  }
  if (value.details !== undefined && !isObject(value.details)) {
    throw new MalformedResponseError("health.details must be an object");
  }

  return clone({
    healthy: value.healthy,
    ...(value.message !== undefined ? { message: value.message as string } : {}),
    ...(value.details !== undefined
      ? { details: value.details as Record<string, unknown> }
      : {}),
  });
}

function normalizeEvidenceRefs(value: unknown, field: string): EvidenceReference[] {
  if (!Array.isArray(value)) {
    throw new MalformedResponseError(`${field} must be an array`);
  }
  value.forEach((entry, index) => {
    const errors = validateEvidenceReference(entry, `${field}[${index}]`);
    if (errors.length > 0) throw new MalformedResponseError(errors.join("; "));
  });
  return clone(value) as EvidenceReference[];
}

function normalizeDecision(value: unknown): Required<Pick<ModuleDecision, "decision">> &
  Pick<ModuleDecision, "reasonCode" | "obligations" | "evidenceRefs"> {
  if (!isObject(value) || !isDecision(value.decision)) {
    throw new MalformedResponseError(
      'beforeAction must return an object with a canonical "decision" field',
    );
  }
  if (
    value.reasonCode !== undefined &&
    (typeof value.reasonCode !== "string" || value.reasonCode.trim().length === 0)
  ) {
    throw new MalformedResponseError("decision.reasonCode must be a non-empty string");
  }
  if (value.obligations !== undefined && !Array.isArray(value.obligations)) {
    throw new MalformedResponseError("decision.obligations must be an array");
  }

  return {
    decision: value.decision,
    reasonCode: (value.reasonCode as string | undefined) ?? `MODULE_${value.decision}`,
    obligations: clone((value.obligations ?? []) as unknown[]),
    evidenceRefs: normalizeEvidenceRefs(value.evidenceRefs ?? [], "decision.evidenceRefs"),
  };
}

function normalizeModuleEvidence(value: unknown): Required<Pick<ModuleEvidence, "evidenceRefs">> &
  Pick<ModuleEvidence, "reasonCode" | "observations"> {
  if (!isObject(value)) {
    throw new MalformedResponseError("afterAction must return an evidence object");
  }
  if (
    value.reasonCode !== undefined &&
    (typeof value.reasonCode !== "string" || value.reasonCode.trim().length === 0)
  ) {
    throw new MalformedResponseError("evidence.reasonCode must be a non-empty string");
  }
  if (value.observations !== undefined && !Array.isArray(value.observations)) {
    throw new MalformedResponseError("evidence.observations must be an array");
  }

  return {
    reasonCode: (value.reasonCode as string | undefined) ?? "MODULE_EVIDENCE_RECORDED",
    evidenceRefs: normalizeEvidenceRefs(value.evidenceRefs, "evidence.evidenceRefs"),
    observations: clone((value.observations ?? []) as unknown[]),
  };
}

function normalizeVerification(value: unknown): Required<Pick<VerificationResult, "valid">> &
  Pick<VerificationResult, "reasonCode" | "checks" | "evidenceRefs"> {
  if (!isObject(value) || typeof value.valid !== "boolean") {
    throw new MalformedResponseError(
      'verifyEvidence must return an object with a boolean "valid" field',
    );
  }
  if (
    value.reasonCode !== undefined &&
    (typeof value.reasonCode !== "string" || value.reasonCode.trim().length === 0)
  ) {
    throw new MalformedResponseError("verification.reasonCode must be a non-empty string");
  }
  if (value.checks !== undefined && !Array.isArray(value.checks)) {
    throw new MalformedResponseError("verification.checks must be an array");
  }

  return {
    valid: value.valid,
    reasonCode: (value.reasonCode as string | undefined) ??
      (value.valid ? "MODULE_EVIDENCE_VALID" : "MODULE_EVIDENCE_INVALID"),
    checks: clone((value.checks ?? []) as unknown[]),
    evidenceRefs: normalizeEvidenceRefs(value.evidenceRefs ?? [], "verification.evidenceRefs"),
  };
}

function composedReasonCode(decision: Decision, failures: readonly ModuleFailure[]): string {
  if (decision === "INDETERMINATE" && failures.length > 0) {
    return failures[0]!.code;
  }
  return `MODULES_${decision}`;
}

function validateTimeout(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive finite number`);
  }
}

export class ModuleHost {
  private readonly records = new Map<string, ModuleRecord>();
  private readonly requiredModules = new Set<string>();
  private readonly defaultTimeoutMs: number;
  private readonly timeouts: Partial<Record<ModuleOperation, number>>;
  private readonly platform: string;
  private readonly activeOperations = new Set<Promise<unknown>>();

  private state: ModuleHostState = "new";
  private initializationPromise?: Promise<ModuleInitializationResult>;
  private shutdownPromise?: Promise<ModuleShutdownResult>;
  private closing = false;

  constructor(options: ModuleHostOptions = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    validateTimeout(this.defaultTimeoutMs, "defaultTimeoutMs");
    this.platform = options.platform ?? `${process.platform}-${process.arch}`;

    this.timeouts = {};
    for (const operation of [
      "init",
      "health",
      "beforeAction",
      "afterAction",
      "verifyEvidence",
      "shutdown",
    ] as const) {
      const value = options.timeouts?.[operation];
      if (value !== undefined) {
        validateTimeout(value, `timeouts.${operation}`);
        this.timeouts[operation] = value;
      }
    }

    for (const name of options.requiredModules ?? []) {
      this.requireModule(name);
    }
    for (const module of options.modules ?? []) {
      this.register(module);
    }
  }

  register(module: DirghaModule, options: RegisterModuleOptions = {}): this {
    if (this.state !== "new" || this.closing) {
      throw new Error("Modules must be registered before initialization or shutdown");
    }
    if (!module || typeof module.manifest !== "function" || typeof module.init !== "function") {
      throw new Error("A module must implement manifest() and init()");
    }
    for (const hook of [
      "beforeAction",
      "afterAction",
      "verifyEvidence",
      "health",
      "shutdown",
    ] as const) {
      if (module[hook] !== undefined && typeof module[hook] !== "function") {
        throw new Error(`Module hook ${hook} must be a function when provided`);
      }
    }

    let manifest: ModuleManifest;
    try {
      manifest = module.manifest();
    } catch (error) {
      throw new Error(`Module manifest() threw: ${errorMessage(error)}`);
    }
    const manifestErrors = validateModuleManifest(manifest);
    if (manifestErrors.length > 0) {
      const name = isObject(manifest) && typeof manifest.name === "string"
        ? ` "${manifest.name}"`
        : "";
      throw new Error(`Invalid module manifest${name}: ${manifestErrors.join("; ")}`);
    }
    if (manifest.apiVersion !== MODULE_API_VERSION) {
      throw new Error(
        `Module "${manifest.name}" uses API ${manifest.apiVersion}; host supports API ${MODULE_API_VERSION}`,
      );
    }
    if (this.records.has(manifest.name)) {
      throw new Error(`Module "${manifest.name}" is already registered`);
    }
    if (typeof module.beforeAction === "function" && manifest.decisionOwnership.length === 0) {
      throw new Error(`Module "${manifest.name}" must declare decisionOwnership for beforeAction`);
    }

    let snapshot: ModuleManifest;
    try {
      snapshot = deepFreeze(clone(manifest));
    } catch (error) {
      throw new Error(`Module "${manifest.name}" manifest is not cloneable: ${errorMessage(error)}`);
    }

    this.records.set(snapshot.name, {
      module,
      manifest: snapshot,
      state: "registered",
    });
    if (options.required) this.requiredModules.add(snapshot.name);
    return this;
  }

  requireModule(name: string): this {
    if (this.state !== "new" || this.closing) {
      throw new Error("Required modules must be declared before initialization or shutdown");
    }
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new Error("Required module name must be a non-empty string");
    }
    this.requiredModules.add(name);
    return this;
  }

  listModules(): readonly ModuleManifest[] {
    return [...this.records.values()].map((record) => record.manifest);
  }

  initialize(): Promise<ModuleInitializationResult> {
    if (this.closing || this.state === "shutdown") {
      return Promise.resolve({
        ok: false,
        modules: [],
        failures: [this.hostFailure("init", "HOST_SHUTDOWN", "Module host is shut down")],
      });
    }
    if (this.initializationPromise) return this.initializationPromise;

    this.state = "initializing";
    this.initializationPromise = this.track(this.performInitialization());
    return this.initializationPromise;
  }

  init(): Promise<ModuleInitializationResult> {
    return this.initialize();
  }

  beforeAction(context: ActionContext): Promise<BeforeActionResult> {
    return this.track(this.performBeforeAction(context));
  }

  afterAction(context: ActionContext, result: ActionResult): Promise<AfterActionResult> {
    return this.track(this.performAfterAction(context, result));
  }

  verifyEvidence(bundle: EvidenceBundle): Promise<HostVerificationResult> {
    return this.track(this.performVerification(bundle));
  }

  health(): Promise<ModuleHostHealth> {
    return this.track(this.performHealth());
  }

  shutdown(): Promise<ModuleShutdownResult> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.closing = true;
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    this.activeOperations.add(operation);
    void operation.then(
      () => this.activeOperations.delete(operation),
      () => this.activeOperations.delete(operation),
    );
    return operation;
  }

  private hostFailure(
    operation: ModuleOperation,
    code: ModuleFailureCode,
    message: string,
  ): ModuleFailure {
    return { module: null, operation, code, message };
  }

  private timeoutFor(operation: ModuleOperation, manifest?: ModuleManifest): number {
    const explicit = this.timeouts[operation];
    if (explicit !== undefined) return explicit;
    if (operation === "init" && manifest && manifest.resources.startupBudgetMs > 0) {
      return manifest.resources.startupBudgetMs;
    }
    return this.defaultTimeoutMs;
  }

  private async invokeModule<T>(
    record: ModuleRecord,
    operation: ModuleOperation,
    timeoutMs: number,
    invoke: (call: ModuleCallContext) => T | Promise<T>,
  ): Promise<InvocationOutcome<T>> {
    const started = Date.now();
    const controller = new AbortController();
    const call: ModuleCallContext = { signal: controller.signal, timeoutMs };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new ModuleTimeoutError(record.manifest.name, operation, timeoutMs);
        controller.abort(error);
        reject(error);
      }, timeoutMs);
    });

    try {
      const value = await Promise.race([
        Promise.resolve().then(() => invoke(call)),
        timeout,
      ]);
      return { ok: true, value, durationMs: Math.max(0, Date.now() - started) };
    } catch (error) {
      if (error instanceof ModuleTimeoutError) {
        return {
          ok: false,
          failure: {
            module: record.manifest.name,
            operation,
            code: "MODULE_TIMEOUT",
            message: error.message,
            durationMs: Math.max(0, Date.now() - started),
          },
        };
      }
      return {
        ok: false,
        failure: {
          module: record.manifest.name,
          operation,
          code: "MODULE_THREW",
          message: `Module "${record.manifest.name}" ${operation} threw: ${errorMessage(error)}`,
          durationMs: Math.max(0, Date.now() - started),
        },
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private malformedFailure(
    record: ModuleRecord,
    operation: ModuleOperation,
    error: unknown,
    durationMs?: number,
  ): ModuleFailure {
    return {
      module: record.manifest.name,
      operation,
      code: "MODULE_MALFORMED_RESPONSE",
      message: `Module "${record.manifest.name}" returned a malformed ${operation} response: ${errorMessage(error)}`,
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  private async performInitialization(): Promise<ModuleInitializationResult> {
    const failures: ModuleFailure[] = [];
    failures.push(...this.missingRequiredFailures("init"));

    for (const record of this.records.values()) {
      record.state = "initializing";
      const timeoutMs = this.timeoutFor("init", record.manifest);
      const outcome = await this.invokeModule(
        record,
        "init",
        timeoutMs,
        (call) => record.module.init({
          apiVersion: MODULE_API_VERSION,
          platform: this.platform,
          signal: call.signal,
        }),
      );
      if (!outcome.ok) {
        record.state = "failed";
        record.initializationFailure = outcome.failure;
        failures.push(outcome.failure);
        continue;
      }

      let health: ModuleHealth;
      try {
        health = normalizeHealth(outcome.value);
      } catch (error) {
        const failure = this.malformedFailure(record, "init", error, outcome.durationMs);
        record.state = "failed";
        record.initializationFailure = failure;
        failures.push(failure);
        continue;
      }

      record.health = health;
      if (!health.healthy) {
        const failure: ModuleFailure = {
          module: record.manifest.name,
          operation: "init",
          code: "MODULE_UNHEALTHY",
          message: `Module "${record.manifest.name}" init reported unhealthy${
            health.message ? `: ${health.message}` : ""
          }`,
          durationMs: outcome.durationMs,
        };
        record.state = "failed";
        record.initializationFailure = failure;
        failures.push(failure);
        continue;
      }
      record.state = "ready";
    }

    this.state = failures.length === 0 ? "ready" : "failed";
    return {
      ok: failures.length === 0,
      modules: this.lifecycleStatuses(),
      failures,
    };
  }

  private missingRequiredFailures(operation: ModuleOperation): ModuleFailure[] {
    const failures: ModuleFailure[] = [];
    for (const name of this.requiredModules) {
      if (!this.records.has(name)) {
        failures.push({
          module: name,
          operation,
          code: "REQUIRED_MODULE_MISSING",
          message: `Required module "${name}" is not registered`,
        });
      }
    }
    return failures;
  }

  private async checkHealth(record: ModuleRecord): Promise<HealthOutcome> {
    if (!record.module.health) {
      if (!record.health) {
        return {
          ok: false,
          failure: this.malformedFailure(
            record,
            "health",
            "module has no health hook or successful init health",
          ),
        };
      }
      if (!record.health.healthy) {
        return {
          ok: false,
          failure: {
            module: record.manifest.name,
            operation: "health",
            code: "MODULE_UNHEALTHY",
            message: `Module "${record.manifest.name}" is unhealthy${
              record.health.message ? `: ${record.health.message}` : ""
            }`,
          },
        };
      }
      return { ok: true, health: record.health, durationMs: 0 };
    }

    const outcome = await this.invokeModule(
      record,
      "health",
      this.timeoutFor("health"),
      (call) => record.module.health!(call),
    );
    if (!outcome.ok) return outcome;

    let health: ModuleHealth;
    try {
      health = normalizeHealth(outcome.value);
    } catch (error) {
      return {
        ok: false,
        failure: this.malformedFailure(record, "health", error, outcome.durationMs),
      };
    }
    record.health = health;
    if (!health.healthy) {
      return {
        ok: false,
        failure: {
          module: record.manifest.name,
          operation: "health",
          code: "MODULE_UNHEALTHY",
          message: `Module "${record.manifest.name}" health check failed${
            health.message ? `: ${health.message}` : ""
          }`,
          durationMs: outcome.durationMs,
        },
      };
    }
    return { ok: true, health, durationMs: outcome.durationMs };
  }

  private async inspectAvailability(operation: ModuleOperation): Promise<Availability> {
    const failures: ModuleFailure[] = this.missingRequiredFailures(operation);
    const ready: ModuleRecord[] = [];
    const unavailable: Array<{ record: ModuleRecord; failure: ModuleFailure }> = [];

    if (this.records.size === 0) {
      failures.push(this.hostFailure(operation, "NO_MODULES", "No modules are registered"));
    }

    for (const record of this.records.values()) {
      if (record.state !== "ready") {
        const failure = record.initializationFailure ?? {
          module: record.manifest.name,
          operation: "init",
          code: "MODULE_NOT_READY" as const,
          message: `Module "${record.manifest.name}" is not ready`,
        };
        failures.push(failure);
        unavailable.push({ record, failure });
        continue;
      }
      ready.push(record);
    }

    const healthy: ModuleRecord[] = [];
    for (const record of ready) {
      const outcome = await this.checkHealth(record);
      if (outcome.ok) {
        healthy.push(record);
      } else {
        failures.push(outcome.failure);
        unavailable.push({ record, failure: outcome.failure });
      }
    }

    return { ready: healthy, unavailable, failures };
  }

  private lifecycleStatuses(): ModuleLifecycleStatus[] {
    return [...this.records.values()].map((record) => ({
      name: record.manifest.name,
      version: record.manifest.version,
      state: record.state,
      ...(record.health !== undefined ? { health: record.health } : {}),
    }));
  }

  private freezeClone<T>(value: T, label: string): T {
    try {
      return deepFreeze(clone(value));
    } catch (error) {
      throw new InputValidationError(`${label} is not cloneable: ${errorMessage(error)}`);
    }
  }

  private freezeActionContext(context: unknown): ActionContext {
    const errors = validateActionContext(context);
    if (errors.length > 0) {
      throw new InputValidationError(errors.join("; "));
    }
    return this.freezeClone(context as ActionContext, "action context");
  }

  private failedEvaluation(record: ModuleRecord, failure: ModuleFailure): ModuleEvaluation {
    return {
      module: record.manifest.name,
      version: record.manifest.version,
      decision: "INDETERMINATE",
      reasonCode: failure.code,
      obligations: [],
      evidenceRefs: [],
      durationMs: failure.durationMs ?? 0,
    };
  }

  private emptyBeforeResult(failure: ModuleFailure): BeforeActionResult {
    return {
      decision: "INDETERMINATE",
      reasonCode: failure.code,
      obligations: [],
      evidenceRefs: [],
      evaluations: [],
      failures: [failure],
    };
  }

  private async performBeforeAction(context: ActionContext): Promise<BeforeActionResult> {
    if (this.closing || this.state === "shutdown") {
      return this.emptyBeforeResult(
        this.hostFailure("beforeAction", "HOST_SHUTDOWN", "Module host is shut down"),
      );
    }
    if (this.state === "new") {
      return this.emptyBeforeResult(
        this.hostFailure("beforeAction", "HOST_NOT_INITIALIZED", "Module host is not initialized"),
      );
    }
    if (this.state === "initializing" && this.initializationPromise) {
      await this.initializationPromise;
    }

    let action: ActionContext;
    try {
      action = this.freezeActionContext(context);
    } catch (error) {
      return this.emptyBeforeResult({
        module: null,
        operation: "beforeAction",
        code: "INVALID_ACTION_CONTEXT",
        message: `Invalid action context: ${errorMessage(error)}`,
      });
    }

    const availability = await this.inspectAvailability("beforeAction");
    const failures: ModuleFailure[] = [...availability.failures];
    const evaluations: ModuleEvaluation[] = [];
    const decisions: Decision[] = [];

    for (const { record, failure } of availability.unavailable) {
      if (record.module.beforeAction) {
        evaluations.push(this.failedEvaluation(record, failure));
      }
    }

    for (const record of availability.ready) {
      if (!record.module.beforeAction) continue;
      const outcome = await this.invokeModule(
        record,
        "beforeAction",
        this.timeoutFor("beforeAction"),
        (call) => record.module.beforeAction!(action, call),
      );
      if (!outcome.ok) {
        failures.push(outcome.failure);
        evaluations.push(this.failedEvaluation(record, outcome.failure));
        continue;
      }

      let decision: ReturnType<typeof normalizeDecision>;
      try {
        decision = normalizeDecision(outcome.value);
      } catch (error) {
        const failure = this.malformedFailure(record, "beforeAction", error, outcome.durationMs);
        failures.push(failure);
        evaluations.push(this.failedEvaluation(record, failure));
        continue;
      }

      decisions.push(decision.decision);
      evaluations.push({
        module: record.manifest.name,
        version: record.manifest.version,
        decision: decision.decision,
        reasonCode: decision.reasonCode ?? `MODULE_${decision.decision}`,
        obligations: decision.obligations ?? [],
        evidenceRefs: decision.evidenceRefs ?? [],
        durationMs: outcome.durationMs,
      });
    }

    const decisionModuleCount = [...this.records.values()].filter(
      (record) => typeof record.module.beforeAction === "function",
    ).length;
    if (decisionModuleCount === 0 && failures.length === 0) {
      failures.push(
        this.hostFailure("beforeAction", "NO_DECISION_MODULES", "No module implements beforeAction"),
      );
    }

    decisions.push(...failures.map((): Decision => "INDETERMINATE"));
    const decision = composeDecisions(decisions);
    return {
      decision,
      reasonCode: composedReasonCode(decision, failures),
      obligations: evaluations.flatMap((evaluation) => [...evaluation.obligations]),
      evidenceRefs: evaluations.flatMap((evaluation) => [...evaluation.evidenceRefs]),
      evaluations,
      failures,
    };
  }

  private async performAfterAction(
    context: ActionContext,
    result: ActionResult,
  ): Promise<AfterActionResult> {
    if (this.closing || this.state === "shutdown") {
      return {
        ok: false,
        reasonCode: "HOST_SHUTDOWN",
        evidenceRefs: [],
        observations: [],
        evaluations: [],
        failures: [this.hostFailure("afterAction", "HOST_SHUTDOWN", "Module host is shut down")],
      };
    }
    if (this.state === "new") {
      return {
        ok: false,
        reasonCode: "HOST_NOT_INITIALIZED",
        evidenceRefs: [],
        observations: [],
        evaluations: [],
        failures: [
          this.hostFailure("afterAction", "HOST_NOT_INITIALIZED", "Module host is not initialized"),
        ],
      };
    }
    if (this.state === "initializing" && this.initializationPromise) {
      await this.initializationPromise;
    }

    let action: ActionContext;
    try {
      action = this.freezeActionContext(context);
    } catch (error) {
      return {
        ok: false,
        reasonCode: "INVALID_ACTION_CONTEXT",
        evidenceRefs: [],
        observations: [],
        evaluations: [],
        failures: [{
          module: null,
          operation: "afterAction",
          code: "INVALID_ACTION_CONTEXT",
          message: `Invalid action context: ${errorMessage(error)}`,
        }],
      };
    }

    const resultErrors = validateActionResult(result);
    if (resultErrors.length > 0) {
      return {
        ok: false,
        reasonCode: "INVALID_ACTION_RESULT",
        evidenceRefs: [],
        observations: [],
        evaluations: [],
        failures: [{
          module: null,
          operation: "afterAction",
          code: "INVALID_ACTION_RESULT",
          message: `Invalid action result: ${resultErrors.join("; ")}`,
        }],
      };
    }

    let frozenResult: ActionResult;
    try {
      frozenResult = this.freezeClone(result, "action result");
    } catch (error) {
      return {
        ok: false,
        reasonCode: "INVALID_ACTION_RESULT",
        evidenceRefs: [],
        observations: [],
        evaluations: [],
        failures: [{
          module: null,
          operation: "afterAction",
          code: "INVALID_ACTION_RESULT",
          message: `Invalid action result: ${errorMessage(error)}`,
        }],
      };
    }

    const availability = await this.inspectAvailability("afterAction");
    const failures: ModuleFailure[] = [...availability.failures];
    const evaluations: ModuleEvidenceEvaluation[] = [];

    for (const record of availability.ready) {
      if (!record.module.afterAction) continue;
      const outcome = await this.invokeModule(
        record,
        "afterAction",
        this.timeoutFor("afterAction"),
        (call) => record.module.afterAction!(action, frozenResult, call),
      );
      if (!outcome.ok) {
        failures.push(outcome.failure);
        continue;
      }

      let evidence: ReturnType<typeof normalizeModuleEvidence>;
      try {
        evidence = normalizeModuleEvidence(outcome.value);
      } catch (error) {
        failures.push(this.malformedFailure(record, "afterAction", error, outcome.durationMs));
        continue;
      }
      evaluations.push({
        module: record.manifest.name,
        version: record.manifest.version,
        reasonCode: evidence.reasonCode ?? "MODULE_EVIDENCE_RECORDED",
        evidenceRefs: evidence.evidenceRefs,
        observations: evidence.observations ?? [],
        durationMs: outcome.durationMs,
      });
    }

    return {
      ok: failures.length === 0,
      reasonCode: failures[0]?.code ?? "MODULE_EVIDENCE_RECORDED",
      evidenceRefs: evaluations.flatMap((evaluation) => [...evaluation.evidenceRefs]),
      observations: evaluations.flatMap((evaluation) => [...evaluation.observations]),
      evaluations,
      failures,
    };
  }

  private async performVerification(bundle: EvidenceBundle): Promise<HostVerificationResult> {
    if (this.closing || this.state === "shutdown") {
      return {
        valid: false,
        reasonCode: "HOST_SHUTDOWN",
        verifications: [],
        failures: [this.hostFailure("verifyEvidence", "HOST_SHUTDOWN", "Module host is shut down")],
      };
    }
    if (this.state === "new") {
      return {
        valid: false,
        reasonCode: "HOST_NOT_INITIALIZED",
        verifications: [],
        failures: [
          this.hostFailure("verifyEvidence", "HOST_NOT_INITIALIZED", "Module host is not initialized"),
        ],
      };
    }
    if (this.state === "initializing" && this.initializationPromise) {
      await this.initializationPromise;
    }

    const bundleErrors = validateEvidenceBundle(bundle);
    if (bundleErrors.length > 0) {
      return {
        valid: false,
        reasonCode: "INVALID_EVIDENCE_BUNDLE",
        verifications: [],
        failures: [{
          module: null,
          operation: "verifyEvidence",
          code: "INVALID_EVIDENCE_BUNDLE",
          message: `Invalid evidence bundle: ${bundleErrors.join("; ")}`,
        }],
      };
    }

    let frozenBundle: EvidenceBundle;
    try {
      frozenBundle = this.freezeClone(bundle, "evidence bundle");
    } catch (error) {
      return {
        valid: false,
        reasonCode: "INVALID_EVIDENCE_BUNDLE",
        verifications: [],
        failures: [{
          module: null,
          operation: "verifyEvidence",
          code: "INVALID_EVIDENCE_BUNDLE",
          message: `Invalid evidence bundle: ${errorMessage(error)}`,
        }],
      };
    }

    const availability = await this.inspectAvailability("verifyEvidence");
    const failures: ModuleFailure[] = [...availability.failures];
    const verifications: ModuleVerificationEvaluation[] = [];
    let verifierCount = 0;

    for (const record of this.records.values()) {
      if (record.module.verifyEvidence) verifierCount += 1;
    }

    for (const record of availability.ready) {
      if (!record.module.verifyEvidence) continue;
      const outcome = await this.invokeModule(
        record,
        "verifyEvidence",
        this.timeoutFor("verifyEvidence"),
        (call) => record.module.verifyEvidence!(frozenBundle, call),
      );
      if (!outcome.ok) {
        failures.push(outcome.failure);
        continue;
      }

      let verification: ReturnType<typeof normalizeVerification>;
      try {
        verification = normalizeVerification(outcome.value);
      } catch (error) {
        failures.push(this.malformedFailure(record, "verifyEvidence", error, outcome.durationMs));
        continue;
      }
      verifications.push({
        module: record.manifest.name,
        version: record.manifest.version,
        valid: verification.valid,
        reasonCode: verification.reasonCode ?? "MODULE_EVIDENCE_INVALID",
        checks: verification.checks ?? [],
        evidenceRefs: verification.evidenceRefs ?? [],
        durationMs: outcome.durationMs,
      });
    }

    if (verifierCount === 0 && this.records.size > 0) {
      failures.push(
        this.hostFailure("verifyEvidence", "NO_VERIFIER", "No module implements verifyEvidence"),
      );
    }

    const firstInvalid = verifications.find((verification) => !verification.valid);
    const valid = failures.length === 0 && verifications.length > 0 && !firstInvalid;
    return {
      valid,
      reasonCode: failures[0]?.code ?? firstInvalid?.reasonCode ??
        (valid ? "EVIDENCE_VERIFIED" : "EVIDENCE_INVALID"),
      verifications,
      failures,
    };
  }

  private async performHealth(): Promise<ModuleHostHealth> {
    if (this.closing || this.state === "shutdown") {
      return {
        healthy: false,
        modules: this.lifecycleStatuses(),
        failures: [this.hostFailure("health", "HOST_SHUTDOWN", "Module host is shut down")],
      };
    }
    if (this.state === "new") {
      return {
        healthy: false,
        modules: this.lifecycleStatuses(),
        failures: [
          this.hostFailure("health", "HOST_NOT_INITIALIZED", "Module host is not initialized"),
        ],
      };
    }
    if (this.state === "initializing" && this.initializationPromise) {
      await this.initializationPromise;
    }

    const availability = await this.inspectAvailability("health");
    return {
      healthy: availability.failures.length === 0,
      modules: this.lifecycleStatuses(),
      failures: availability.failures,
    };
  }

  private async performShutdown(): Promise<ModuleShutdownResult> {
    if (this.initializationPromise) {
      try {
        await this.initializationPromise;
      } catch {
        // Cleanup still runs if an unexpected host-level initialization error escapes.
      }
    }
    await Promise.allSettled([...this.activeOperations]);

    const statuses: ModuleShutdownStatus[] = [];
    const failures: ModuleFailure[] = [];
    const records = [...this.records.values()].reverse();

    for (const record of records) {
      if (record.state === "registered") {
        record.state = "shutdown";
        statuses.push({
          name: record.manifest.name,
          called: false,
          ok: true,
          durationMs: 0,
        });
        continue;
      }

      const started = Date.now();
      if (!record.module.shutdown) {
        record.state = "shutdown";
        statuses.push({
          name: record.manifest.name,
          called: false,
          ok: true,
          durationMs: Math.max(0, Date.now() - started),
        });
        continue;
      }

      const outcome = await this.invokeModule(
        record,
        "shutdown",
        this.timeoutFor("shutdown"),
        (call) => record.module.shutdown!(call),
      );
      record.state = "shutdown";
      if (outcome.ok) {
        statuses.push({
          name: record.manifest.name,
          called: true,
          ok: true,
          durationMs: outcome.durationMs,
        });
      } else {
        failures.push(outcome.failure);
        statuses.push({
          name: record.manifest.name,
          called: true,
          ok: false,
          durationMs: outcome.failure.durationMs ?? Math.max(0, Date.now() - started),
          failure: outcome.failure,
        });
      }
    }

    this.state = "shutdown";
    return { ok: failures.length === 0, modules: statuses, failures };
  }
}

export function createModuleHost(options: ModuleHostOptions = {}): ModuleHost {
  return new ModuleHost(options);
}
