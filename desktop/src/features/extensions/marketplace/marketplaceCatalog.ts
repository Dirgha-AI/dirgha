/**
 * The marketplace catalog model.
 *
 * A catalog entry is what the marketplace shows before anything is installed:
 * identity, the release it offers, who publishes it and the capabilities it
 * would request. A detail adds the `dirgha.extension/1` manifest text the
 * registry installs; it is data that is validated and displayed, never
 * executed here.
 *
 * Fail closed: an entry that names a capability this client cannot describe is
 * refused, because a catalog card that hides a permission is not one the user
 * can review before installing.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  EXTENSION_CAPABILITIES,
  isExtensionCapability,
  isExtensionVersion,
  type ExtensionCapability,
} from "../manager/extensionManifest";

/** One extension the marketplace offers, before the user opens it. */
export interface MarketplaceCatalogEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  publisher: string;
  capabilities: ExtensionCapability[];
}

/**
 * The entry plus the installable manifest text. `manifest` is the same JSON a
 * user could paste into the Extensions page; installing goes through the
 * existing registry path, never a download from this window.
 */
export interface MarketplaceCatalogDetail extends MarketplaceCatalogEntry {
  manifest: string;
}

export class MarketplaceCatalogError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(issues.join(" "));
    this.name = "MarketplaceCatalogError";
    this.issues = issues;
  }
}

// Mirrors the id contract the registry enforces on install.
const ID_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const MAX_NAME = 80;
const MAX_PUBLISHER = 80;
const MAX_DESCRIPTION = 400;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readText(
  value: unknown,
  field: string,
  maxLength: number,
  issues: string[],
): string {
  if (typeof value !== "string" || value.trim() === "") {
    issues.push(`${field} must be a non-empty string.`);
    return "";
  }
  const text = value.trim();
  if (text.length > maxLength) {
    issues.push(`${field} must be at most ${maxLength} characters.`);
    return "";
  }
  return text;
}

function readCapabilities(value: unknown, at: string, issues: string[]): ExtensionCapability[] {
  if (!Array.isArray(value)) {
    issues.push(`${at} capabilities must be an array of capability names.`);
    return [];
  }
  const accepted = new Set<ExtensionCapability>();
  for (const item of value) {
    if (!isExtensionCapability(item)) {
      issues.push(
        `${at} offers capability ${JSON.stringify(item)}, which this client cannot describe; refusing to show it.`,
      );
      continue;
    }
    accepted.add(item);
  }
  // Canonical order keeps cards stable across catalog responses.
  return EXTENSION_CAPABILITIES.filter((capability) => accepted.has(capability));
}

/** Read one entry object into the model, collecting every issue it finds. */
function readEntry(
  row: Record<string, unknown>,
  at: string,
  issues: string[],
): MarketplaceCatalogEntry {
  const id = readText(row.id, `${at} id`, 64, issues);
  if (id && !ID_RE.test(id)) {
    issues.push(`${at} id must be lowercase letters, digits, dots, dashes or underscores.`);
  }
  const name = readText(row.name, `${at} name`, MAX_NAME, issues);
  if (!isExtensionVersion(row.version)) {
    issues.push(`${at} version must look like 1.2.3 (optionally with a -prerelease suffix).`);
  }
  const version = typeof row.version === "string" ? row.version : "";
  const publisher = readText(row.publisher, `${at} publisher`, MAX_PUBLISHER, issues);
  const description =
    row.description === undefined
      ? ""
      : typeof row.description === "string"
        ? row.description.trim()
        : null;
  if (description === null) {
    issues.push(`${at} description must be a string when present.`);
  } else if (description.length > MAX_DESCRIPTION) {
    issues.push(`${at} description must be at most ${MAX_DESCRIPTION} characters.`);
  }
  return {
    id,
    name,
    version,
    description: description ?? "",
    publisher,
    capabilities: readCapabilities(row.capabilities, at, issues),
  };
}

/**
 * Parse a catalog list response. The payload is `{ entries: [...] }`, the same
 * named-array shape the extension registry uses for its snapshots.
 */
export function parseCatalogEntries(value: unknown): MarketplaceCatalogEntry[] {
  const payload = record(value);
  if (!payload) throw new MarketplaceCatalogError(["The marketplace returned no catalog object."]);
  if (!Array.isArray(payload.entries)) {
    throw new MarketplaceCatalogError(["The marketplace catalog has no entries array."]);
  }
  const entries: MarketplaceCatalogEntry[] = [];
  const issues: string[] = [];
  const seen = new Set<string>();
  payload.entries.forEach((item, index) => {
    const at = `Catalog entry ${index + 1}`;
    const row = record(item);
    if (!row) {
      issues.push(`${at} is not an object.`);
      return;
    }
    const entry = readEntry(row, at, issues);
    if (entry.id) {
      if (seen.has(entry.id)) {
        issues.push(`${at} repeats id “${entry.id}”; a catalog lists each extension once.`);
      }
      seen.add(entry.id);
    }
    entries.push(entry);
  });
  if (issues.length > 0) throw new MarketplaceCatalogError(issues);
  return entries;
}

/** Parse one detail response: an entry plus the manifest text to install. */
export function parseCatalogDetail(value: unknown): MarketplaceCatalogDetail {
  const row = record(value);
  if (!row) throw new MarketplaceCatalogError(["The marketplace detail is not an object."]);
  const issues: string[] = [];
  const entry = readEntry(row, "Catalog detail", issues);
  const manifest = row.manifest;
  if (typeof manifest !== "string" || manifest.trim() === "") {
    issues.push(
      "Catalog detail manifest must be the dirgha.extension/1 JSON text the registry installs.",
    );
  }
  if (issues.length > 0) throw new MarketplaceCatalogError(issues);
  return { ...entry, manifest: manifest as string };
}
