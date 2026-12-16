/**
 * Versioned protocol catalog: creation, deterministic listing, lookup, and
 * workcell compilation.
 *
 * Catalog validation is structural. Compilation proves that a protocol's
 * steps resolve against a workcell's declared simulated capabilities; neither
 * is scientific validation or permission to execute physical actions.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { compileProtocol } from "../../lab-compiler/src/index.js";
import {
  validateProtocol,
  type CompilationResult,
  type LabCapability,
  type LabWorkcell,
} from "../../lab-contracts/src/index.js";
import { parseCapabilityRef } from "./capability.js";
import { ProtocolCatalogError } from "./errors.js";
import { REFERENCE_PROTOCOL_ENTRIES } from "./protocols.js";
import {
  ASSAY_FAMILIES,
  PROTOCOL_CATALOG_SCHEMA,
  type ProtocolCatalog,
  type ProtocolCatalogEntry,
  type ProtocolCatalogOptions,
  type ProtocolFilter,
  type ProtocolSummary,
} from "./types.js";

export const DEFAULT_CATALOG_ID = "dirgha-reference-protocols";
export const DEFAULT_CATALOG_VERSION = "1.0.0";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Locale-independent string order, so output does not depend on the host. */
function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Compare dotted versions numerically, falling back to string order for
 * non-numeric segments. `1.10.0` sorts after `1.9.0`.
 */
export function compareVersions(left: string, right: string): number {
  const leftParts = left.split(".");
  const rightParts = right.split(".");
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftNumber = Number(leftPart);
    const rightNumber = Number(rightPart);
    if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) {
      return leftNumber < rightNumber ? -1 : 1;
    }
    return compareStrings(leftPart, rightPart);
  }
  return 0;
}

function validateEntry(raw: unknown, index: number): string[] {
  const path = `entries[${index}]`;
  if (!isRecord(raw)) return [`${path} must be an object`];
  const errors: string[] = [];
  if (!isNonEmptyString(raw.catalog_id)) errors.push(`${path}.catalog_id must be a non-empty string`);
  if (!(ASSAY_FAMILIES as readonly unknown[]).includes(raw.family)) {
    errors.push(`${path}.family must be one of ${ASSAY_FAMILIES.join(", ")}`);
  }
  if (!isNonEmptyString(raw.summary)) errors.push(`${path}.summary must be a non-empty string`);
  if (!Array.isArray(raw.required_capabilities) || raw.required_capabilities.length === 0) {
    errors.push(`${path}.required_capabilities must be a non-empty array`);
  } else {
    const seen = new Set<string>();
    raw.required_capabilities.forEach((capability, capabilityIndex) => {
      const capabilityPath = `${path}.required_capabilities[${capabilityIndex}]`;
      if (!isNonEmptyString(capability)) {
        errors.push(`${capabilityPath} must be a non-empty string`);
      } else if (parseCapabilityRef(capability) === null) {
        errors.push(`${capabilityPath} must be instrument_id:action`);
      } else if (seen.has(capability)) {
        errors.push(`${capabilityPath} duplicates "${capability}"`);
      } else {
        seen.add(capability);
      }
    });
  }
  validateProtocol(raw.protocol).forEach((error) => errors.push(`${path}.protocol: ${error}`));
  return errors;
}

/**
 * Validate every entry and refuse duplicate catalog ids or duplicate
 * `(protocol_id, version)` identities. Throws `ProtocolCatalogError`.
 */
export function createProtocolCatalog(
  entries: readonly ProtocolCatalogEntry[],
  options: ProtocolCatalogOptions = {},
): ProtocolCatalog {
  if (!Array.isArray(entries)) {
    throw new ProtocolCatalogError("INVALID_MANIFEST", "entries must be an array");
  }
  const catalogId = options?.catalog_id ?? DEFAULT_CATALOG_ID;
  const version = options?.version ?? DEFAULT_CATALOG_VERSION;
  const errors: string[] = [];
  if (!isNonEmptyString(catalogId)) errors.push("catalog_id must be a non-empty string");
  if (!isNonEmptyString(version)) errors.push("version must be a non-empty string");
  entries.forEach((entryValue, index) => errors.push(...validateEntry(entryValue, index)));
  if (errors.length > 0) {
    throw new ProtocolCatalogError("INVALID_MANIFEST", "catalog entries are invalid", { catalogId, version, errors });
  }

  const catalogIds = new Map<string, number>();
  const identities = new Map<string, number>();
  const duplicates: string[] = [];
  entries.forEach((entryValue, index) => {
    const existingCatalog = catalogIds.get(entryValue.catalog_id);
    if (existingCatalog !== undefined) {
      duplicates.push(`catalog_id "${entryValue.catalog_id}" is already used by entries[${existingCatalog}]`);
    } else {
      catalogIds.set(entryValue.catalog_id, index);
    }
    const identity = `${entryValue.protocol.protocol_id}@${entryValue.protocol.version}`;
    const existingIdentity = identities.get(identity);
    if (existingIdentity !== undefined) {
      duplicates.push(`protocol identity "${identity}" is already used by entries[${existingIdentity}]`);
    } else {
      identities.set(identity, index);
    }
  });
  if (duplicates.length > 0) {
    throw new ProtocolCatalogError("DUPLICATE_PROTOCOL", "catalog entries must be unique", { catalogId, errors: duplicates });
  }

  return {
    schema: PROTOCOL_CATALOG_SCHEMA,
    catalog_id: catalogId,
    version,
    entries: [...entries],
  };
}

function compareSummaries(left: ProtocolSummary, right: ProtocolSummary): number {
  return (
    compareStrings(left.family, right.family) ||
    compareStrings(left.protocol_id, right.protocol_id) ||
    compareVersions(left.version, right.version) ||
    compareStrings(left.catalog_id, right.catalog_id)
  );
}

/**
 * Deterministic summaries sorted by family, protocol id, version, and catalog
 * id. Filters match exactly; `capability` uses the `instrument_id:action`
 * form.
 */
export function listProtocols(
  catalog: ProtocolCatalog,
  filter: ProtocolFilter = {},
): ProtocolSummary[] {
  return catalog.entries
    .filter((catalogEntry) => filter?.family === undefined || catalogEntry.family === filter.family)
    .filter(
      (catalogEntry) =>
        filter?.capability === undefined ||
        catalogEntry.required_capabilities.includes(filter.capability),
    )
    .map((catalogEntry) => ({
      catalog_id: catalogEntry.catalog_id,
      family: catalogEntry.family,
      protocol_id: catalogEntry.protocol.protocol_id,
      version: catalogEntry.protocol.version,
      name: catalogEntry.protocol.name,
      summary: catalogEntry.summary,
      required_capabilities: [...catalogEntry.required_capabilities],
    }))
    .sort(compareSummaries);
}

/**
 * Look up one entry by protocol id. With no version, the highest version is
 * returned. Throws `UNKNOWN_PROTOCOL` when nothing matches.
 */
export function getProtocol(
  catalog: ProtocolCatalog,
  protocolId: string,
  version?: string,
): ProtocolCatalogEntry {
  const matches = catalog.entries.filter(
    (catalogEntry) => catalogEntry.protocol.protocol_id === protocolId,
  );
  if (version !== undefined) {
    const exact = matches.find((catalogEntry) => catalogEntry.protocol.version === version);
    if (exact !== undefined) return exact;
  } else if (matches.length > 0) {
    let latest = matches[0] as ProtocolCatalogEntry;
    for (const candidate of matches) {
      if (compareVersions(candidate.protocol.version, latest.protocol.version) > 0) latest = candidate;
    }
    return latest;
  }

  throw new ProtocolCatalogError(
    "UNKNOWN_PROTOCOL",
    `protocol "${protocolId}"${version === undefined ? "" : ` version "${version}"`} is not in catalog "${catalog.catalog_id}"`,
    { protocolId, version, catalogId: catalog.catalog_id },
  );
}

/**
 * Compile an entry against a workcell. Declared `required_capabilities` are
 * checked first, then the protocol is compiled. Returns a `CompilationResult`;
 * it never throws for malformed protocol or workcell input.
 */
export function compileProtocolEntry(
  entry: ProtocolCatalogEntry,
  workcell: LabWorkcell,
): CompilationResult {
  const workcellId =
    isRecord(workcell) && typeof workcell.workcell_id === "string"
      ? workcell.workcell_id
      : "unknown";
  const instruments: readonly LabCapability[] =
    isRecord(workcell) && Array.isArray(workcell.instruments) ? workcell.instruments : [];
  const errors: string[] = [];

  for (const capability of entry.required_capabilities) {
    const parsed = parseCapabilityRef(capability);
    if (parsed === null) {
      errors.push(`INVALID_CAPABILITY: "${capability}" must be instrument_id:action`);
      continue;
    }
    const instrument = instruments.find(
      (candidate) => candidate.instrument_id === parsed.instrument_id,
    );
    const action = instrument?.actions.find(
      (candidate) => candidate.name === parsed.action,
    );
    if (instrument === undefined || action === undefined) {
      errors.push(
        `MISSING_CAPABILITY: "${capability}" is not provided by workcell "${workcellId}"`,
      );
    }
  }

  const compiled = compileProtocol(entry.protocol, workcell);
  if (errors.length === 0) return compiled;
  return {
    ok: false,
    protocol: null,
    errors: [...errors, ...compiled.errors],
    warnings: compiled.warnings,
  };
}

/** Reference catalog built from `REFERENCE_PROTOCOL_ENTRIES`. */
export const REFERENCE_PROTOCOL_CATALOG: ProtocolCatalog = createProtocolCatalog(
  REFERENCE_PROTOCOL_ENTRIES,
  { catalog_id: DEFAULT_CATALOG_ID, version: DEFAULT_CATALOG_VERSION },
);
