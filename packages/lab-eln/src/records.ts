/**
 * Versioned ELN/LIMS records, sample chain-of-custody, e-signature ceremony,
 * approval states and an immutable hash-chained audit trail.
 *
 * This package provides tamper-evident record controls only. It does not claim
 * validation, 21 CFR Part 11 compliance, or GxP suitability.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalJson,
  componentDigest,
  deepFreeze,
  isIsoTimestamp,
  isNonEmptyString,
  isRecord,
  isSha256Hex,
  sha256CanonicalJson,
  sha256Hex,
  snapshot,
  type JsonValue,
} from "./canonical.js";
import { ElnError } from "./errors.js";
import {
  ELN_MEANING_PERMISSION,
  ELN_MEANING_ROLE,
  actorHasPermission,
  isElnRole,
  isElnSignatureMeaning,
  normalizeElnRoles,
  roleCanSignMeaning,
  roleGrantsEln,
  type ElnActor,
  type ElnRole,
  type ElnSignatureMeaning,
} from "./roles.js";

export const ELN_RECORD_SCHEMA = "dirgha.lab.eln-record/1" as const;
export const ELN_RECORD_VERSION_DOMAIN = "dirgha.lab.eln-record-version/1" as const;
export const ELN_SIGNATURE_SCHEMA = "dirgha.lab.eln-signature/1" as const;
export const ELN_SIGNATURE_DOMAIN = "dirgha.lab.eln-signature/1" as const;
export const ELN_SAMPLE_SCHEMA = "dirgha.lab.eln-sample/1" as const;
export const ELN_CUSTODY_EVENT_DOMAIN = "dirgha.lab.eln-custody-event/1" as const;
export const ELN_SAMPLE_GENESIS_DOMAIN = "dirgha.lab.eln-sample-genesis/1" as const;
export const ELN_AUDIT_EVENT_SCHEMA = "dirgha.lab.eln-audit-event/1" as const;
export const ELN_AUDIT_EVENT_DOMAIN = "dirgha.lab.eln-audit-event/1" as const;
export const ELN_AUDIT_GENESIS_SHA256 = sha256Hex("dirgha.lab.eln-audit-genesis/1");

export const ELN_RECORD_KINDS = ["experiment", "sample", "protocol", "observation", "report"] as const;
export type ElnRecordKind = (typeof ELN_RECORD_KINDS)[number];

export const ELN_APPROVAL_STATES = ["draft", "in_review", "approved", "rejected"] as const;
export type ElnApprovalState = (typeof ELN_APPROVAL_STATES)[number];

export const ELN_CUSTODY_EVENT_TYPES = [
  "registered",
  "transferred",
  "received",
  "stored",
  "aliquoted",
  "consumed",
  "disposed",
] as const;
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
  readonly details: { readonly [key: string]: JsonValue };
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

interface StoredRecord {
  readonly record_id: string;
  readonly kind: ElnRecordKind;
  readonly title: string;
  readonly created_at: string;
  readonly author_id: string;
  status: ElnApprovalState;
  readonly versions: ElnRecordVersion[];
  readonly signatures: ElnSignature[];
}

interface StoredSample {
  readonly sample_id: string;
  readonly name: string;
  readonly created_at: string;
  status: ElnSampleStatus;
  current_custodian: string;
  current_location: string | null;
  readonly metadata?: JsonValue;
  readonly custody: ElnCustodyEvent[];
}

function isRecordKind(value: unknown): value is ElnRecordKind {
  return typeof value === "string" && (ELN_RECORD_KINDS as readonly string[]).includes(value);
}

function isApprovalState(value: unknown): value is ElnApprovalState {
  return typeof value === "string" && (ELN_APPROVAL_STATES as readonly string[]).includes(value);
}

function isCustodyEventType(value: unknown): value is ElnCustodyEventType {
  return typeof value === "string" && (ELN_CUSTODY_EVENT_TYPES as readonly string[]).includes(value);
}

function isTransferType(value: unknown): value is Exclude<ElnCustodyEventType, "registered"> {
  return isCustodyEventType(value) && value !== "registered";
}

function validateActorInput(actor: unknown): { actor_id: string; roles: readonly ElnRole[] } {
  if (!isRecord(actor)) throw new ElnError("INVALID_INPUT", "actor must be an object");
  if (!isNonEmptyString(actor.actor_id)) throw new ElnError("INVALID_INPUT", "actor.actor_id must be a non-empty string");
  const roles = normalizeElnRoles(actor.roles as readonly string[]);
  if (roles === null) throw new ElnError("ROLE_DENIED", "actor.roles must contain only known ELN roles", { actor_id: actor.actor_id });
  return { actor_id: actor.actor_id, roles };
}

function requirePermission(actor: { actor_id: string; roles: readonly ElnRole[] }, permission: Parameters<typeof actorHasPermission>[1]): void {
  if (!actorHasPermission(actor, permission)) {
    throw new ElnError("ROLE_DENIED", `actor ${actor.actor_id} lacks permission ${permission}`, { actor_id: actor.actor_id, permission });
  }
}

function validateComponents(components: unknown): readonly [string, string] {
  if (!Array.isArray(components) || components.length !== 2) {
    throw new ElnError("INVALID_COMPONENTS", "e-signature requires exactly two components");
  }
  const [first, second] = components;
  if (!isNonEmptyString(first) || !isNonEmptyString(second)) {
    throw new ElnError("INVALID_COMPONENTS", "both e-signature components must be non-empty strings");
  }
  if (first === second) {
    throw new ElnError("INVALID_COMPONENTS", "e-signature components must be distinct");
  }
  return [first, second];
}

function validateContent(content: unknown): JsonValue {
  try {
    return snapshot<JsonValue>(content, "content");
  } catch (error) {
    throw new ElnError("INVALID_JSON", `content must be valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function versionHash(recordId: string, versionBody: Record<string, unknown>): string {
  return sha256CanonicalJson({ domain: ELN_RECORD_VERSION_DOMAIN, record_id: recordId, version: versionBody });
}

function signatureHash(signatureBody: Record<string, unknown>): string {
  return sha256CanonicalJson({ domain: ELN_SIGNATURE_DOMAIN, signature: signatureBody });
}

function custodyEventHash(eventBody: Record<string, unknown>): string {
  return sha256CanonicalJson({ domain: ELN_CUSTODY_EVENT_DOMAIN, event: eventBody });
}

function sampleGenesisHash(sampleId: string, createdAt: string): string {
  return sha256CanonicalJson({ domain: ELN_SAMPLE_GENESIS_DOMAIN, sample_id: sampleId, created_at: createdAt });
}

function auditEventHash(eventBody: Record<string, unknown>): string {
  return sha256CanonicalJson({ domain: ELN_AUDIT_EVENT_DOMAIN, event: eventBody });
}

function withoutKey(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...value };
  delete copy[key];
  return copy;
}

function validRolesArray(value: unknown): readonly ElnRole[] | null {
  if (!Array.isArray(value)) return null;
  const normalized = normalizeElnRoles(value as readonly string[]);
  if (normalized === null || normalized.length !== value.length) return null;
  for (let index = 0; index < value.length; index += 1) {
    if (normalized[index] !== value[index]) return null;
  }
  return normalized;
}

/** Verify a record version body against its content and chain hashes. */
export function computeElnVersionHash(recordId: string, version: Omit<ElnRecordVersion, "version_sha256">): string {
  return versionHash(recordId, version as unknown as Record<string, unknown>);
}

/**
 * Append-only store for ELN/LIMS records, samples, signatures and audit events.
 * Every returned object is a deep-frozen snapshot; internal state cannot be
 * mutated by callers.
 */
export class ElnStore {
  private readonly records = new Map<string, StoredRecord>();
  private readonly samples = new Map<string, StoredSample>();
  private readonly auditEvents: ElnAuditEvent[] = [];
  private readonly signatureIds = new Set<string>();
  private readonly ceremonyIds = new Set<string>();
  private readonly clock: () => string;
  private signatureSequence = 0;

  constructor(options: ElnStoreOptions = {}) {
    if (!isRecord(options)) throw new ElnError("INVALID_INPUT", "options must be an object");
    const clock = (options as { readonly clock?: unknown }).clock;
    if (clock !== undefined && typeof clock !== "function") {
      throw new ElnError("INVALID_INPUT", "clock must be a function");
    }
    this.clock = typeof clock === "function" ? (clock as () => string) : () => new Date().toISOString();
  }

  private now(): string {
    const value = this.clock();
    if (!isIsoTimestamp(value)) {
      throw new ElnError("INVALID_TIMESTAMP", "clock must return an ISO-8601 UTC timestamp");
    }
    return value;
  }

  private appendAudit(
    ts: string,
    action: string,
    actor: { actor_id: string; roles: readonly ElnRole[] },
    reason: string,
    target_type: ElnAuditEvent["target_type"],
    target_id: string,
    details: { [key: string]: JsonValue },
  ): ElnAuditEvent {
    const body = snapshot<Record<string, unknown>>({
      schema: ELN_AUDIT_EVENT_SCHEMA,
      seq: this.auditEvents.length,
      ts,
      action,
      actor_id: actor.actor_id,
      roles: actor.roles,
      reason,
      target_type,
      target_id,
      details,
      prev_hash: this.auditEvents.at(-1)?.hash ?? ELN_AUDIT_GENESIS_SHA256,
    }, "audit");
    const event = deepFreeze({
      ...(body as unknown as Omit<ElnAuditEvent, "hash">),
      hash: auditEventHash(body),
    }) as ElnAuditEvent;
    this.auditEvents.push(event);
    return event;
  }

  private recordSnapshot(record: StoredRecord): ElnRecordSnapshot {
    return snapshot<ElnRecordSnapshot>({
      schema: ELN_RECORD_SCHEMA,
      record_id: record.record_id,
      kind: record.kind,
      title: record.title,
      created_at: record.created_at,
      author_id: record.author_id,
      head_version: record.versions.length,
      status: record.status,
      versions: record.versions,
      signatures: record.signatures,
    }, "record");
  }

  private sampleSnapshot(sample: StoredSample): ElnSampleSnapshot {
    return snapshot<ElnSampleSnapshot>({
      schema: ELN_SAMPLE_SCHEMA,
      sample_id: sample.sample_id,
      name: sample.name,
      created_at: sample.created_at,
      status: sample.status,
      current_custodian: sample.current_custodian,
      current_location: sample.current_location,
      ...(sample.metadata === undefined ? {} : { metadata: sample.metadata }),
      custody: sample.custody,
    }, "sample");
  }

  createRecord(input: ElnCreateRecordInput): ElnRecordSnapshot {
    if (!isRecord(input)) throw new ElnError("INVALID_INPUT", "createRecord input must be an object");
    if (!isNonEmptyString(input.record_id)) throw new ElnError("INVALID_INPUT", "record_id must be a non-empty string");
    if (!isRecordKind(input.kind)) throw new ElnError("INVALID_INPUT", "kind is not a known ELN record kind");
    if (!isNonEmptyString(input.title)) throw new ElnError("INVALID_INPUT", "title must be a non-empty string");
    if (!isNonEmptyString(input.reason)) throw new ElnError("INVALID_INPUT", "reason must be a non-empty string");
    const actor = validateActorInput(input.actor);
    requirePermission(actor, "create_record");
    if (this.records.has(input.record_id)) {
      throw new ElnError("RECORD_EXISTS", `Record ${input.record_id} already exists`, { record_id: input.record_id });
    }
    const content = validateContent(input.content);
    const ts = this.now();
    const contentHash = sha256CanonicalJson(content, "content");
    const versionBody = snapshot<Record<string, unknown>>({
      version: 1,
      created_at: ts,
      actor_id: actor.actor_id,
      roles: actor.roles,
      reason: input.reason,
      content,
      content_sha256: contentHash,
      prev_version_sha256: null,
    }, "version");
    const version = deepFreeze({ ...(versionBody as unknown as Omit<ElnRecordVersion, "version_sha256">), version_sha256: versionHash(input.record_id, versionBody) }) as ElnRecordVersion;
    const record: StoredRecord = {
      record_id: input.record_id,
      kind: input.kind,
      title: input.title,
      created_at: ts,
      author_id: actor.actor_id,
      status: "draft",
      versions: [version],
      signatures: [],
    };
    this.records.set(record.record_id, record);
    this.appendAudit(ts, "record.created", actor, input.reason, "record", record.record_id, {
      kind: record.kind,
      title: record.title,
      version: 1,
      version_sha256: version.version_sha256,
    });
    return this.recordSnapshot(record);
  }

  addVersion(recordId: string, input: ElnAddVersionInput): ElnRecordSnapshot {
    if (!isNonEmptyString(recordId)) throw new ElnError("INVALID_INPUT", "record_id must be a non-empty string");
    if (!isRecord(input)) throw new ElnError("INVALID_INPUT", "addVersion input must be an object");
    if (!isNonEmptyString(input.reason)) throw new ElnError("INVALID_INPUT", "reason must be a non-empty string");
    const actor = validateActorInput(input.actor);
    requirePermission(actor, "add_version");
    const record = this.records.get(recordId);
    if (record === undefined) throw new ElnError("RECORD_NOT_FOUND", `Unknown record ${recordId}`, { record_id: recordId });
    if (record.status === "in_review") {
      throw new ElnError("INVALID_STATE", "cannot add a version while the record is in review", { record_id: recordId, status: record.status });
    }
    if (record.status === "approved") {
      throw new ElnError("INVALID_STATE", "approved records are locked against new versions", { record_id: recordId, status: record.status });
    }
    const content = validateContent(input.content);
    const ts = this.now();
    const previous = record.versions.at(-1)!;
    const versionNumber = record.versions.length + 1;
    const versionBody = snapshot<Record<string, unknown>>({
      version: versionNumber,
      created_at: ts,
      actor_id: actor.actor_id,
      roles: actor.roles,
      reason: input.reason,
      content,
      content_sha256: sha256CanonicalJson(content, "content"),
      prev_version_sha256: previous.version_sha256,
    }, "version");
    const version = deepFreeze({ ...(versionBody as unknown as Omit<ElnRecordVersion, "version_sha256">), version_sha256: versionHash(record.record_id, versionBody) }) as ElnRecordVersion;
    record.versions.push(version);
    record.status = "draft";
    this.appendAudit(ts, "record.version_added", actor, input.reason, "record", record.record_id, {
      version: versionNumber,
      version_sha256: version.version_sha256,
      prev_version_sha256: previous.version_sha256,
    });
    return this.recordSnapshot(record);
  }

  sign(recordId: string, input: ElnSignInput): ElnSignResult {
    if (!isNonEmptyString(recordId)) throw new ElnError("INVALID_INPUT", "record_id must be a non-empty string");
    if (!isRecord(input)) throw new ElnError("INVALID_INPUT", "sign input must be an object");
    if (!isElnSignatureMeaning(input.meaning)) throw new ElnError("INVALID_INPUT", "meaning is not a known e-signature meaning");
    if (!isNonEmptyString(input.reason)) throw new ElnError("INVALID_INPUT", "reason must be a non-empty string");
    const actor = validateActorInput(input.actor);
    const components = validateComponents(input.components);
    const record = this.records.get(recordId);
    if (record === undefined) throw new ElnError("RECORD_NOT_FOUND", `Unknown record ${recordId}`, { record_id: recordId });

    const head = record.versions.at(-1)!;
    if (input.version !== undefined) {
      if (!Number.isInteger(input.version) || input.version !== head.version) {
        throw new ElnError("STALE_VERSION", "signatures must bind to the current head version", {
          record_id: recordId,
          head_version: head.version,
          requested_version: input.version,
        });
      }
    }

    const meaning = input.meaning;
    const role = ELN_MEANING_ROLE[meaning];
    const permission = ELN_MEANING_PERMISSION[meaning];
    if (!roleCanSignMeaning(role, meaning) || !actor.roles.includes(role) || !roleGrantsEln(role, permission)) {
      throw new ElnError("ROLE_DENIED", `actor ${actor.actor_id} cannot sign meaning ${meaning} without role ${role}`, {
        actor_id: actor.actor_id,
        meaning,
        required_role: role,
      });
    }

    if (record.signatures.some((signature) => signature.version === head.version && signature.actor_id === actor.actor_id && signature.meaning === meaning)) {
      throw new ElnError("DUPLICATE_SIGNATURE", `actor ${actor.actor_id} already signed ${meaning} on version ${head.version}`, {
        record_id: recordId,
        version: head.version,
        actor_id: actor.actor_id,
        meaning,
      });
    }

    const authorIds = new Set<string>([record.author_id, ...record.versions.map((version) => version.actor_id)]);
    if (meaning === "authored") {
      if (record.status !== "draft") {
        throw new ElnError("INVALID_STATE", "authorship signature requires a draft record", { record_id: recordId, status: record.status });
      }
      if (actor.actor_id !== head.actor_id) {
        throw new ElnError("SEPARATION_OF_DUTIES", "authorship signature must be made by the head version author", {
          record_id: recordId,
          version: head.version,
          actor_id: actor.actor_id,
        });
      }
    } else if (meaning === "reviewed") {
      if (record.status !== "in_review") {
        throw new ElnError("INVALID_STATE", "review signature requires a record in review", { record_id: recordId, status: record.status });
      }
      if (authorIds.has(actor.actor_id)) {
        throw new ElnError("SEPARATION_OF_DUTIES", "an author cannot review their own record", {
          record_id: recordId,
          actor_id: actor.actor_id,
        });
      }
    } else {
      if (record.status !== "in_review") {
        throw new ElnError("INVALID_STATE", `${meaning} signature requires a record in review`, { record_id: recordId, status: record.status });
      }
      const reviews = record.signatures.filter((signature) => signature.version === head.version && signature.meaning === "reviewed");
      if (reviews.length === 0) {
        throw new ElnError("INVALID_STATE", `${meaning} requires a reviewed signature on the current version`, {
          record_id: recordId,
          version: head.version,
        });
      }
      if (authorIds.has(actor.actor_id) || reviews.some((review) => review.actor_id === actor.actor_id)) {
        throw new ElnError("SEPARATION_OF_DUTIES", `an author or reviewer cannot ${meaning === "approved" ? "approve" : "reject"} the same record`, {
          record_id: recordId,
          actor_id: actor.actor_id,
        });
      }
    }

    const ts = this.now();
    const sequence = String(++this.signatureSequence).padStart(6, "0");
    const signatureId = `eln-sig-${sequence}`;
    const ceremonyId = `eln-ceremony-${sequence}`;
    if (this.signatureIds.has(signatureId) || this.ceremonyIds.has(ceremonyId)) {
      throw new ElnError("SIGNATURE_REPLAY", "signature ceremony identifier was already used", { signature_id: signatureId, ceremony_id: ceremonyId });
    }
    const body = snapshot<Record<string, unknown>>({
      schema: ELN_SIGNATURE_SCHEMA,
      signature_id: signatureId,
      ceremony_id: ceremonyId,
      record_id: recordId,
      version: head.version,
      record_hash: head.version_sha256,
      actor_id: actor.actor_id,
      roles: actor.roles,
      role,
      meaning,
      signed_at: ts,
      reason: input.reason,
      component_sha256: [
        componentDigest(actor.actor_id, components[0], 0),
        componentDigest(actor.actor_id, components[1], 1),
      ],
    }, "signature");
    const signature = deepFreeze({
      ...(body as unknown as Omit<ElnSignature, "signature_sha256">),
      signature_sha256: signatureHash(body),
    }) as ElnSignature;
    this.signatureIds.add(signatureId);
    this.ceremonyIds.add(ceremonyId);
    record.signatures.push(signature);
    record.status = meaning === "approved" ? "approved" : meaning === "rejected" ? "rejected" : "in_review";
    this.appendAudit(ts, "record.signed", actor, input.reason, "record", recordId, {
      signature_id: signature.signature_id,
      ceremony_id: signature.ceremony_id,
      meaning,
      role,
      version: head.version,
      record_hash: signature.record_hash,
      signature_sha256: signature.signature_sha256,
    });
    return { record: this.recordSnapshot(record), signature };
  }

  getRecord(recordId: string): ElnRecordSnapshot | undefined {
    if (!isNonEmptyString(recordId)) throw new ElnError("INVALID_INPUT", "record_id must be a non-empty string");
    const record = this.records.get(recordId);
    return record === undefined ? undefined : this.recordSnapshot(record);
  }

  listRecords(): ElnRecordSnapshot[] {
    return [...this.records.keys()]
      .sort()
      .map((recordId) => this.recordSnapshot(this.records.get(recordId)!));
  }

  registerSample(input: ElnRegisterSampleInput): ElnSampleSnapshot {
    if (!isRecord(input)) throw new ElnError("INVALID_INPUT", "registerSample input must be an object");
    if (!isNonEmptyString(input.sample_id)) throw new ElnError("INVALID_INPUT", "sample_id must be a non-empty string");
    if (!isNonEmptyString(input.reason)) throw new ElnError("INVALID_INPUT", "reason must be a non-empty string");
    if (input.name !== undefined && !isNonEmptyString(input.name)) throw new ElnError("INVALID_INPUT", "name must be a non-empty string");
    if (input.custodian !== undefined && !isNonEmptyString(input.custodian)) throw new ElnError("INVALID_INPUT", "custodian must be a non-empty string");
    if (input.location !== undefined && !isNonEmptyString(input.location)) throw new ElnError("INVALID_INPUT", "location must be a non-empty string");
    const actor = validateActorInput(input.actor);
    requirePermission(actor, "manage_custody");
    if (this.samples.has(input.sample_id)) {
      throw new ElnError("SAMPLE_EXISTS", `Sample ${input.sample_id} already exists`, { sample_id: input.sample_id });
    }
    const metadata = input.metadata === undefined ? undefined : validateContent(input.metadata);
    const ts = this.now();
    const custodian = input.custodian ?? actor.actor_id;
    const location = input.location ?? null;
    const genesis = sampleGenesisHash(input.sample_id, ts);
    const eventBody = snapshot<Record<string, unknown>>({
      type: "registered",
      seq: 0,
      occurred_at: ts,
      actor_id: actor.actor_id,
      roles: actor.roles,
      reason: input.reason,
      from_custodian: null,
      to_custodian: custodian,
      location,
      prev_event_sha256: genesis,
    }, "custody");
    const event = deepFreeze({ ...(eventBody as unknown as Omit<ElnCustodyEvent, "event_sha256">), event_sha256: custodyEventHash(eventBody) }) as ElnCustodyEvent;
    const sample: StoredSample = {
      sample_id: input.sample_id,
      name: input.name ?? input.sample_id,
      created_at: ts,
      status: "active",
      current_custodian: custodian,
      current_location: location,
      ...(metadata === undefined ? {} : { metadata }),
      custody: [event],
    };
    this.samples.set(sample.sample_id, sample);
    this.appendAudit(ts, "sample.registered", actor, input.reason, "sample", sample.sample_id, {
      seq: 0,
      event_sha256: event.event_sha256,
      to_custodian: custodian,
      location,
    });
    return this.sampleSnapshot(sample);
  }

  transferCustody(sampleId: string, input: ElnTransferCustodyInput): ElnSampleSnapshot {
    if (!isNonEmptyString(sampleId)) throw new ElnError("INVALID_INPUT", "sample_id must be a non-empty string");
    if (!isRecord(input)) throw new ElnError("INVALID_INPUT", "transferCustody input must be an object");
    if (!isNonEmptyString(input.reason)) throw new ElnError("INVALID_INPUT", "reason must be a non-empty string");
    if (!isNonEmptyString(input.to_custodian)) throw new ElnError("INVALID_INPUT", "to_custodian must be a non-empty string");
    if (input.location !== undefined && !isNonEmptyString(input.location)) throw new ElnError("INVALID_INPUT", "location must be a non-empty string");
    const eventType = input.event_type ?? "transferred";
    if (!isTransferType(eventType)) throw new ElnError("INVALID_INPUT", "event_type is not a valid custody transfer type");
    const actor = validateActorInput(input.actor);
    requirePermission(actor, "manage_custody");
    const sample = this.samples.get(sampleId);
    if (sample === undefined) throw new ElnError("SAMPLE_NOT_FOUND", `Unknown sample ${sampleId}`, { sample_id: sampleId });
    if (sample.status !== "active") {
      throw new ElnError("SAMPLE_CLOSED", `Sample ${sampleId} is ${sample.status} and cannot be transferred`, {
        sample_id: sampleId,
        status: sample.status,
      });
    }
    const ts = this.now();
    const previous = sample.custody.at(-1)!;
    const location = input.location ?? sample.current_location;
    const eventBody = snapshot<Record<string, unknown>>({
      type: eventType,
      seq: sample.custody.length,
      occurred_at: ts,
      actor_id: actor.actor_id,
      roles: actor.roles,
      reason: input.reason,
      from_custodian: sample.current_custodian,
      to_custodian: input.to_custodian,
      location,
      prev_event_sha256: previous.event_sha256,
    }, "custody");
    const event = deepFreeze({ ...(eventBody as unknown as Omit<ElnCustodyEvent, "event_sha256">), event_sha256: custodyEventHash(eventBody) }) as ElnCustodyEvent;
    sample.custody.push(event);
    sample.current_custodian = input.to_custodian;
    sample.current_location = location;
    if (eventType === "consumed") sample.status = "consumed";
    else if (eventType === "disposed") sample.status = "disposed";
    this.appendAudit(ts, "sample.custody_transferred", actor, input.reason, "sample", sample.sample_id, {
      seq: event.seq,
      type: eventType,
      event_sha256: event.event_sha256,
      from_custodian: event.from_custodian,
      to_custodian: event.to_custodian,
      location,
    });
    return this.sampleSnapshot(sample);
  }

  getSample(sampleId: string): ElnSampleSnapshot | undefined {
    if (!isNonEmptyString(sampleId)) throw new ElnError("INVALID_INPUT", "sample_id must be a non-empty string");
    const sample = this.samples.get(sampleId);
    return sample === undefined ? undefined : this.sampleSnapshot(sample);
  }

  listSamples(): ElnSampleSnapshot[] {
    return [...this.samples.keys()]
      .sort()
      .map((sampleId) => this.sampleSnapshot(this.samples.get(sampleId)!));
  }

  auditTrail(): ElnAuditEvent[] {
    return snapshot<ElnAuditEvent[]>(this.auditEvents, "audit");
  }

  /** Verify every record, sample and audit chain currently held in the store. */
  verify(): ElnVerification {
    const errors: string[] = [];
    for (const record of this.listRecords()) {
      const result = verifyElnRecordSnapshot(record);
      if (!result.valid) errors.push(...result.errors.map((error) => `record ${record.record_id}: ${error}`));
    }
    for (const sample of this.listSamples()) {
      const result = verifyElnSample(sample);
      if (!result.valid) errors.push(...result.errors.map((error) => `sample ${sample.sample_id}: ${error}`));
    }
    const audit = verifyElnAuditTrail(this.auditEvents);
    if (!audit.valid) errors.push(...audit.errors.map((error) => `audit: ${error}`));
    return { valid: errors.length === 0, errors };
  }
}

/** Verify one signature envelope against a record snapshot. Never throws. */
export function verifyElnSignature(
  signatureInput: unknown,
  recordInput: unknown,
  options: ElnSignatureVerificationOptions = {},
): ElnVerification {
  const errors: string[] = [];
  if (!isRecord(signatureInput)) return { valid: false, errors: ["signature must be an object"] };
  const signature = signatureInput;
  if (signature.schema !== ELN_SIGNATURE_SCHEMA) errors.push(`signature.schema must be ${ELN_SIGNATURE_SCHEMA}`);
  for (const field of ["signature_id", "ceremony_id", "record_id", "actor_id", "reason"] as const) {
    if (!isNonEmptyString(signature[field])) errors.push(`signature.${field} must be a non-empty string`);
  }
  if (!Number.isInteger(signature.version) || (signature.version as number) < 1) errors.push("signature.version must be a positive integer");
  if (!isSha256Hex(signature.record_hash)) errors.push("signature.record_hash must be lowercase sha256 hex");
  if (!isElnSignatureMeaning(signature.meaning)) errors.push("signature.meaning is not a known meaning");
  if (!isIsoTimestamp(signature.signed_at)) errors.push("signature.signed_at must be an ISO-8601 UTC timestamp");
  if (!isElnRole(signature.role)) errors.push("signature.role is not a known role");
  const roles = validRolesArray(signature.roles);
  if (roles === null) errors.push("signature.roles must be a sorted unique list of known ELN roles");
  else if (isElnRole(signature.role) && !roles.includes(signature.role)) errors.push("signature.role must be present in signature.roles");
  if (isElnRole(signature.role) && isElnSignatureMeaning(signature.meaning) && !roleCanSignMeaning(signature.role, signature.meaning)) {
    errors.push(`role ${signature.role} cannot sign meaning ${signature.meaning}`);
  }
  const componentHashes = signature.component_sha256;
  if (
    !Array.isArray(componentHashes)
    || componentHashes.length !== 2
    || !isSha256Hex(componentHashes[0])
    || !isSha256Hex(componentHashes[1])
    || componentHashes[0] === componentHashes[1]
  ) {
    errors.push("signature.component_sha256 must contain two distinct sha256 digests");
  }
  if (isSha256Hex(signature.signature_sha256)) {
    try {
      const expected = signatureHash(withoutKey(signature, "signature_sha256"));
      if (expected !== signature.signature_sha256) errors.push("signature.signature_sha256 does not match its canonical body");
    } catch (error) {
      errors.push(`signature body is not valid canonical JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    errors.push("signature.signature_sha256 must be lowercase sha256 hex");
  }

  if (options.components !== undefined) {
    try {
      const components = validateComponents(options.components);
      if (isNonEmptyString(signature.actor_id) && Array.isArray(componentHashes) && componentHashes.length === 2) {
        const first = componentDigest(signature.actor_id, components[0], 0);
        const second = componentDigest(signature.actor_id, components[1], 1);
        if (componentHashes[0] !== first || componentHashes[1] !== second) {
          errors.push("signature component digests do not match the supplied components");
        }
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (!isRecord(recordInput)) {
    errors.push("record must be an object");
    return { valid: false, errors };
  }
  const record = recordInput;
  if (signature.record_id !== record.record_id) errors.push("signature.record_id does not match the record");
  const versions = Array.isArray(record.versions) ? record.versions : [];
  const matchingVersion = versions.find((version) => isRecord(version) && version.version === signature.version);
  if (!isRecord(matchingVersion)) {
    errors.push(`signature.version ${String(signature.version)} does not exist on the record`);
    return { valid: false, errors };
  }
  let versionDigest: string | null = null;
  try {
    versionDigest = isNonEmptyString(record.record_id) ? versionHash(record.record_id, withoutKey(matchingVersion, "version_sha256")) : null;
  } catch (error) {
    errors.push(`record version is not valid canonical JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (versionDigest !== null && versionDigest !== matchingVersion.version_sha256) {
    errors.push("record version hash does not match its canonical body");
  }
  if (versionDigest !== null && signature.record_hash !== versionDigest) {
    errors.push("signature.record_hash does not match the signed record version hash");
  }
  if (matchingVersion.version_sha256 !== signature.record_hash) {
    errors.push("signature is bound to a different record version hash");
  }

  const authorIds = new Set<string>();
  if (isNonEmptyString(record.author_id)) authorIds.add(record.author_id);
  for (const version of versions) {
    if (isRecord(version) && isNonEmptyString(version.actor_id)) authorIds.add(version.actor_id);
  }
  if (isElnSignatureMeaning(signature.meaning) && isNonEmptyString(signature.actor_id)) {
    if (signature.meaning === "authored" && signature.actor_id !== matchingVersion.actor_id) {
      errors.push("authored signature must be made by the version author");
    }
    if (signature.meaning !== "authored" && authorIds.has(signature.actor_id)) {
      errors.push(`${signature.meaning} signature cannot be made by an author`);
    }
    if (signature.meaning === "approved" || signature.meaning === "rejected") {
      const signatures = Array.isArray(record.signatures) ? record.signatures : [];
      const reviews = signatures.filter((entry) =>
        isRecord(entry)
        && entry.version === signature.version
        && entry.record_hash === signature.record_hash
        && entry.meaning === "reviewed"
        && isNonEmptyString(entry.actor_id)
      );
      if (reviews.length === 0) {
        errors.push(`${signature.meaning} signature requires a reviewed signature on the same version`);
      }
      if (reviews.some((review) => review.actor_id === signature.actor_id)) {
        errors.push(`${signature.meaning} signer cannot be the reviewer`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

/** Verify record structure, version chain, status transitions and signatures. */
export function verifyElnRecordSnapshot(input: unknown): ElnVerification {
  const errors: string[] = [];
  if (!isRecord(input)) return { valid: false, errors: ["record must be an object"] };
  const record = input;
  if (record.schema !== ELN_RECORD_SCHEMA) errors.push(`record.schema must be ${ELN_RECORD_SCHEMA}`);
  for (const field of ["record_id", "title", "author_id"] as const) {
    if (!isNonEmptyString(record[field])) errors.push(`record.${field} must be a non-empty string`);
  }
  if (!isRecordKind(record.kind)) errors.push("record.kind is not a known ELN record kind");
  if (!isIsoTimestamp(record.created_at)) errors.push("record.created_at must be an ISO-8601 UTC timestamp");
  if (!isApprovalState(record.status)) errors.push("record.status is not a known approval state");
  if (!Array.isArray(record.versions) || record.versions.length === 0) {
    return { valid: false, errors: [...errors, "record.versions must be a non-empty array"] };
  }
  const versions = record.versions;
  let previousHash: string | null = null;
  versions.forEach((version, index) => {
    if (!isRecord(version)) {
      errors.push(`versions[${index}] must be an object`);
      previousHash = null;
      return;
    }
    if (version.version !== index + 1) errors.push(`versions[${index}].version must be ${index + 1}`);
    if (!isIsoTimestamp(version.created_at)) errors.push(`versions[${index}].created_at must be an ISO-8601 UTC timestamp`);
    if (!isNonEmptyString(version.actor_id)) errors.push(`versions[${index}].actor_id must be a non-empty string`);
    if (validRolesArray(version.roles) === null) errors.push(`versions[${index}].roles must be a sorted unique list of known ELN roles`);
    if (!isNonEmptyString(version.reason)) errors.push(`versions[${index}].reason must be a non-empty string`);
    try {
      const contentHash = sha256CanonicalJson(version.content, `versions[${index}].content`);
      if (version.content_sha256 !== contentHash) errors.push(`versions[${index}].content_sha256 does not match its content`);
    } catch (error) {
      errors.push(`versions[${index}].content is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (version.prev_version_sha256 !== previousHash) {
      errors.push(`versions[${index}].prev_version_sha256 does not match the preceding version hash`);
    }
    let expected: string | null = null;
    try {
      expected = isNonEmptyString(record.record_id) ? versionHash(record.record_id, withoutKey(version, "version_sha256")) : null;
    } catch (error) {
      errors.push(`versions[${index}] is not valid canonical JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (expected !== null && version.version_sha256 !== expected) {
      errors.push(`versions[${index}].version_sha256 does not match its canonical body`);
    }
    if (!isSha256Hex(version.version_sha256)) errors.push(`versions[${index}].version_sha256 must be lowercase sha256 hex`);
    previousHash = isSha256Hex(version.version_sha256) ? version.version_sha256 : expected;
  });
  const headVersion = versions.length;
  if (record.head_version !== headVersion) errors.push("record.head_version must equal the latest version number");
  const head = versions.at(-1);
  if (!isRecord(head)) return { valid: false, errors };

  if (!Array.isArray(record.signatures)) {
    return { valid: false, errors: [...errors, "record.signatures must be an array"] };
  }
  const signatures = record.signatures;
  const seenIds = new Set<string>();
  const seenCeremonies = new Set<string>();
  const seenActions = new Set<string>();
  signatures.forEach((signature, index) => {
    if (!isRecord(signature)) {
      errors.push(`signatures[${index}] must be an object`);
      return;
    }
    const result = verifyElnSignature(signature, record);
    if (!result.valid) errors.push(...result.errors.map((error) => `signatures[${index}]: ${error}`));
    if (isNonEmptyString(signature.signature_id)) {
      if (seenIds.has(signature.signature_id)) errors.push(`signatures[${index}]: duplicate signature_id ${signature.signature_id}`);
      seenIds.add(signature.signature_id);
    }
    if (isNonEmptyString(signature.ceremony_id)) {
      if (seenCeremonies.has(signature.ceremony_id)) errors.push(`signatures[${index}]: replayed ceremony_id ${signature.ceremony_id}`);
      seenCeremonies.add(signature.ceremony_id);
    }
    if (isNonEmptyString(signature.actor_id) && isElnSignatureMeaning(signature.meaning) && Number.isInteger(signature.version)) {
      const key = `${String(signature.version)}|${signature.actor_id}|${signature.meaning}`;
      if (seenActions.has(key)) errors.push(`signatures[${index}]: duplicate ${signature.meaning} signature by ${signature.actor_id} on version ${String(signature.version)}`);
      seenActions.add(key);
    }
  });

  const headSignatures = signatures.filter((signature) => isRecord(signature) && signature.version === headVersion);
  const headApproved = headSignatures.filter((signature) => isRecord(signature) && signature.meaning === "approved");
  const headRejected = headSignatures.filter((signature) => isRecord(signature) && signature.meaning === "rejected");
  const headReviewed = headSignatures.filter((signature) => isRecord(signature) && signature.meaning === "reviewed");
  const headAuthored = headSignatures.filter((signature) => isRecord(signature) && signature.meaning === "authored");
  if (headApproved.length > 1) errors.push("record has multiple approved signatures on the head version");
  if (headApproved.length > 0 && headRejected.length > 0) errors.push("record cannot be both approved and rejected");
  if (headRejected.length > 1) errors.push("record has multiple rejected signatures on the head version");
  let expectedStatus: ElnApprovalState;
  if (headApproved.length === 1) expectedStatus = "approved";
  else if (headRejected.length === 1) expectedStatus = "rejected";
  else if (headAuthored.length >= 1) expectedStatus = "in_review";
  else expectedStatus = "draft";
  if (record.status !== expectedStatus) errors.push(`record.status ${String(record.status)} does not match derived state ${expectedStatus}`);
  if (expectedStatus !== "draft" && headAuthored.length !== 1) errors.push("submitted records require exactly one authored signature on the head version");
  if ((expectedStatus === "approved" || expectedStatus === "rejected") && headReviewed.length === 0) {
    errors.push("approved or rejected records require a reviewed signature on the head version");
  }
  if (expectedStatus === "draft" && headSignatures.length > 0) errors.push("draft records must not carry signatures on the head version");

  return { valid: errors.length === 0, errors };
}

/** Verify a sample's chain-of-custody events and derived holder/status fields. */
export function verifyElnSample(input: unknown): ElnVerification {
  const errors: string[] = [];
  if (!isRecord(input)) return { valid: false, errors: ["sample must be an object"] };
  const sample = input;
  if (sample.schema !== ELN_SAMPLE_SCHEMA) errors.push(`sample.schema must be ${ELN_SAMPLE_SCHEMA}`);
  for (const field of ["sample_id", "name", "current_custodian"] as const) {
    if (!isNonEmptyString(sample[field])) errors.push(`sample.${field} must be a non-empty string`);
  }
  if (!isIsoTimestamp(sample.created_at)) errors.push("sample.created_at must be an ISO-8601 UTC timestamp");
  if (!["active", "consumed", "disposed"].includes(String(sample.status))) errors.push("sample.status is invalid");
  if (sample.current_location !== null && !isNonEmptyString(sample.current_location)) errors.push("sample.current_location must be null or a non-empty string");
  if (sample.metadata !== undefined) {
    try {
      canonicalJson(sample.metadata, "sample.metadata");
    } catch (error) {
      errors.push(`sample.metadata is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!Array.isArray(sample.custody) || sample.custody.length === 0) {
    return { valid: false, errors: [...errors, "sample.custody must be a non-empty array"] };
  }
  if (!isNonEmptyString(sample.sample_id) || !isIsoTimestamp(sample.created_at)) return { valid: false, errors };
  let previousHash = sampleGenesisHash(sample.sample_id, sample.created_at);
  let previousCustodian: string | null = null;
  let previousLocation: string | null = null;
  let closed = false;
  sample.custody.forEach((event, index) => {
    if (!isRecord(event)) {
      errors.push(`custody[${index}] must be an object`);
      previousHash = "";
      return;
    }
    if (event.type !== "registered" && !isTransferType(event.type)) errors.push(`custody[${index}].type is invalid`);
    if (index === 0 && event.type !== "registered") errors.push("custody[0].type must be registered");
    if (index > 0 && event.type === "registered") errors.push(`custody[${index}].type cannot be registered`);
    if (event.seq !== index) errors.push(`custody[${index}].seq must be ${index}`);
    if (!isIsoTimestamp(event.occurred_at)) errors.push(`custody[${index}].occurred_at must be an ISO-8601 UTC timestamp`);
    if (!isNonEmptyString(event.actor_id)) errors.push(`custody[${index}].actor_id must be a non-empty string`);
    if (validRolesArray(event.roles) === null) errors.push(`custody[${index}].roles must be a sorted unique list of known ELN roles`);
    if (!isNonEmptyString(event.reason)) errors.push(`custody[${index}].reason must be a non-empty string`);
    if (index === 0 && event.from_custodian !== null) errors.push("custody[0].from_custodian must be null");
    if (index > 0 && event.from_custodian !== previousCustodian) errors.push(`custody[${index}].from_custodian must match the prior custodian`);
    if (!isNonEmptyString(event.to_custodian)) errors.push(`custody[${index}].to_custodian must be a non-empty string`);
    if (event.location !== null && !isNonEmptyString(event.location)) errors.push(`custody[${index}].location must be null or a non-empty string`);
    if (event.prev_event_sha256 !== previousHash) errors.push(`custody[${index}].prev_event_sha256 does not match the preceding event hash`);
    if (closed) errors.push(`custody[${index}] appears after the sample was closed`);
    if (event.type === "consumed" || event.type === "disposed") closed = true;
    let expected: string | null = null;
    try {
      expected = custodyEventHash(withoutKey(event, "event_sha256"));
    } catch (error) {
      errors.push(`custody[${index}] is not valid canonical JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (expected !== null && event.event_sha256 !== expected) errors.push(`custody[${index}].event_sha256 does not match its canonical body`);
    if (!isSha256Hex(event.event_sha256)) errors.push(`custody[${index}].event_sha256 must be lowercase sha256 hex`);
    previousHash = isSha256Hex(event.event_sha256) ? event.event_sha256 : expected ?? "";
    previousCustodian = isNonEmptyString(event.to_custodian) ? event.to_custodian : previousCustodian;
    previousLocation = event.location === null || isNonEmptyString(event.location) ? event.location : previousLocation;
  });
  const last = sample.custody.at(-1);
  if (isRecord(last)) {
    if (sample.current_custodian !== last.to_custodian) errors.push("sample.current_custodian must match the final custody event");
    if (sample.current_location !== last.location) errors.push("sample.current_location must match the final custody event");
    const expectedStatus = last.type === "consumed" ? "consumed" : last.type === "disposed" ? "disposed" : "active";
    if (sample.status !== expectedStatus) errors.push(`sample.status must be ${expectedStatus}`);
  }
  return { valid: errors.length === 0, errors };
}

/** Verify the internal hash chain and required fields of ELN audit events. */
export function verifyElnAuditTrail(input: unknown): ElnVerification {
  const errors: string[] = [];
  if (!Array.isArray(input)) return { valid: false, errors: ["audit trail must be an array"] };
  let previous = ELN_AUDIT_GENESIS_SHA256;
  input.forEach((event, index) => {
    if (!isRecord(event)) {
      errors.push(`audit[${index}] must be an object`);
      previous = "";
      return;
    }
    if (event.schema !== ELN_AUDIT_EVENT_SCHEMA) errors.push(`audit[${index}].schema must be ${ELN_AUDIT_EVENT_SCHEMA}`);
    if (event.seq !== index) errors.push(`audit[${index}].seq must be ${index}`);
    if (!isIsoTimestamp(event.ts)) errors.push(`audit[${index}].ts must be an ISO-8601 UTC timestamp`);
    if (!isNonEmptyString(event.action)) errors.push(`audit[${index}].action must be a non-empty string`);
    if (!isNonEmptyString(event.actor_id)) errors.push(`audit[${index}].actor_id must be a non-empty string`);
    if (validRolesArray(event.roles) === null) errors.push(`audit[${index}].roles must be a sorted unique list of known ELN roles`);
    if (!isNonEmptyString(event.reason)) errors.push(`audit[${index}].reason must be a non-empty string`);
    if (!["record", "sample", "store"].includes(String(event.target_type))) errors.push(`audit[${index}].target_type is invalid`);
    if (!isNonEmptyString(event.target_id)) errors.push(`audit[${index}].target_id must be a non-empty string`);
    if (!isRecord(event.details)) errors.push(`audit[${index}].details must be an object`);
    if (event.prev_hash !== previous) errors.push(`audit[${index}].prev_hash does not match the preceding audit hash`);
    let expected: string | null = null;
    try {
      expected = auditEventHash(withoutKey(event, "hash"));
    } catch (error) {
      errors.push(`audit[${index}] is not valid canonical JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (expected !== null && event.hash !== expected) errors.push(`audit[${index}].hash does not match its canonical body`);
    if (!isSha256Hex(event.hash)) errors.push(`audit[${index}].hash must be lowercase sha256 hex`);
    previous = isSha256Hex(event.hash) ? event.hash : expected ?? "";
  });
  return { valid: errors.length === 0, errors };
}
