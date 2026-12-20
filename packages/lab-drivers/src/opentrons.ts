/** Opentrons Flex / OT-2 driver. Shadow is the default and never actuates. */

import {
  validateCalibrationRecord,
  validateDriverHealth,
  validateDriverIdentity,
  type CalibrationRecord,
  type CompiledAction,
  type DriverExecuteResult,
  type DriverHealth,
  type DriverIdentity,
  type DriverMode,
  type DriverReadResult,
  type LabCapability,
  type LabDriver,
} from "../../lab-contracts/src/index.js";
import {
  assertSafeHttpUrl,
  HttpJsonTransportError,
  NodeFetchHttpJsonTransport,
  responseMetadata,
  sanitizeMetadata,
  type HttpJsonTransport,
} from "./transport.js";
import {
  cloneDescriptors,
  type DriverCapabilityDescriptor,
  type DriverConnectionState,
  type DriverConnectionStatus,
  type DriverStatus,
  type LabDriverAdapter,
} from "./adapter.js";

export const OPENTRONS_INSTRUMENT_ID = "opentrons-flex";
export const SHADOW_MODE_NO_ACTUATION = "SHADOW_MODE_NO_ACTUATION";
/** Named refusal until protocol execution receives a separate safety review. */
export const OPENTRONS_RUN_PROTOCOL_REFUSAL = "RUN_PROTOCOL_UNSUPPORTED";

export type OpentronsMode = Extract<DriverMode, "shadow" | "supervised">;

export interface OpentronsDriverOptions {
  readonly base_url: string;
  readonly mode?: OpentronsMode;
  readonly transport?: HttpJsonTransport;
  readonly calibration?: CalibrationRecord;
  readonly run_id?: string;
  readonly instrument_id?: string;
  readonly model?: "Opentrons Flex" | "OT-2";
  readonly timeout_ms?: number;
}

export type OpentronsIdentity = DriverIdentity & { readonly metadata?: Readonly<Record<string, unknown>> };
export type OpentronsHealth = DriverHealth & { readonly metadata?: Readonly<Record<string, unknown>> };
export type OpentronsCalibration = CalibrationRecord & { readonly metadata?: Readonly<Record<string, unknown>> };
export type OpentronsReadResult = DriverReadResult;
export type OpentronsExecuteResult = DriverExecuteResult & {
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly error?: DriverExecuteResult["error"] & { readonly metadata?: Readonly<Record<string, unknown>> };
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class OpentronsValidationError extends Error {
  readonly metadata?: Readonly<Record<string, unknown>>;

  constructor(message: string, metadata?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "OpentronsValidationError";
    this.metadata = metadata;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateId(value: unknown, field: string): string {
  if (typeof value !== "string" || !SAFE_ID.test(value) || value === "." || value === "..") {
    throw new TypeError(`${field} must be a non-empty path-safe identifier`);
  }
  return value;
}

function missingCalibration(instrumentId: string): CalibrationRecord {
  const record: CalibrationRecord = {
    instrument_id: instrumentId,
    status: "missing",
    notes: "No calibration record configured; physical actuation is not enabled by this driver.",
  };
  const errors = validateCalibrationRecord(record);
  if (errors.length > 0) throw new TypeError(errors.join("; "));
  return record;
}

function capability(model: "Opentrons Flex" | "OT-2", instrumentId: string): LabCapability & { readonly model: string } {
  return {
    schema: "dirgha.lab-capability/1",
    instrument_id: instrumentId,
    kind: "opentrons",
    model: model,
    actions: [
      { name: "read_status", effect: "read", risk: "low", reversible: true },
      { name: "safety_stop", effect: "safety", risk: "low", reversible: true },
      // Advertised for planning; deliberately unsupported for execution in this MVP.
      { name: "run_protocol", effect: "physical", risk: "high", reversible: false },
    ],
    limits: { supervised_actions: 1, max_response_bytes: 1048576 },
    health: "unknown",
    provenance: "real",
  };
}

export class OpentronsDriver implements LabDriverAdapter {
  readonly name = "opentrons";
  readonly adapter = "opentrons";
  readonly mode: OpentronsMode;
  readonly instrumentId: string;
  readonly runId?: string;
  private readonly baseUrl: string;
  private readonly model: "Opentrons Flex" | "OT-2";
  private readonly transport: HttpJsonTransport;
  private readonly configuredCalibration?: CalibrationRecord;
  private stoppedLocally = false;
  private connectionState: DriverConnectionState = "disconnected";
  private connectionMessage = "not connected";

  constructor(options: OpentronsDriverOptions) {
    const url = assertSafeHttpUrl(options.base_url);
    this.baseUrl = url.toString().replace(/\/+$/, "");
    this.mode = options.mode ?? "shadow";
    if (this.mode !== "shadow" && this.mode !== "supervised") throw new TypeError("mode must be shadow or supervised");
    this.transport = options.transport ?? new NodeFetchHttpJsonTransport(options.timeout_ms);
    this.model = options.model ?? "Opentrons Flex";
    this.instrumentId = validateId(options.instrument_id ?? OPENTRONS_INSTRUMENT_ID, "instrument_id");
    this.runId = options.run_id === undefined ? undefined : validateId(options.run_id, "run_id");
    if (options.calibration !== undefined) {
      const errors = validateCalibrationRecord(options.calibration);
      if (errors.length > 0) throw new TypeError(`Invalid calibration record: ${errors.join("; ")}`);
      if (options.calibration.instrument_id !== this.instrumentId) throw new TypeError("Calibration instrument_id does not match driver");
      this.configuredCalibration = structuredClone(options.calibration);
    }
  }

  private connectionStatus(): DriverConnectionStatus {
    return {
      state: this.connectionState,
      adapter: this.adapter,
      mode: this.mode,
      instrument_id: this.instrumentId,
      kind: "opentrons",
      message: this.connectionMessage,
      shadow: this.mode === "shadow",
      checked_at: new Date().toISOString(),
    };
  }

  async connect(): Promise<DriverConnectionStatus> {
    if (this.mode === "shadow") {
      this.connectionState = "connected";
      this.connectionMessage = "shadow mode: no transport contacted";
      return this.connectionStatus();
    }
    try {
      await this.identify();
      await this.health();
      this.connectionState = "connected";
      this.connectionMessage = "Opentrons API connected";
    } catch (error) {
      this.connectionState = "unavailable";
      this.connectionMessage = String(sanitizeMetadata(error instanceof Error ? error.message : "Opentrons API unavailable"));
    }
    return this.connectionStatus();
  }

  async status(): Promise<DriverStatus> {
    const capabilityHealth = this.mode === "shadow"
      ? "healthy"
      : this.connectionState === "connected"
        ? "healthy"
        : this.connectionState === "unavailable"
          ? "unavailable"
          : "unknown";
    return {
      ...this.connectionStatus(),
      capability_health: capabilityHealth,
      action_count: this.capabilities().actions.length,
    };
  }

  async disconnect(): Promise<void> {
    this.connectionState = "disconnected";
    this.connectionMessage = "disconnected";
  }

  descriptors(): readonly DriverCapabilityDescriptor[] {
    return cloneDescriptors(this.capabilities().actions);
  }

  async identify(): Promise<OpentronsIdentity> {
    const response = await this.request("/robot");
    const directErrors = validateDriverIdentity(response.body);
    let identity: DriverIdentity;
    if (directErrors.length === 0) {
      const raw = response.body as DriverIdentity;
      if (raw.instrument_id !== this.instrumentId) {
        throw new OpentronsValidationError("Robot instrument_id does not match configured driver", responseMetadata(response));
      }
      identity = raw;
    } else if (isRecord(response.body) && ("robot_id" in response.body || "id" in response.body)) {
      // Native Opentrons /robot payloads use robot_id rather than the Dirgha
      // instrument_id field. The configured id remains the logical identity.
      const raw = response.body;
      identity = {
        instrument_id: this.instrumentId,
        kind: "opentrons",
        ...(typeof raw.model === "string" ? { model: raw.model } : { model: this.model }),
        ...(typeof raw.firmware_version === "string" ? { firmware: raw.firmware_version } : {}),
        ...(typeof raw.robot_id === "string" ? { serial: raw.robot_id } : {}),
      };
    } else {
      throw new OpentronsValidationError(`Invalid robot identity: ${directErrors.join("; ")}`, responseMetadata(response));
    }
    const errors = validateDriverIdentity(identity);
    if (errors.length > 0) throw new OpentronsValidationError(`Invalid robot identity: ${errors.join("; ")}`, responseMetadata(response));
    return {
      instrument_id: identity.instrument_id,
      kind: identity.kind,
      ...(identity.firmware === undefined ? {} : { firmware: identity.firmware }),
      ...(identity.model === undefined ? {} : { model: identity.model }),
      ...(identity.serial === undefined ? {} : { serial: identity.serial }),
      metadata: responseMetadata(response),
    };
  }

  async health(): Promise<OpentronsHealth> {
    const response = await this.request("/health");
    const directErrors = validateDriverHealth(response.body);
    let health: DriverHealth;
    if (directErrors.length === 0) {
      health = response.body as DriverHealth;
    } else if (isRecord(response.body) && ("api_version" in response.body || "name" in response.body)) {
      // A successful native /health response means the robot API is healthy.
      const raw = response.body;
      health = {
        state: "healthy",
        checked_at: new Date().toISOString(),
        message: `${typeof raw.name === "string" ? raw.name : "Opentrons"} API ${typeof raw.api_version === "string" ? raw.api_version : "ready"}`,
      };
    } else {
      throw new OpentronsValidationError(`Invalid robot health: ${directErrors.join("; ")}`, responseMetadata(response));
    }
    return { state: health.state, checked_at: health.checked_at, message: health.message, metadata: responseMetadata(response) };
  }

  capabilities(): LabCapability {
    return capability(this.model, this.instrumentId);
  }

  async calibration(): Promise<OpentronsCalibration> {
    const record = this.configuredCalibration ?? missingCalibration(this.instrumentId);
    return { ...structuredClone(record), metadata: { configured: this.configuredCalibration !== undefined } };
  }

  async listRuns(): Promise<OpentronsReadResult> {
    const response = await this.request("/runs");
    const raw = response.body;
    const runs = Array.isArray(raw) ? raw : typeof raw === "object" && raw !== null && "runs" in raw ? raw.runs : undefined;
    if (!Array.isArray(runs) || runs.some((run) => typeof run !== "object" || run === null || Array.isArray(run))) {
      throw new OpentronsValidationError("Invalid runs response: expected an array or an object with a runs array", responseMetadata(response));
    }
    return { observations: [], artifacts: [], metadata: { ...responseMetadata(response), runs: sanitizeMetadata(runs) } };
  }

  async getRun(id: string): Promise<OpentronsReadResult> {
    const response = await this.request(`/runs/${encodeURIComponent(validateId(id, "run_id"))}`);
    if (typeof response.body !== "object" || response.body === null || Array.isArray(response.body)) {
      throw new OpentronsValidationError("Invalid run response: expected an object", responseMetadata(response));
    }
    return { observations: [], artifacts: [], metadata: { ...responseMetadata(response), run: sanitizeMetadata(response.body) } };
  }

  async read(): Promise<OpentronsReadResult> {
    const result = await this.listRuns();
    return { ...result, metadata: { ...result.metadata, operation: "list_runs" } };
  }

  isStoppedLocally(): boolean {
    return this.stoppedLocally;
  }

  async execute(action: CompiledAction): Promise<OpentronsExecuteResult> {
    if (this.mode === "shadow") {
      return this.failure(SHADOW_MODE_NO_ACTUATION, "Shadow mode never actuates hardware; no request was sent.");
    }
    if (action.capability === "run_protocol") {
      return this.failure(OPENTRONS_RUN_PROTOCOL_REFUSAL, "run_protocol is refused until separately reviewed; no request was sent.");
    }
    if (action.capability !== "safety_stop") {
      return this.failure("UNSUPPORTED_CAPABILITY", `Supervised execution supports only safety_stop, not ${action.capability}.`);
    }
    const declared = this.capabilities().actions.find((entry) => entry.name === action.capability);
    if (action.effect !== declared?.effect || action.risk !== declared.risk || action.reversible !== declared.reversible) {
      return this.failure("CAPABILITY_METADATA_MISMATCH", "safety_stop must be safety, low risk, and reversible.");
    }
    if (action.instrument_id !== this.instrumentId) {
      return this.failure("INSTRUMENT_MISMATCH", "Action instrument_id does not match configured driver.");
    }
    const parameterRunId = action.parameters.run_id;
    const runId = parameterRunId ?? this.runId;
    if (typeof runId !== "string" || !SAFE_ID.test(runId) || runId === "." || runId === "..") {
      return this.failure("RUN_ID_REQUIRED", "safety_stop requires a path-safe run_id parameter or configured run_id.");
    }
    try {
      const response = await this.request(`/runs/${encodeURIComponent(runId)}/actions/stop`, { body: {} });
      return { status: "succeeded", observations: [], artifacts: [], metadata: responseMetadata(response) };
    } catch (error) {
      return this.requestFailure(error);
    }
  }

  async stop(): Promise<void> {
    if (this.mode === "shadow" || this.runId === undefined) {
      this.stoppedLocally = true;
      return;
    }
    const response = await this.request(`/runs/${encodeURIComponent(this.runId)}/actions/stop`, { body: {} });
    this.stoppedLocally = response.status >= 200 && response.status < 300;
  }

  private async request(path: string, init: { readonly body?: Readonly<Record<string, unknown>> } = {}) {
    const response = await this.transport.request({
      url: `${this.baseUrl}${path}`,
      method: init.body === undefined ? "GET" : "POST",
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    if (response.status < 200 || response.status >= 300) {
      throw new HttpJsonTransportError("HTTP_ERROR", `JSON request returned HTTP ${response.status}`, {
        status: response.status,
        metadata: responseMetadata(response),
      });
    }
    return response;
  }

  private failure(code: string, message: string): OpentronsExecuteResult {
    return { status: "failed", observations: [], artifacts: [], error: { code, message } };
  }

  private requestFailure(error: unknown): OpentronsExecuteResult {
    const transportError = error instanceof Error ? (error as HttpJsonTransportError) : undefined;
    const code = transportError?.code ?? "TRANSPORT_ERROR";
    const message = String(sanitizeMetadata(transportError?.message ?? "Safety stop request failed"));
    return {
      status: code === "TIMEOUT" || code === "NETWORK_ERROR" ? "unknown" : "failed",
      observations: [],
      artifacts: [],
      error: { code, message, metadata: sanitizeMetadata(transportError?.metadata) as Readonly<Record<string, unknown>> | undefined },
      metadata: sanitizeMetadata(transportError?.metadata) as Readonly<Record<string, unknown>> | undefined,
    };
  }
}
