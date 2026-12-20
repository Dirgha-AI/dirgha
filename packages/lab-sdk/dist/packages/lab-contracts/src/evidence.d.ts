/** Campaign evidence contracts shared by lab execution and verification. */
import type { LabProvenance, LabRawArtifact } from "./index.js";
export declare const CAMPAIGN_MANIFEST_SCHEMA: "dirgha.lab.campaign-manifest/1";
export declare const CAMPAIGN_RECEIPT_SCHEMA: "dirgha.lab.campaign-receipt/1";
export declare const CAMPAIGN_BUNDLE_SCHEMA: "dirgha.lab.campaign-bundle/1";
export declare const CAMPAIGN_SIGNATURE_SCHEMES: readonly ["unsigned-dev", "hmac-sha256-dev", "ed25519-v1"];
export type CampaignSignatureScheme = (typeof CAMPAIGN_SIGNATURE_SCHEMES)[number];
export interface CampaignManifest {
    readonly schema: typeof CAMPAIGN_MANIFEST_SCHEMA;
    readonly campaign_id: string;
    readonly protocol: {
        readonly protocol_id: string;
        readonly version: string;
        readonly sha256: string;
    };
    readonly workcell_id: string;
    readonly created_at: string;
    readonly agent: string;
    readonly provenance: LabProvenance;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
export interface CampaignEvent {
    readonly seq: number;
    readonly ts: string;
    readonly type: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly prev_hash: string;
    readonly hash: string;
}
export interface CampaignReceipt {
    readonly schema: typeof CAMPAIGN_RECEIPT_SCHEMA;
    readonly campaign_id: string;
    readonly manifest_sha256: string;
    readonly head_hash: string;
    readonly last_seq: number;
    readonly scheme: CampaignSignatureScheme;
    readonly signature: string | null;
    readonly issued_at: string;
    /** Optional trust-store key identifier bound into the signature. */
    readonly key_id?: string;
}
export interface CampaignEvidenceBundle {
    readonly schema: typeof CAMPAIGN_BUNDLE_SCHEMA;
    readonly manifest: CampaignManifest;
    readonly events: readonly CampaignEvent[];
    readonly receipt: CampaignReceipt;
    readonly artifacts: readonly LabRawArtifact[];
}
export declare function validateCampaignManifest(raw: unknown): string[];
export declare function validateCampaignReceipt(raw: unknown): string[];
export declare function validateCampaignBundle(raw: unknown): string[];
