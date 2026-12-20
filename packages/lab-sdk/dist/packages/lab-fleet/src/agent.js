/**
 * Fleet update agent: poll an update channel, select the highest semver
 * release, verify it, apply it to the durable update state, and health-check
 * the result. A failed health check restores the backed-up previous state.
 *
 * Everything is local and fail-closed. A release that does not verify, that
 * would downgrade a member, or that fails to apply is refused with the state
 * left exactly as it was. Nothing here contacts a member, downloads an
 * artifact or flashes hardware.
 */
import { existsSync, rmSync } from "node:fs";
import { FleetError } from "./errors.js";
import { publicEd25519Key } from "../../lab-evidence/src/crypto.js";
import { validateTrustStore } from "../../lab-evidence/src/trust-store.js";
import { compareStrings, errorMessage, isNonEmptyString, isRecord, isTimestamp, toIsoTimestamp } from "./internal.js";
import { verifyFleetRelease, } from "./release.js";
import { compareSemver, isSemver } from "./semver.js";
import { createFleetUpdateState, loadFleetUpdateState, restoreFleetUpdateState, saveFleetUpdateState, } from "./state.js";
import { applyFleetRelease } from "./update.js";
export const FLEET_UPDATE_AGENT_SCHEMA = "dirgha.lab.fleet-update-agent/1";
function isValidHmacKey(value) {
    if (typeof value === "string")
        return value.length > 0;
    return value instanceof Uint8Array && value.byteLength > 0;
}
/** True when every member of the release is already at its target version. */
function isReleaseApplied(state, manifest) {
    const current = new Map(state.members.map((member) => [member.member_id, member]));
    return manifest.members.every((member) => {
        const existing = current.get(member.member_id);
        return existing !== undefined && existing.workcell_id === member.workcell_id && existing.version === member.to_version;
    });
}
/** Build a member-ID-keyed version map from an apply report, or undefined when empty. */
function versionMap(applied, field) {
    if (applied.length === 0)
        return undefined;
    const sorted = [...applied].sort((left, right) => compareStrings(left.member_id, right.member_id));
    return Object.fromEntries(sorted.map((entry) => [entry.member_id, entry[field]]));
}
export class FleetUpdateAgent {
    channel;
    verification;
    verificationNow;
    statePath;
    healthCheck;
    now;
    constructor(options) {
        if (!isRecord(options)) {
            throw new FleetError("INVALID_INPUT", "FleetUpdateAgent requires an options object");
        }
        const channel = options.channel;
        if (!isRecord(channel) ||
            !isNonEmptyString(channel.channel_id) ||
            typeof channel.list !== "function" ||
            typeof channel.fetch !== "function") {
            throw new FleetError("INVALID_INPUT", "channel must implement UpdateChannel", { field: "channel" });
        }
        if (options.publicKey !== undefined && publicEd25519Key(options.publicKey) === null) {
            throw new FleetError("INVALID_INPUT", "publicKey must be a valid Ed25519 public CryptoKey or PEM", { field: "publicKey" });
        }
        if (options.trustStore !== undefined) {
            const storeErrors = validateTrustStore(options.trustStore);
            if (storeErrors.length > 0) {
                throw new FleetError("INVALID_INPUT", `trustStore is invalid: ${storeErrors.join("; ")}`, { field: "trustStore" });
            }
        }
        if (options.keyId !== undefined && !isNonEmptyString(options.keyId)) {
            throw new FleetError("INVALID_INPUT", "keyId must be a non-empty string", { field: "keyId" });
        }
        if (options.allowLegacyHmac !== undefined && typeof options.allowLegacyHmac !== "boolean") {
            throw new FleetError("INVALID_INPUT", "allowLegacyHmac must be a boolean", { field: "allowLegacyHmac" });
        }
        if (options.hmacKey !== undefined && options.allowLegacyHmac !== true) {
            throw new FleetError("INVALID_INPUT", "legacy hmacKey requires explicit allowLegacyHmac acceptance; use publicKey or trustStore", { field: "hmacKey" });
        }
        if (options.allowLegacyHmac === true && !isValidHmacKey(options.hmacKey)) {
            throw new FleetError("INVALID_INPUT", "hmacKey must be a non-empty string or byte array", { field: "hmacKey" });
        }
        if (options.publicKey === undefined &&
            options.trustStore === undefined &&
            !(options.allowLegacyHmac === true && isValidHmacKey(options.hmacKey))) {
            throw new FleetError("INVALID_INPUT", "FleetUpdateAgent requires publicKey, trustStore, or allowLegacyHmac with hmacKey");
        }
        if (options.verificationNow !== undefined && typeof options.verificationNow !== "function") {
            throw new FleetError("INVALID_INPUT", "verificationNow must be a function returning a timestamp", { field: "verificationNow" });
        }
        if (!isNonEmptyString(options.statePath)) {
            throw new FleetError("INVALID_INPUT", "statePath must be a non-empty string", { field: "statePath" });
        }
        if (options.healthCheck !== undefined && typeof options.healthCheck !== "function") {
            throw new FleetError("INVALID_INPUT", "healthCheck must be a function", { field: "healthCheck" });
        }
        if (options.now !== undefined && typeof options.now !== "function") {
            throw new FleetError("INVALID_INPUT", "now must be a function returning a Date", { field: "now" });
        }
        this.channel = options.channel;
        this.verification = {
            ...(options.publicKey === undefined ? {} : { publicKey: options.publicKey }),
            ...(options.trustStore === undefined ? {} : { trustStore: options.trustStore }),
            ...(options.keyId === undefined ? {} : { keyId: options.keyId }),
            ...(options.allowLegacyHmac === undefined ? {} : { allowLegacyHmac: options.allowLegacyHmac }),
            ...(options.hmacKey === undefined ? {} : { hmacKey: options.hmacKey }),
        };
        this.verificationNow = options.verificationNow;
        this.statePath = options.statePath;
        this.healthCheck = options.healthCheck;
        this.now = options.now ?? (() => new Date());
    }
    removeBackup(path) {
        try {
            rmSync(path, { force: true });
        }
        catch {
            // A leftover backup is harmless; never fail a completed update over it.
        }
    }
    noop(releaseId, reason) {
        return {
            schema: FLEET_UPDATE_AGENT_SCHEMA,
            ok: true,
            action: "noop",
            ...(releaseId === undefined ? {} : { release_id: releaseId }),
            reason,
        };
    }
    refused(releaseId, reason) {
        return {
            schema: FLEET_UPDATE_AGENT_SCHEMA,
            ok: false,
            action: "refused",
            ...(releaseId === undefined ? {} : { release_id: releaseId }),
            reason,
        };
    }
    applied(releaseId, result) {
        const fromVersions = versionMap(result.report.applied, "from_version");
        const toVersions = versionMap(result.report.applied, "to_version");
        return {
            schema: FLEET_UPDATE_AGENT_SCHEMA,
            ok: true,
            action: "applied",
            release_id: releaseId,
            ...(fromVersions === undefined ? {} : { from_versions: fromVersions }),
            ...(toVersions === undefined ? {} : { to_versions: toVersions }),
        };
    }
    rolledBack(releaseId, result, reason) {
        const fromVersions = versionMap(result.report.applied, "from_version");
        const toVersions = versionMap(result.report.applied, "to_version");
        return {
            schema: FLEET_UPDATE_AGENT_SCHEMA,
            ok: false,
            action: "rolled_back",
            release_id: releaseId,
            ...(fromVersions === undefined ? {} : { from_versions: fromVersions }),
            ...(toVersions === undefined ? {} : { to_versions: toVersions }),
            reason,
        };
    }
    /**
     * Run one update cycle.
     *
     * 1. List the channel and select the highest semver release.
     * 2. No-op when that release is already applied.
     * 3. Fetch, verify the Ed25519 signature and manifest, and refuse tampered or downgrade
     *    releases before any state is touched.
     * 4. Back up the previous state, apply, health-check, and restore the
     *    backup if the check returns false or throws.
     */
    async poll() {
        let listed;
        try {
            listed = await this.channel.list();
        }
        catch (error) {
            return this.refused(undefined, `channel ${this.channel.channel_id} list failed: ${errorMessage(error)}`);
        }
        if (!Array.isArray(listed)) {
            return this.refused(undefined, `channel ${this.channel.channel_id} did not return an array of releases`);
        }
        if (listed.length === 0) {
            return this.noop(undefined, `channel ${this.channel.channel_id} has no releases`);
        }
        for (const entry of listed) {
            if (!isRecord(entry) ||
                !isNonEmptyString(entry.release_id) ||
                !isSemver(entry.version) ||
                !isTimestamp(entry.published_at)) {
                return this.refused(undefined, `channel ${this.channel.channel_id} returned an invalid release entry`);
            }
        }
        const entries = [...listed].sort((left, right) => compareSemver(right.version, left.version) || compareStrings(left.release_id, right.release_id));
        const entry = entries[0];
        let sealed;
        try {
            sealed = await this.channel.fetch(entry.release_id);
        }
        catch (error) {
            return this.refused(entry.release_id, `release ${entry.release_id} could not be fetched: ${errorMessage(error)}`);
        }
        const verification = verifyFleetRelease(sealed, {
            ...this.verification,
            ...(this.verificationNow === undefined ? {} : { now: this.verificationNow() }),
        });
        if (!verification.ok) {
            return this.refused(entry.release_id, `release ${entry.release_id} failed verification: ${verification.errors.join("; ")}`);
        }
        const manifest = sealed.manifest;
        if (manifest.release_id !== entry.release_id || manifest.version !== entry.version) {
            return this.refused(entry.release_id, `channel entry ${entry.release_id}@${entry.version} does not match sealed manifest ${manifest.release_id}@${manifest.version}`);
        }
        let current;
        let hadState;
        try {
            hadState = existsSync(this.statePath);
            current = hadState ? loadFleetUpdateState(this.statePath) : createFleetUpdateState([]);
        }
        catch (error) {
            return this.refused(entry.release_id, `failed to load update state ${this.statePath}: ${errorMessage(error)}`);
        }
        if (isReleaseApplied(current, manifest)) {
            return this.noop(entry.release_id, `release ${entry.release_id} is already applied`);
        }
        let result;
        try {
            result = applyFleetRelease(sealed, {
                ...this.verification,
                ...(this.verificationNow === undefined ? {} : { now: this.verificationNow() }),
                state: current,
                appliedAt: toIsoTimestamp(this.now()),
            });
        }
        catch (error) {
            return this.refused(entry.release_id, `release ${entry.release_id} could not be applied: ${errorMessage(error)}`);
        }
        if (!result.report.ok) {
            const reasons = result.report.refused.map((refusal) => `${refusal.member_id}: ${refusal.reason}`).join("; ");
            return this.refused(entry.release_id, `release ${entry.release_id} was refused: ${reasons}`);
        }
        const backupPath = `${this.statePath}.backup`;
        if (hadState) {
            try {
                saveFleetUpdateState(backupPath, current);
            }
            catch (error) {
                return this.refused(entry.release_id, `failed to back up update state: ${errorMessage(error)}`);
            }
        }
        try {
            saveFleetUpdateState(this.statePath, result.state);
        }
        catch (error) {
            this.removeBackup(backupPath);
            return this.refused(entry.release_id, `failed to persist update state: ${errorMessage(error)}`);
        }
        let healthy = true;
        let healthReason;
        if (this.healthCheck !== undefined) {
            try {
                healthy = (await this.healthCheck(result.state)) === true;
                if (!healthy)
                    healthReason = `health check failed for release ${entry.release_id}`;
            }
            catch (error) {
                healthy = false;
                healthReason = `health check threw for release ${entry.release_id}: ${errorMessage(error)}`;
            }
        }
        if (!healthy) {
            if (hadState) {
                try {
                    restoreFleetUpdateState(backupPath, this.statePath);
                }
                catch (error) {
                    // The backup is deliberately kept for manual recovery.
                    throw new FleetError("UPDATE_STATE_IO", `Health check failed and the previous state could not be restored from ${backupPath}: ${errorMessage(error)}`, { backupPath, statePath: this.statePath });
                }
            }
            else {
                rmSync(this.statePath, { force: true });
            }
            this.removeBackup(backupPath);
            return this.rolledBack(entry.release_id, result, healthReason ?? `health check failed for release ${entry.release_id}`);
        }
        this.removeBackup(backupPath);
        return this.applied(entry.release_id, result);
    }
}
