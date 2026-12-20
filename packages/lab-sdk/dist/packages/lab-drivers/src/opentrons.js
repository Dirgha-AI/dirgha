/** Opentrons Flex / OT-2 driver. Shadow is the default and never actuates. */
import { validateCalibrationRecord, validateDriverHealth, validateDriverIdentity, } from "../../lab-contracts/src/index.js";
import { assertSafeHttpUrl, HttpJsonTransportError, NodeFetchHttpJsonTransport, responseMetadata, sanitizeMetadata, } from "./transport.js";
import { cloneDescriptors, } from "./adapter.js";
export const OPENTRONS_INSTRUMENT_ID = "opentrons-flex";
export const SHADOW_MODE_NO_ACTUATION = "SHADOW_MODE_NO_ACTUATION";
/** Named refusal until protocol execution receives a separate safety review. */
export const OPENTRONS_RUN_PROTOCOL_REFUSAL = "RUN_PROTOCOL_UNSUPPORTED";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export class OpentronsValidationError extends Error {
    metadata;
    constructor(message, metadata) {
        super(message);
        this.name = "OpentronsValidationError";
        this.metadata = metadata;
    }
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validateId(value, field) {
    if (typeof value !== "string" || !SAFE_ID.test(value) || value === "." || value === "..") {
        throw new TypeError(`${field} must be a non-empty path-safe identifier`);
    }
    return value;
}
function missingCalibration(instrumentId) {
    const record = {
        instrument_id: instrumentId,
        status: "missing",
        notes: "No calibration record configured; physical actuation is not enabled by this driver.",
    };
    const errors = validateCalibrationRecord(record);
    if (errors.length > 0)
        throw new TypeError(errors.join("; "));
    return record;
}
function capability(model, instrumentId) {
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
export class OpentronsDriver {
    name = "opentrons";
    adapter = "opentrons";
    mode;
    instrumentId;
    runId;
    baseUrl;
    model;
    transport;
    configuredCalibration;
    stoppedLocally = false;
    connectionState = "disconnected";
    connectionMessage = "not connected";
    constructor(options) {
        const url = assertSafeHttpUrl(options.base_url);
        this.baseUrl = url.toString().replace(/\/+$/, "");
        this.mode = options.mode ?? "shadow";
        if (this.mode !== "shadow" && this.mode !== "supervised")
            throw new TypeError("mode must be shadow or supervised");
        this.transport = options.transport ?? new NodeFetchHttpJsonTransport(options.timeout_ms);
        this.model = options.model ?? "Opentrons Flex";
        this.instrumentId = validateId(options.instrument_id ?? OPENTRONS_INSTRUMENT_ID, "instrument_id");
        this.runId = options.run_id === undefined ? undefined : validateId(options.run_id, "run_id");
        if (options.calibration !== undefined) {
            const errors = validateCalibrationRecord(options.calibration);
            if (errors.length > 0)
                throw new TypeError(`Invalid calibration record: ${errors.join("; ")}`);
            if (options.calibration.instrument_id !== this.instrumentId)
                throw new TypeError("Calibration instrument_id does not match driver");
            this.configuredCalibration = structuredClone(options.calibration);
        }
    }
    connectionStatus() {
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
    async connect() {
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
        }
        catch (error) {
            this.connectionState = "unavailable";
            this.connectionMessage = String(sanitizeMetadata(error instanceof Error ? error.message : "Opentrons API unavailable"));
        }
        return this.connectionStatus();
    }
    async status() {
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
    async disconnect() {
        this.connectionState = "disconnected";
        this.connectionMessage = "disconnected";
    }
    descriptors() {
        return cloneDescriptors(this.capabilities().actions);
    }
    async identify() {
        const response = await this.request("/robot");
        const directErrors = validateDriverIdentity(response.body);
        let identity;
        if (directErrors.length === 0) {
            const raw = response.body;
            if (raw.instrument_id !== this.instrumentId) {
                throw new OpentronsValidationError("Robot instrument_id does not match configured driver", responseMetadata(response));
            }
            identity = raw;
        }
        else if (isRecord(response.body) && ("robot_id" in response.body || "id" in response.body)) {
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
        }
        else {
            throw new OpentronsValidationError(`Invalid robot identity: ${directErrors.join("; ")}`, responseMetadata(response));
        }
        const errors = validateDriverIdentity(identity);
        if (errors.length > 0)
            throw new OpentronsValidationError(`Invalid robot identity: ${errors.join("; ")}`, responseMetadata(response));
        return {
            instrument_id: identity.instrument_id,
            kind: identity.kind,
            ...(identity.firmware === undefined ? {} : { firmware: identity.firmware }),
            ...(identity.model === undefined ? {} : { model: identity.model }),
            ...(identity.serial === undefined ? {} : { serial: identity.serial }),
            metadata: responseMetadata(response),
        };
    }
    async health() {
        const response = await this.request("/health");
        const directErrors = validateDriverHealth(response.body);
        let health;
        if (directErrors.length === 0) {
            health = response.body;
        }
        else if (isRecord(response.body) && ("api_version" in response.body || "name" in response.body)) {
            // A successful native /health response means the robot API is healthy.
            const raw = response.body;
            health = {
                state: "healthy",
                checked_at: new Date().toISOString(),
                message: `${typeof raw.name === "string" ? raw.name : "Opentrons"} API ${typeof raw.api_version === "string" ? raw.api_version : "ready"}`,
            };
        }
        else {
            throw new OpentronsValidationError(`Invalid robot health: ${directErrors.join("; ")}`, responseMetadata(response));
        }
        return { state: health.state, checked_at: health.checked_at, message: health.message, metadata: responseMetadata(response) };
    }
    capabilities() {
        return capability(this.model, this.instrumentId);
    }
    async calibration() {
        const record = this.configuredCalibration ?? missingCalibration(this.instrumentId);
        return { ...structuredClone(record), metadata: { configured: this.configuredCalibration !== undefined } };
    }
    async listRuns() {
        const response = await this.request("/runs");
        const raw = response.body;
        const runs = Array.isArray(raw) ? raw : typeof raw === "object" && raw !== null && "runs" in raw ? raw.runs : undefined;
        if (!Array.isArray(runs) || runs.some((run) => typeof run !== "object" || run === null || Array.isArray(run))) {
            throw new OpentronsValidationError("Invalid runs response: expected an array or an object with a runs array", responseMetadata(response));
        }
        return { observations: [], artifacts: [], metadata: { ...responseMetadata(response), runs: sanitizeMetadata(runs) } };
    }
    async getRun(id) {
        const response = await this.request(`/runs/${encodeURIComponent(validateId(id, "run_id"))}`);
        if (typeof response.body !== "object" || response.body === null || Array.isArray(response.body)) {
            throw new OpentronsValidationError("Invalid run response: expected an object", responseMetadata(response));
        }
        return { observations: [], artifacts: [], metadata: { ...responseMetadata(response), run: sanitizeMetadata(response.body) } };
    }
    async read() {
        const result = await this.listRuns();
        return { ...result, metadata: { ...result.metadata, operation: "list_runs" } };
    }
    isStoppedLocally() {
        return this.stoppedLocally;
    }
    async execute(action) {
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
        }
        catch (error) {
            return this.requestFailure(error);
        }
    }
    async stop() {
        if (this.mode === "shadow" || this.runId === undefined) {
            this.stoppedLocally = true;
            return;
        }
        const response = await this.request(`/runs/${encodeURIComponent(this.runId)}/actions/stop`, { body: {} });
        this.stoppedLocally = response.status >= 200 && response.status < 300;
    }
    async request(path, init = {}) {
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
    failure(code, message) {
        return { status: "failed", observations: [], artifacts: [], error: { code, message } };
    }
    requestFailure(error) {
        const transportError = error instanceof Error ? error : undefined;
        const code = transportError?.code ?? "TRANSPORT_ERROR";
        const message = String(sanitizeMetadata(transportError?.message ?? "Safety stop request failed"));
        return {
            status: code === "TIMEOUT" || code === "NETWORK_ERROR" ? "unknown" : "failed",
            observations: [],
            artifacts: [],
            error: { code, message, metadata: sanitizeMetadata(transportError?.metadata) },
            metadata: sanitizeMetadata(transportError?.metadata),
        };
    }
}
