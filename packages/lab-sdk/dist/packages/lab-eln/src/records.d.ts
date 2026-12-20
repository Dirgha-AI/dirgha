/**
 * Versioned ELN/LIMS records, sample chain-of-custody, e-signature ceremony,
 * approval states and an immutable hash-chained audit trail.
 *
 * This package provides tamper-evident record controls only. It does not claim
 * validation, 21 CFR Part 11 compliance, or GxP suitability.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { type JsonValue } from "./canonical.js";
import { type ElnActor, type ElnRole, type ElnSignatureMeaning } from "./roles.js";
export declare const ELN_RECORD_SCHEMA: "dirgha.lab.eln-record/1";
export declare const ELN_RECORD_VERSION_DOMAIN: "dirgha.lab.eln-record-version/1";
export declare const ELN_SIGNATURE_SCHEMA: "dirgha.lab.eln-signature/1";
export declare const ELN_SIGNATURE_DOMAIN: "dirgha.lab.eln-signature/1";
export declare const ELN_SAMPLE_SCHEMA: "dirgha.lab.eln-sample/1";
export declare const ELN_CUSTODY_EVENT_DOMAIN: "dirgha.lab.eln-custody-event/1";
export declare const ELN_SAMPLE_GENESIS_DOMAIN: "dirgha.lab.eln-sample-genesis/1";
export declare const ELN_AUDIT_EVENT_SCHEMA: "dirgha.lab.eln-audit-event/1";
export declare const ELN_AUDIT_EVENT_DOMAIN: "dirgha.lab.eln-audit-event/1";
export declare const ELN_AUDIT_GENESIS_SHA256: string;
export declare const ELN_RECORD_KINDS: readonly ["experiment", "sample", "protocol", "observation", "report"];
export type ElnRecordKind = (typeof ELN_RECORD_KINDS)[number];
export declare const ELN_APPROVAL_STATES: readonly ["draft", "in_review", "approved", "rejected"];
export type ElnApprovalState = (typeof ELN_APPROVAL_STATES)[number];
export declare const ELN_CUSTODY_EVENT_TYPES: readonly ["registered", "transferred", "received", "stored", "aliquoted", "consumed", "disposed"];
export type ElnCustodyEventType = (typeof ELN_CUSTODY_EVENT_TYPES)[number];
export type ElnSampleStatus = "active" | "consumed" | "disposed";
export interface ElnRecordVersion {
    readonly version: number;
    readonly created_at: string;
    readonly actor_id: string;
    readonly roles: readonly ElnRole[];
    readonly reason: string;
    readonly content: JsonValue;
    readonly content_sha256: string;
    readonly prev_version_sha256: string | null;
    readonly version_sha256: string;
}
export interface ElnSignature {
    readonly schema: typeof ELN_SIGNATURE_SCHEMA;
    readonly signature_id: string;
    readonly ceremony_id: string;
    readonly record_id: string;
    readonly version: number;
    /** SHA-256 of the canonical record version body; binds the signature. */
    readonly record_hash: string;
    readonly actor_id: string;
    readonly roles: readonly ElnRole[];
    readonly role: ElnRole;
    readonly meaning: ElnSignatureMeaning;
    readonly signed_at: string;
    readonly reason: string;
    /** Domain- and actor-separated digests of the two signing components. */
    readonly component_sha256: readonly [string, string];
    readonly signature_sha256: string;
}
export interface ElnRecordSnapshot {
    readonly schema: typeof ELN_RECORD_SCHEMA;
    readonly record_id: string;
    readonly kind: ElnRecordKind;
    readonly title: string;
    readonly created_at: string;
    readonly author_id: string;
    readonly head_version: number;
    readonly status: ElnApprovalState;
    readonly versions: readonly ElnRecordVersion[];
    readonly signatures: readonly ElnSignature[];
}
export interface ElnCustodyEvent {
    readonly type: ElnCustodyEventType;
    readonly seq: number;
    readonly occurred_at: string;
    readonly actor_id: string;
    readonly roles: readonly ElnRole[];
    readonly reason: string;
    readonly from_custodian: string | null;
    readonly to_custodian: string;
    readonly location: string | null;
    readonly prev_event_sha256: string;
    readonly event_sha256: string;
}
export interface ElnSampleSnapshot {
    readonly schema: typeof ELN_SAMPLE_SCHEMA;
    readonly sample_id: string;
    readonly name: string;
    readonly created_at: string;
    readonly status: ElnSampleStatus;
    readonly current_custodian: string;
    readonly current_location: string | null;
    readonly metadata?: JsonValue;
    readonly custody: readonly ElnCustodyEvent[];
}
export interface ElnAuditEvent {
    readonly schema: typeof ELN_AUDIT_EVENT_SCHEMA;
    readonly seq: number;
    readonly ts: string;
    readonly action: string;
    readonly actor_id: string;
    readonly roles: readonly ElnRole[];
    readonly reason: string;
    readonly target_type: "record" | "sample" | "store";
    readonly target_id: string;
    readonly details: {
        readonly [key: string]: JsonValue;
    };
    readonly prev_hash: string;
    readonly hash: string;
}
export interface ElnVerification {
    readonly valid: boolean;
    readonly errors: readonly string[];
}
export interface ElnSignatureVerificationOptions {
    /** Optional raw signing components to re-derive the stored component digests. */
    readonly components?: readonly [string, string];
}
export interface ElnStoreOptions {
    /** Injectable clock for deterministic tests; must return ISO-8601 UTC. */
    readonly clock?: () => string;
}
export interface ElnCreateRecordInput {
    readonly record_id: string;
    readonly kind: ElnRecordKind;
    readonly title: string;
    readonly actor: ElnActor;
    readonly reason: string;
    readonly content: JsonValue;
}
export interface ElnAddVersionInput {
    readonly actor: ElnActor;
    readonly reason: string;
    readonly content: JsonValue;
}
export interface ElnSignInput {
    readonly actor: ElnActor;
    readonly meaning: ElnSignatureMeaning;
    readonly components: readonly [string, string];
    readonly reason: string;
    readonly version?: number;
}
export interface ElnSignResult {
    readonly record: ElnRecordSnapshot;
    readonly signature: ElnSignature;
}
export interface ElnRegisterSampleInput {
    readonly sample_id: string;
    readonly name?: string;
    readonly actor: ElnActor;
    readonly reason: string;
    readonly custodian?: string;
    readonly location?: string;
    readonly metadata?: JsonValue;
}
export interface ElnTransferCustodyInput {
    readonly actor: ElnActor;
    readonly reason: string;
    readonly to_custodian: string;
    readonly location?: string;
    readonly event_type?: Exclude<ElnCustodyEventType, "registered">;
}
/** Verify a record version body against its content and chain hashes. */
export declare function computeElnVersionHash(recordId: string, version: Omit<ElnRecordVersion, "version_sha256">): string;
/**
 * Append-only store for ELN/LIMS records, samples, signatures and audit events.
 * Every returned object is a deep-frozen snapshot; internal state cannot be
 * mutated by callers.
 */
export declare class ElnStore {
    private readonly records;
    private readonly samples;
    private readonly auditEvents;
    private readonly signatureIds;
    private readonly ceremonyIds;
    private readonly clock;
    private signatureSequence;
    constructor(options?: ElnStoreOptions);
    private now;
    private appendAudit;
    private recordSnapshot;
    private sampleSnapshot;
    createRecord(input: ElnCreateRecordInput): ElnRecordSnapshot;
    addVersion(recordId: string, input: ElnAddVersionInput): ElnRecordSnapshot;
    sign(recordId: string, input: ElnSignInput): ElnSignResult;
    getRecord(recordId: string): ElnRecordSnapshot | undefined;
    listRecords(): ElnRecordSnapshot[];
    registerSample(input: ElnRegisterSampleInput): ElnSampleSnapshot;
    transferCustody(sampleId: string, input: ElnTransferCustodyInput): ElnSampleSnapshot;
    getSample(sampleId: string): ElnSampleSnapshot | undefined;
    listSamples(): ElnSampleSnapshot[];
    auditTrail(): ElnAuditEvent[];
    /** Verify every record, sample and audit chain currently held in the store. */
    verify(): ElnVerification;
}
/** Verify one signature envelope against a record snapshot. Never throws. */
export declare function verifyElnSignature(signatureInput: unknown, recordInput: unknown, options?: ElnSignatureVerificationOptions): ElnVerification;
/** Verify record structure, version chain, status transitions and signatures. */
export declare function verifyElnRecordSnapshot(input: unknown): ElnVerification;
/** Verify a sample's chain-of-custody events and derived holder/status fields. */
export declare function verifyElnSample(input: unknown): ElnVerification;
/** Verify the internal hash chain and required fields of ELN audit events. */
export declare function verifyElnAuditTrail(input: unknown): ElnVerification;
