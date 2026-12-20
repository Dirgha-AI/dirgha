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
import type { UpdateChannel } from "./channel.js";
import { type LabTrustStore } from "../../lab-evidence/src/trust-store.js";
import { type FleetEd25519Key, type FleetHmacKey } from "./release.js";
import { type FleetUpdateState } from "./state.js";
export declare const FLEET_UPDATE_AGENT_SCHEMA: "dirgha.lab.fleet-update-agent/1";
export type FleetUpdateAgentAction = "noop" | "applied" | "rolled_back" | "refused";
/**
 * Result of one poll. `ok` is true only for `noop` and `applied`.
 * `rolled_back` means the release was applied and then undone because the
 * health check failed or threw; `refused` means nothing was written.
 */
export interface FleetUpdateAgentReport {
    readonly schema: typeof FLEET_UPDATE_AGENT_SCHEMA;
    readonly ok: boolean;
    readonly action: FleetUpdateAgentAction;
    readonly release_id?: string;
    readonly from_versions?: Readonly<Record<string, string>>;
    readonly to_versions?: Readonly<Record<string, string>>;
    readonly reason?: string;
}
export type FleetUpdateAgentHealthCheck = (state: FleetUpdateState) => Promise<boolean> | boolean;
export interface FleetUpdateAgentOptions {
    readonly channel: UpdateChannel;
    readonly publicKey?: FleetEd25519Key;
    readonly trustStore?: LabTrustStore;
    readonly keyId?: string;
    readonly verificationNow?: () => Date | string;
    readonly allowLegacyHmac?: boolean;
    readonly hmacKey?: FleetHmacKey;
    readonly statePath: string;
    readonly healthCheck?: FleetUpdateAgentHealthCheck;
    readonly now?: () => Date;
}
export declare class FleetUpdateAgent {
    private readonly channel;
    private readonly verification;
    private readonly verificationNow;
    private readonly statePath;
    private readonly healthCheck;
    private readonly now;
    constructor(options: FleetUpdateAgentOptions);
    private removeBackup;
    private noop;
    private refused;
    private applied;
    private rolledBack;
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
    poll(): Promise<FleetUpdateAgentReport>;
}
