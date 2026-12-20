/**
 * Clean-room SiLA 2 feature adapter over an injectable frame transport.
 *
 * The wire frame here is Dirgha's own minimal JSON envelope, not a copy of the
 * standard's specification text. Transport URL guards are shared with the
 * guarded JSON HTTP transport. Shadow mode never sends a frame.
 */
import { createHash } from "node:crypto";
import { LAB_CAPABILITY_SCHEMA, validateCalibrationRecord, validateDriverHealth, validateDriverIdentity, validateObservation, } from "../../lab-contracts/src/index.js";
import { assertSafeHttpUrl, HttpJsonTransportError, NodeFetchHttpJsonTransport, responseMetadata, sanitizeMetadata, } from "./transport.js";
import { cloneDescriptors, unavailableExecute, } from "./adapter.js";
export const SILA2_ADAPTER_NAME = "sila2";
export const SILA2_INSTRUMENT_ID = "sila2-instrument";
export const SILA2_FEATURE_ID = "instrument";
/** Adapts the shared guarded JSON HTTP transport to SiLA 2 frame calls. */
export class HttpJsonSila2Transport {
    baseUrl;
    transport;
    constructor(options) {
        const url = assertSafeHttpUrl(options.endpoint);
        this.baseUrl = url.toString().replace(/\/+$/, "");
        this.transport = options.transport ?? new NodeFetchHttpJsonTransport(options.timeout_ms);
    }
    async send(frame) {
        const body = {
            feature: frame.feature,
            operation: frame.operation,
            ...(frame.command === undefined ? {} : { command: frame.command }),
            ...(frame.parameters === undefined ? {} : { parameters: frame.parameters }),
            ...(frame.metadata === undefined ? {} : { metadata: frame.metadata }),
        };
        const response = await this.transport.request({
            url: `${this.baseUrl}/sila2/frames`,
            method: "POST",
            body,
        });
        if (response.status < 200 || response.status >= 300) {
            throw new HttpJsonTransportError("HTTP_ERROR", `Frame request returned HTTP ${response.status}`, {
                status: response.status,
                metadata: responseMetadata(response),
            });
        }
        const raw = response.body;
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            throw new HttpJsonTransportError("INVALID_JSON", "Frame response must be an object", {
                status: response.status,
                metadata: responseMetadata(response),
            });
        }
        const record = raw;
        if (record.status !== "ok" && record.status !== "error") {
            throw new HttpJsonTransportError("INVALID_JSON", "Frame response status must be ok or error", {
                status: response.status,
                metadata: responseMetadata(response),
            });
        }
        const error = typeof record.error === "object" && record.error !== null && !Array.isArray(record.error)
            ? (() => {
                const entry = record.error;
                return {
                    ...(typeof entry.code === "string" ? { code: entry.code } : {}),
                    ...(typeof entry.message === "string" ? { message: entry.message } : {}),
                };
            })()
            : undefined;
        return {
            status: record.status,
            ...(record.payload === undefined ? {} : { payload: record.payload }),
            ...(error === undefined ? {} : { error }),
            metadata: responseMetadata(response),
        };
    }
}
export class Sila2ValidationError extends Error {
    metadata;
    constructor(message, metadata) {
        super(message);
        this.name = "Sila2ValidationError";
        this.metadata = metadata;
    }
}
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEFAULT_DESCRIPTORS = [
    { name: "read_status", effect: "read", risk: "low", reversible: true },
    { name: "safety_stop", effect: "safety", risk: "low", reversible: true },
];
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function canonicalize(value) {
    if (Array.isArray(value))
        return value.map(canonicalize);
    if (isRecord(value)) {
        return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
    }
    return value;
}
function sha256(value) {
    return createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}
function safeId(value, field) {
    if (typeof value !== "string" || !SAFE_ID.test(value) || value === "." || value === "..") {
        throw new TypeError(`${field} must be a non-empty path-safe identifier`);
    }
    return value;
}
function missingCalibration(instrumentId) {
    const record = {
        instrument_id: instrumentId,
        status: "missing",
        notes: "No calibration record configured; physical actuation is not enabled by this adapter.",
    };
    const errors = validateCalibrationRecord(record);
    if (errors.length > 0)
        throw new TypeError(errors.join("; "));
    return record;
}
function validateDescriptors(raw) {
    if (!Array.isArray(raw) || raw.length === 0)
        throw new TypeError("descriptors must be a non-empty array");
    const names = new Set();
    for (const descriptor of raw) {
        if (!isRecord(descriptor) || !isNonEmptyString(descriptor.name))
            throw new TypeError("descriptor name must be a non-empty string");
        if (names.has(descriptor.name))
            throw new TypeError(`duplicate descriptor name: ${descriptor.name}`);
        names.add(descriptor.name);
        if (!["read", "simulate", "physical", "safety"].includes(String(descriptor.effect)))
            throw new TypeError(`invalid descriptor effect for ${descriptor.name}`);
        if (!["low", "moderate", "high", "critical"].includes(String(descriptor.risk)))
            throw new TypeError(`invalid descriptor risk for ${descriptor.name}`);
        if (typeof descriptor.reversible !== "boolean")
            throw new TypeError(`descriptor reversible must be boolean for ${descriptor.name}`);
        if (descriptor.effect === "physical" && descriptor.risk === "low")
            throw new TypeError("physical descriptors require moderate or higher risk");
    }
    return cloneDescriptors(raw);
}
function parseObservations(payload) {
    if (!isRecord(payload) || payload.observations === undefined)
        return [];
    if (!Array.isArray(payload.observations))
        return undefined;
    const observations = [];
    for (const observation of payload.observations) {
        if (validateObservation(observation).length > 0)
            return undefined;
        observations.push(observation);
    }
    return observations;
}
function parseArtifacts(payload) {
    if (!isRecord(payload) || payload.artifacts === undefined)
        return [];
    if (!Array.isArray(payload.artifacts))
        return undefined;
    const artifacts = [];
    for (const artifact of payload.artifacts) {
        if (!isRecord(artifact) || typeof artifact.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(artifact.sha256))
            return undefined;
        if (artifact.uri !== undefined && !isNonEmptyString(artifact.uri))
            return undefined;
        if (artifact.media_type !== undefined && !isNonEmptyString(artifact.media_type))
            return undefined;
        artifacts.push({
            sha256: artifact.sha256,
            ...(artifact.uri === undefined ? {} : { uri: artifact.uri }),
            ...(artifact.media_type === undefined ? {} : { media_type: artifact.media_type }),
        });
    }
    return artifacts;
}
export class Sila2Driver {
    name = SILA2_ADAPTER_NAME;
    adapter = SILA2_ADAPTER_NAME;
    mode;
    instrumentId;
    kind;
    model;
    feature;
    transport;
    descriptorList;
    configuredCalibration;
    allowSupervisedPhysical;
    clock;
    connectionState = "disconnected";
    connectionMessage = "not connected";
    stoppedLocally = false;
    describePayload;
    constructor(options) {
        const url = assertSafeHttpUrl(options.endpoint);
        if (!isNonEmptyString(options.endpoint) || url.protocol.length === 0)
            throw new TypeError("endpoint must be an absolute URL");
        this.mode = options.mode ?? "shadow";
        if (this.mode !== "shadow" && this.mode !== "supervised")
            throw new TypeError("mode must be shadow or supervised");
        this.feature = safeId(options.feature ?? SILA2_FEATURE_ID, "feature");
        this.instrumentId = safeId(options.instrument_id ?? SILA2_INSTRUMENT_ID, "instrument_id");
        this.kind = safeId(options.kind ?? "sila2", "kind");
        this.model = options.model ?? "SiLA 2 feature adapter";
        this.transport = options.transport ?? new HttpJsonSila2Transport({ endpoint: options.endpoint, timeout_ms: options.timeout_ms });
        this.descriptorList = validateDescriptors(options.descriptors ?? DEFAULT_DESCRIPTORS);
        this.allowSupervisedPhysical = options.allow_supervised_physical === true;
        this.clock = options.clock ?? (() => new Date());
        const now = this.clock();
        if (!(now instanceof Date) || Number.isNaN(now.getTime()))
            throw new TypeError("clock must return a valid Date");
        if (options.calibration !== undefined) {
            const errors = validateCalibrationRecord(options.calibration);
            if (errors.length > 0)
                throw new TypeError(`Invalid calibration record: ${errors.join("; ")}`);
            if (options.calibration.instrument_id !== this.instrumentId)
                throw new TypeError("Calibration instrument_id does not match driver");
            this.configuredCalibration = structuredClone(options.calibration);
        }
    }
    nowIso() {
        const now = this.clock();
        if (!(now instanceof Date) || Number.isNaN(now.getTime()))
            throw new TypeError("clock must return a valid Date");
        return now.toISOString();
    }
    capabilityHealth() {
        if (this.mode === "shadow")
            return "healthy";
        if (this.connectionState === "connected")
            return "healthy";
        if (this.connectionState === "unavailable")
            return "unavailable";
        return "unknown";
    }
    async ensureConnected() {
        if (this.mode === "shadow") {
            this.connectionState = "connected";
            this.connectionMessage = "shadow mode: no backend contacted";
            return true;
        }
        if (this.connectionState === "connected")
            return true;
        try {
            const response = await this.transport.send({ feature: this.feature, operation: "describe" });
            if (response.status !== "ok") {
                this.connectionState = "unavailable";
                this.connectionMessage = String(sanitizeMetadata(response.error?.message ?? "backend describe failed"));
                return false;
            }
            this.describePayload = response.payload;
            this.connectionState = "connected";
            this.connectionMessage = "SiLA 2 feature connected";
            return true;
        }
        catch (error) {
            this.connectionState = "unavailable";
            this.connectionMessage = String(sanitizeMetadata(error instanceof Error ? error.message : "backend unavailable"));
            return false;
        }
    }
    connectionStatus() {
        return {
            state: this.connectionState,
            adapter: this.adapter,
            mode: this.mode,
            instrument_id: this.instrumentId,
            kind: this.kind,
            message: this.connectionMessage,
            shadow: this.mode === "shadow",
            checked_at: this.nowIso(),
        };
    }
    async connect() {
        await this.ensureConnected();
        return this.connectionStatus();
    }
    async status() {
        if (this.mode === "supervised" && this.connectionState === "disconnected") {
            await this.ensureConnected();
        }
        return {
            ...this.connectionStatus(),
            capability_health: this.capabilityHealth(),
            action_count: this.descriptorList.length,
        };
    }
    async disconnect() {
        this.connectionState = "disconnected";
        this.connectionMessage = "disconnected";
    }
    async identify() {
        if (this.mode === "supervised")
            await this.ensureConnected();
        const described = isRecord(this.describePayload) ? this.describePayload : {};
        const identity = {
            instrument_id: this.instrumentId,
            kind: this.kind,
            model: isNonEmptyString(described.model) ? described.model : this.model,
            ...(isNonEmptyString(described.firmware) ? { firmware: described.firmware } : {}),
            ...(isNonEmptyString(described.serial) ? { serial: described.serial } : {}),
        };
        const errors = validateDriverIdentity(identity);
        if (errors.length > 0)
            throw new Sila2ValidationError(errors.join("; "));
        return identity;
    }
    async health() {
        if (this.mode === "shadow") {
            const health = {
                state: "healthy",
                checked_at: this.nowIso(),
                message: "Shadow mode ready; no backend or hardware was contacted.",
            };
            return health;
        }
        if (!(await this.ensureConnected())) {
            return { state: "unavailable", checked_at: this.nowIso(), message: this.connectionMessage };
        }
        try {
            const response = await this.transport.send({ feature: this.feature, operation: "status" });
            if (response.status !== "ok") {
                this.connectionState = "unavailable";
                this.connectionMessage = String(sanitizeMetadata(response.error?.message ?? "backend status failed"));
                return { state: "unavailable", checked_at: this.nowIso(), message: this.connectionMessage };
            }
            const payload = isRecord(response.payload) ? response.payload : {};
            const state = ["healthy", "degraded", "unavailable", "unknown"].includes(String(payload.state))
                ? payload.state
                : "healthy";
            const message = isNonEmptyString(payload.message) ? payload.message : "SiLA 2 feature ready";
            const health = { state, checked_at: this.nowIso(), message };
            const errors = validateDriverHealth(health);
            if (errors.length > 0)
                throw new Sila2ValidationError(errors.join("; "));
            if (state !== "healthy") {
                this.connectionState = "unavailable";
                this.connectionMessage = message;
            }
            return health;
        }
        catch (error) {
            this.connectionState = "unavailable";
            this.connectionMessage = String(sanitizeMetadata(error instanceof Error ? error.message : "backend status failed"));
            return { state: "unavailable", checked_at: this.nowIso(), message: this.connectionMessage };
        }
    }
    capabilities() {
        return {
            schema: LAB_CAPABILITY_SCHEMA,
            instrument_id: this.instrumentId,
            kind: this.kind,
            actions: cloneDescriptors(this.descriptorList),
            limits: {},
            health: this.capabilityHealth(),
            provenance: "real",
        };
    }
    descriptors() {
        return cloneDescriptors(this.descriptorList);
    }
    async calibration() {
        const record = this.configuredCalibration ?? missingCalibration(this.instrumentId);
        return { ...structuredClone(record), metadata: { configured: this.configuredCalibration !== undefined } };
    }
    async read(parameters = {}) {
        if (this.mode === "shadow") {
            return { observations: [], artifacts: [], metadata: { operation: "sila2_status", shadow: true } };
        }
        if (!(await this.ensureConnected())) {
            throw new Error(`BACKEND_UNAVAILABLE: ${this.connectionMessage}`);
        }
        try {
            const response = await this.transport.send({ feature: this.feature, operation: "read", parameters });
            if (response.status !== "ok") {
                throw new Error(`${response.error?.code ?? "SILA_READ_FAILED"}: ${sanitizeMetadata(response.error?.message ?? "read failed")}`);
            }
            const observations = parseObservations(response.payload);
            const artifacts = parseArtifacts(response.payload);
            if (observations === undefined || artifacts === undefined) {
                throw new Sila2ValidationError("Invalid read payload", sanitizeMetadata(response.payload));
            }
            return {
                observations,
                artifacts,
                metadata: {
                    operation: "sila2_read",
                    feature: this.feature,
                    ...(response.payload === undefined ? {} : { raw: sanitizeMetadata(response.payload) }),
                    ...(response.metadata === undefined ? {} : { response: sanitizeMetadata(response.metadata) }),
                },
            };
        }
        catch (error) {
            if (error instanceof Sila2ValidationError)
                throw error;
            if (error instanceof HttpJsonTransportError) {
                this.connectionState = "unavailable";
                this.connectionMessage = String(sanitizeMetadata(error.message));
            }
            throw error;
        }
    }
    async execute(action, context = {}) {
        if (this.mode === "shadow") {
            return unavailableExecute("SHADOW_MODE_NO_ACTUATION", "Shadow mode never actuates hardware; no frame was sent.");
        }
        if (!isRecord(action) || !isNonEmptyString(action.id)) {
            return unavailableExecute("INVALID_ACTION", "Action id must be a non-empty string.");
        }
        if (action.instrument_id !== this.instrumentId) {
            return unavailableExecute("INSTRUMENT_MISMATCH", "Action instrument_id does not match configured adapter.");
        }
        const declared = this.descriptorList.find((entry) => entry.name === action.capability);
        if (declared === undefined) {
            return unavailableExecute("UNSUPPORTED_CAPABILITY", `Unsupported capability: ${String(action.capability)}.`);
        }
        if (action.effect !== declared.effect || action.risk !== declared.risk || action.reversible !== declared.reversible) {
            return unavailableExecute("CAPABILITY_METADATA_MISMATCH", `${declared.name} must be ${declared.effect}, ${declared.risk} risk, and ${declared.reversible ? "reversible" : "irreversible"}.`);
        }
        if (!isRecord(action.parameters)) {
            return unavailableExecute("INVALID_PARAMETERS", "Action parameters must be an object.");
        }
        if (action.effect === "physical") {
            if (!this.allowSupervisedPhysical) {
                return unavailableExecute("PHYSICAL_OPT_IN_REQUIRED", "Supervised physical execution requires the adapter allow_supervised_physical opt-in.");
            }
            if (!isNonEmptyString(context.approval_ref)) {
                return unavailableExecute("APPROVAL_REF_REQUIRED", "Supervised physical execution requires a non-empty approval_ref.");
            }
        }
        if (!(await this.ensureConnected())) {
            return unavailableExecute("BACKEND_UNAVAILABLE", this.connectionMessage);
        }
        const metadata = { action_id: action.id };
        if (isNonEmptyString(context.approval_ref))
            metadata.approval_ref = context.approval_ref;
        try {
            const response = await this.transport.send({
                feature: this.feature,
                operation: "command",
                command: action.capability,
                parameters: action.parameters,
                metadata,
            });
            if (response.status !== "ok") {
                return unavailableExecute(response.error?.code ?? "SILA_COMMAND_FAILED", String(sanitizeMetadata(response.error?.message ?? "SiLA 2 command failed")));
            }
            const observations = parseObservations(response.payload);
            const artifacts = parseArtifacts(response.payload);
            if (observations === undefined || artifacts === undefined) {
                return unavailableExecute("INVALID_RESPONSE", "SiLA 2 command response payload failed contract validation.");
            }
            const resultArtifacts = artifacts.length > 0
                ? artifacts
                : [{ sha256: sha256({ action_id: action.id, command: action.capability, payload: response.payload ?? null }), media_type: "application/json" }];
            return { status: "succeeded", observations, artifacts: resultArtifacts };
        }
        catch (error) {
            const transportError = error instanceof Error ? error : undefined;
            const code = transportError?.code ?? "TRANSPORT_ERROR";
            const message = String(sanitizeMetadata(transportError?.message ?? "SiLA 2 command request failed"));
            if (code === "TIMEOUT" || code === "NETWORK_ERROR") {
                this.connectionState = "unavailable";
                this.connectionMessage = message;
            }
            return {
                status: code === "TIMEOUT" || code === "NETWORK_ERROR" ? "unknown" : "failed",
                observations: [],
                artifacts: [],
                error: { code, message },
                metadata: sanitizeMetadata(transportError?.metadata),
            };
        }
    }
    isStoppedLocally() {
        return this.stoppedLocally;
    }
    async stop() {
        if (this.mode === "shadow" || this.connectionState !== "connected") {
            this.stoppedLocally = true;
            return;
        }
        try {
            const response = await this.transport.send({
                feature: this.feature,
                operation: "command",
                command: "safety_stop",
                parameters: {},
            });
            this.stoppedLocally = response.status === "ok";
        }
        catch {
            this.stoppedLocally = false;
        }
    }
}
