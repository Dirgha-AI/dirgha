/**
 * Offline ELN/LIMS records with Part 11-ready primitives (no compliance claim).
 *
 * Provides immutable versioned records, approval states, role matrix,
 * e-signature ceremony bound to record hashes, sample chain-of-custody,
 * immutable audit trail export/verify, and deterministic .eln/RO-Crate export
 * with a local structural validator.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export { ELN_ROLES, ELN_PERMISSIONS, ELN_SIGNATURE_MEANINGS, ELN_ROLE_PERMISSIONS, ELN_MEANING_ROLE, ELN_MEANING_PERMISSION, isElnRole, isElnPermission, isElnSignatureMeaning, roleGrantsEln, normalizeElnRoles, permissionsForEln, actorHasPermission, roleCanSignMeaning, } from "./roles.js";
export { ElnError } from "./errors.js";
export { ELN_RECORD_SCHEMA, ELN_RECORD_VERSION_DOMAIN, ELN_SIGNATURE_SCHEMA, ELN_SIGNATURE_DOMAIN, ELN_SAMPLE_SCHEMA, ELN_CUSTODY_EVENT_DOMAIN, ELN_SAMPLE_GENESIS_DOMAIN, ELN_AUDIT_EVENT_SCHEMA, ELN_AUDIT_EVENT_DOMAIN, ELN_AUDIT_GENESIS_SHA256, ELN_RECORD_KINDS, ELN_APPROVAL_STATES, ELN_CUSTODY_EVENT_TYPES, ElnStore, computeElnVersionHash, verifyElnSignature, verifyElnRecordSnapshot, verifyElnSample, verifyElnAuditTrail, } from "./records.js";
export { exportElnAudit, verifyElnAuditExport, } from "./audit.js";
export { ELN_MIMETYPE, ELN_ARCHIVE_MEDIA_TYPE, RO_CRATE_CONTEXT, RO_CRATE_PROFILE, RO_CRATE_METADATA, RO_CRATE_METADATA_FILE, buildElnArchive, validateElnArchive, } from "./eln-export.js";
export { createZip, readZipEntries, crc32 } from "./zip.js";
export { canonicalJson, sha256CanonicalJson, sha256Hex, componentDigest } from "./canonical.js";
