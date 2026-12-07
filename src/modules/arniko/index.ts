/**
 * Arniko module adapter for the Dirgha module host.
 *
 * Arniko remains an evidence producer. This adapter never grants permission and
 * never calls a finding "clean"; it validates the canonical findings document,
 * accounts for scanner coverage and links the exact artifact by digest.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { createHash } from "node:crypto";
import { canonicalizeJcs } from "../../safety/lokahi-crypto.js";
import type {
  ActionContext,
  ActionResult,
  DirghaModule,
  EvidenceBundle,
  EvidenceReference,
  ModuleHealth,
  ModuleManifest,
  VerificationResult,
} from "../index.js";

export const ARNIKO_FINDINGS_SCHEMA = "arniko.findings/2";

export interface ArnikoScannerEntry {
  readonly id: string;
  readonly version: string | null;
  readonly status: "completed" | "skipped" | "failed";
  readonly skipReason?: string | null;
  readonly failureKind?: string | null;
  readonly reason?: string | null;
  readonly durationMs?: number | null;
  readonly findings: number;
}

export interface ArnikoCoverage {
  readonly requested: number;
  readonly completed: number;
  readonly skipped: number;
  readonly failed: number;
  readonly skippedScanners: readonly string[];
  readonly failedScanners: readonly string[];
  readonly notLocated?: number;
  readonly analysis?: unknown;
}

export interface ArnikoFindingsDocument {
  readonly schema: typeof ARNIKO_FINDINGS_SCHEMA;
  readonly scanners: readonly ArnikoScannerEntry[];
  readonly coverage: ArnikoCoverage;
  readonly findings: readonly unknown[];
  readonly summary: { readonly total: number; readonly [key: string]: unknown };
  readonly states: Readonly<Record<string, number>>;
  readonly [key: string]: unknown;
}

export interface ArnikoBackend {
  health?(): ModuleHealth | Promise<ModuleHealth>;
  getEvidence(actionId: string): Promise<ArnikoFindingsDocument | null> | ArnikoFindingsDocument | null;
}

export interface ArnikoModuleOptions {
  readonly backend: ArnikoBackend;
  readonly version?: string;
  readonly artifactDigest: string;
  readonly signatureRef: string;
  readonly platforms?: readonly string[];
  readonly source?: { readonly repository?: string; readonly commit?: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[A-Za-z0-9_-]{16,}$/.test(value);
}

export function validateArnikoFindingsDocument(document: unknown): string[] {
  if (!isRecord(document)) return ["document must be an object"];
  const errors: string[] = [];
  if (document.schema !== ARNIKO_FINDINGS_SCHEMA) errors.push(`schema must be ${ARNIKO_FINDINGS_SCHEMA}`);
  if (!Array.isArray(document.scanners)) errors.push("scanners must be an array");
  if (!Array.isArray(document.findings)) errors.push("findings must be an array");
  if (!isRecord(document.coverage)) errors.push("coverage must be an object");
  if (!isRecord(document.summary)) errors.push("summary must be an object");
  if (!isRecord(document.states)) errors.push("states must be an object");

  if (Array.isArray(document.scanners)) {
    for (const [index, scanner] of document.scanners.entries()) {
      if (!isRecord(scanner)) {
        errors.push(`scanners[${index}] must be an object`);
        continue;
      }
      if (!isNonEmptyString(scanner.id)) errors.push(`scanners[${index}].id must be a non-empty string`);
      if (!["completed", "skipped", "failed"].includes(scanner.status as string)) {
        errors.push(`scanners[${index}].status is invalid`);
      }
      if (scanner.version !== null && !isNonEmptyString(scanner.version)) {
        errors.push(`scanners[${index}].version must be a non-empty string or null`);
      }
      if (typeof scanner.findings !== "number" || !Number.isInteger(scanner.findings) || scanner.findings < 0) {
        errors.push(`scanners[${index}].findings must be a non-negative integer`);
      }
    }
  }

  if (isRecord(document.coverage)) {
    const counts = { completed: 0, skipped: 0, failed: 0 };
    for (const scanner of Array.isArray(document.scanners) ? document.scanners : []) {
      if (
        isRecord(scanner)
        && (scanner.status === "completed" || scanner.status === "skipped" || scanner.status === "failed")
      ) {
        counts[scanner.status] += 1;
      }
    }
    for (const status of ["completed", "skipped", "failed"] as const) {
      if (document.coverage[status] !== counts[status]) {
        errors.push(`coverage.${status} does not match scanner statuses`);
      }
    }
    if (document.coverage.requested !== (Array.isArray(document.scanners) ? document.scanners.length : -1)) {
      errors.push("coverage.requested does not match scanner count");
    }
  }

  if (Array.isArray(document.findings) && isRecord(document.summary)) {
    if (document.summary.total !== document.findings.length) {
      errors.push("summary.total does not match findings length");
    }
  }

  return errors;
}

export function arnikoFindingsDigest(document: ArnikoFindingsDocument): string {
  return `sha256:${createHash("sha256").update(canonicalizeJcs(document), "utf8").digest("hex")}`;
}

function evidenceReference(document: ArnikoFindingsDocument): EvidenceReference {
  return {
    type: ARNIKO_FINDINGS_SCHEMA,
    digest: arnikoFindingsDigest(document),
    state: "present",
  };
}

export function createArnikoModule(options: ArnikoModuleOptions): DirghaModule {
  const manifest: ModuleManifest = {
    name: "arniko",
    version: options.version ?? "0.3.0",
    apiVersion: 1,
    capabilities: ["scan.execute", "evidence.findings"],
    decisionOwnership: [],
    licenses: ["Apache-2.0 OR MPL-2.0"],
    platforms: options.platforms ?? ["linux-x64", "windows-x64", "macos-arm64"],
    isolation: "sidecar",
    resources: {
      maxRssMb: 1024,
      startupBudgetMs: 10_000,
      decisionBudgetP95Ms: 30_000,
    },
    evidenceSchemas: [ARNIKO_FINDINGS_SCHEMA],
    artifact: { digest: options.artifactDigest, signatureRef: options.signatureRef },
    ...(options.source ? { source: options.source } : {}),
  };

  return {
    manifest: () => manifest,
    init: async () => options.backend.health?.() ?? { healthy: true },
    afterAction: async (context: ActionContext, _result: ActionResult) => {
      const document = await options.backend.getEvidence(context.actionId);
      if (!document) {
        return {
          reasonCode: "ARNIKO_EVIDENCE_MISSING",
          evidenceRefs: [{ type: ARNIKO_FINDINGS_SCHEMA, state: "missing" }],
          observations: [{ actionId: context.actionId, status: "missing" }],
        };
      }
      const errors = validateArnikoFindingsDocument(document);
      if (errors.length > 0) {
        return {
          reasonCode: "ARNIKO_EVIDENCE_INVALID",
          evidenceRefs: [{ type: ARNIKO_FINDINGS_SCHEMA, state: "invalid" }],
          observations: [{ actionId: context.actionId, errors }],
        };
      }
      return {
        reasonCode: "ARNIKO_EVIDENCE_RECORDED",
        evidenceRefs: [evidenceReference(document)],
        observations: [{
          actionId: context.actionId,
          coverage: document.coverage,
          summary: document.summary,
        }],
      };
    },
    verifyEvidence: async (bundle: EvidenceBundle): Promise<VerificationResult> => {
      const references = bundle.evidenceRefs.filter((reference) => reference.type === ARNIKO_FINDINGS_SCHEMA);
      if (references.length === 0) {
        return { valid: true, reasonCode: "ARNIKO_NOT_APPLICABLE", checks: [] };
      }
      const errors: string[] = [];
      for (const reference of references) {
        if (reference.state !== "present") errors.push("Arniko evidence is not present");
        if (!isDigest(reference.digest)) errors.push("Arniko evidence digest is missing or invalid");
      }
      return {
        valid: errors.length === 0,
        reasonCode: errors.length === 0 ? "ARNIKO_EVIDENCE_DIGEST_VALID" : "ARNIKO_EVIDENCE_INVALID",
        checks: references.map((reference) => ({ type: reference.type, digest: reference.digest })),
        evidenceRefs: references,
      };
    },
  };
}
