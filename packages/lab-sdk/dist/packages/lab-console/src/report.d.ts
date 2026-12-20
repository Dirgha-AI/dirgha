/**
 * Read-only artifact adapter for the console report viewer.
 *
 * Turns scanned Lab artifacts into view models the single-page UI can render
 * without trusting artifact contents: campaign evidence bundles become a
 * verification badge, receipt summary and event timeline; protocols become an
 * ordered step viewer; everything else becomes a labelled JSON preview.
 *
 * The badge rule is fail-closed: only a verified signature with an intact
 * hash chain is green. Unsigned, failed, tampered and unavailable bundles are
 * never green.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import type { ScannedArtifact } from "./scan.js";
export type EvidenceBadgeStatus = "verified" | "unsigned" | "failed" | "unavailable";
export type EvidenceBadgeTone = "good" | "warn" | "bad" | "neutral";
export interface EvidenceBadge {
    readonly status: EvidenceBadgeStatus;
    readonly tone: EvidenceBadgeTone;
    readonly label: string;
    readonly detail: string;
    readonly errors: readonly string[];
}
export interface EvidenceVerificationLike {
    readonly ok?: boolean;
    readonly verified?: boolean;
    readonly trust?: string | null;
    readonly errors?: readonly string[];
}
export interface ReportEvent {
    readonly seq: number;
    readonly ts: string;
    readonly type: string;
    readonly summary: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly hash: string;
    readonly prevHash: string;
}
export interface ReportArtifactRef {
    readonly sha256: string;
    readonly uri: string | null;
    readonly mediaType: string | null;
}
export interface EvidenceReceiptView {
    readonly scheme: string | null;
    readonly signed: boolean;
    readonly signature: string | null;
    readonly issuedAt: string | null;
    readonly headHash: string | null;
    readonly manifestSha256: string | null;
    readonly lastSeq: number | null;
}
export interface EvidenceReportView {
    readonly kind: "evidence";
    readonly path: string;
    readonly schema: string;
    readonly title: string;
    readonly campaignId: string | null;
    readonly protocol: {
        readonly protocolId: string | null;
        readonly version: string | null;
        readonly sha256: string | null;
    } | null;
    readonly workcellId: string | null;
    readonly agent: string | null;
    readonly provenance: string | null;
    readonly createdAt: string | null;
    readonly receipt: EvidenceReceiptView | null;
    readonly artifacts: readonly ReportArtifactRef[];
    readonly timeline: readonly ReportEvent[];
    readonly badge: EvidenceBadge;
    readonly errors: readonly string[];
}
export interface ProtocolStepView {
    readonly id: string;
    readonly action: string;
    readonly instrument: string | null;
    readonly hazard: string | null;
    readonly maxDurationS: number | null;
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly preconditions: readonly string[];
    readonly postconditions: readonly string[];
}
export interface ProtocolReportView {
    readonly kind: "protocol";
    readonly path: string;
    readonly schema: string;
    readonly protocolId: string | null;
    readonly version: string | null;
    readonly name: string | null;
    readonly hazards: readonly string[];
    readonly stopConditions: readonly string[];
    readonly steps: readonly ProtocolStepView[];
}
export interface GenericReportView {
    readonly kind: "artifact";
    readonly path: string;
    readonly schema: string;
    readonly category: string;
    readonly summary: string;
    readonly data: unknown;
}
export type ReportView = EvidenceReportView | ProtocolReportView | GenericReportView;
/**
 * Decide how an evidence verification result is presented.
 *
 * Green (`good`) requires an explicit verified decision, a signed scheme and
 * no errors. Unsigned chains are shown as a warning and are never green;
 * tampered, malformed, or unavailable results are shown as failed.
 */
export declare function classifyEvidenceBadge(verification: EvidenceVerificationLike | null | undefined): EvidenceBadge;
/** Adapt one scanned artifact and its parsed JSON into a report view model. */
export declare function buildReportView(artifact: ScannedArtifact, value: unknown, verification?: EvidenceVerificationLike | null): ReportView;
