/**
 * Optional PyLabRobot backend adapter. Detection is a local Python probe with
 * an injectable runner; no package is installed and no hardware is contacted.
 */
import { spawnSync } from "node:child_process";
import { LAB_CAPABILITY_SCHEMA, validateCalibrationRecord, validateDriverHealth, validateDriverIdentity, } from "../../lab-contracts/src/index.js";
import { cloneDescriptors, unavailableExecute, } from "./adapter.js";
export const PYLABROBOT_ADAPTER_NAME = "pylabrobot";
export const PYLABROBOT_INSTRUMENT_ID = "pylabrobot-liquid-handler";
const PROBE_ARGS = ["-c", "import importlib.metadata as m; print(m.version('pylabrobot'))"];
/** Default probe: `python3 -c ...` via spawnSync with no shell and a bounded timeout. */
export function probePyLabRobot(runner) {
    const run = runner ?? ((command, args) => {
        const result = spawnSync(command, [...args], { encoding: "utf8", timeout: 5_000, windowsHide: true });
        return {
            status: result.status,
            stdout: result.stdout ?? undefined,
            stderr: result.stderr ?? undefined,
            ...(result.error === undefined ? {} : { error: result.error }),
        };
    });
    try {
        const result = run("python3", PROBE_ARGS);
        if (result.error !== undefined) {
            return { available: false, error: `python3 probe failed: ${result.error.message}` };
        }
        if (result.status !== 0) {
            return { available: false, error: "PyLabRobot backend not installed" };
        }
        const version = (result.stdout ?? "").trim().split(/\r?\n/)[0]?.trim();
        if (version === undefined || version.length === 0) {
            return { available: false, error: "PyLabRobot probe returned no version" };
        }
        return { available: true, version };
    }
    catch (error) {
        return { available: false, error: error instanceof Error ? error.message : "PyLabRobot probe failed" };
    }
}
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEFAULT_DESCRIPTORS = [
    { name: "read_status", effect: "read", risk: "low", reversible: true },
    { name: "safety_stop", effect: "safety", risk: "low", reversible: true },
    { name: "dispense", effect: "physical", risk: "moderate", reversible: false },
    { name: "transfer", effect: "physical", risk: "moderate", reversible: false },
    { name: "wash", effect: "physical", risk: "moderate", reversible: false },
];
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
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
export class PyLabRobotDriver {
    name = PYLABROBOT_ADAPTER_NAME;
    adapter = PYLABROBOT_ADAPTER_NAME;
    mode;
    instrumentId;
    kind;
    model = "PyLabRobot backend";
    probe;
    descriptorList;
    configuredCalibration;
    allowSupervisedPhysical;
    clock;
    connectionState = "disconnected";
    connectionMessage = "not connected";
    probeState = "unknown";
    probeMessage = "backend not probed";
    backendVersion;
    stoppedLocally = false;
    constructor(options = {}) {
        this.mode = options.mode ?? "shadow";
        if (this.mode !== "shadow" && this.mode !== "supervised")
            throw new TypeError("mode must be shadow or supervised");
        this.instrumentId = safeId(options.instrument_id ?? PYLABROBOT_INSTRUMENT_ID, "instrument_id");
        this.kind = safeId(options.kind ?? "pylabrobot", "kind");
        this.probe = options.probe ?? (() => probePyLabRobot());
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
        if (this.probeState === "available")
            return "healthy";
        if (this.probeState === "unavailable")
            return "unavailable";
        return "unknown";
    }
    async ensureProbed() {
        if (this.probeState !== "unknown")
            return this.probeState === "available";
        try {
            const result = await this.probe();
            if (isRecord(result) && result.available === true) {
                this.probeState = "available";
                this.backendVersion = typeof result.version === "string" ? result.version : undefined;
                this.probeMessage = `PyLabRobot backend detected${this.backendVersion === undefined ? "" : ` (${this.backendVersion})`}; no hardware session established.`;
                return true;
            }
            this.probeState = "unavailable";
            this.probeMessage = isRecord(result) && typeof result.error === "string" && result.error.trim()
                ? result.error
                : "PyLabRobot backend not installed";
            return false;
        }
        catch (error) {
            this.probeState = "unavailable";
            this.probeMessage = error instanceof Error ? error.message : "PyLabRobot probe failed";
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
            ...(this.backendVersion === undefined ? {} : { metadata: { backend: "pylabrobot", version: this.backendVersion } }),
        };
    }
    async connect() {
        const available = await this.ensureProbed();
        if (available) {
            this.connectionState = "connected";
            this.connectionMessage = this.probeMessage;
        }
        else {
            this.connectionState = "unavailable";
            this.connectionMessage = this.probeMessage;
        }
        return this.connectionStatus();
    }
    async status() {
        if (this.probeState === "unknown")
            await this.connect();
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
        const identity = {
            instrument_id: this.instrumentId,
            kind: this.kind,
            model: this.model,
            serial: this.instrumentId,
            ...(this.backendVersion === undefined ? {} : { firmware: `pylabrobot-${this.backendVersion}` }),
        };
        const errors = validateDriverIdentity(identity);
        if (errors.length > 0)
            throw new TypeError(errors.join("; "));
        return identity;
    }
    async health() {
        const available = await this.ensureProbed();
        if (!available) {
            return { state: "unavailable", checked_at: this.nowIso(), message: this.probeMessage };
        }
        const health = {
            state: "healthy",
            checked_at: this.nowIso(),
            message: this.probeMessage,
        };
        const errors = validateDriverHealth(health);
        if (errors.length > 0)
            throw new TypeError(errors.join("; "));
        return health;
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
    async read() {
        const available = await this.ensureProbed();
        if (!available)
            throw new Error(`BACKEND_UNAVAILABLE: ${this.probeMessage}`);
        return {
            observations: [],
            artifacts: [],
            metadata: {
                operation: "pylabrobot_status",
                backend: "pylabrobot",
                ...(this.backendVersion === undefined ? {} : { version: this.backendVersion }),
                hardware_connected: false,
            },
        };
    }
    async execute(action, context = {}) {
        if (this.mode === "shadow") {
            return unavailableExecute("SHADOW_MODE_NO_ACTUATION", "Shadow mode never actuates hardware.");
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
        const available = await this.ensureProbed();
        if (!available)
            return unavailableExecute("BACKEND_UNAVAILABLE", this.probeMessage);
        return unavailableExecute("PYLABROBOT_EXECUTION_UNSUPPORTED", "PyLabRobot backend detected, but the hardware command bridge is not implemented in this slice; no action was performed.");
    }
    isStoppedLocally() {
        return this.stoppedLocally;
    }
    async stop() {
        this.stoppedLocally = true;
    }
}
