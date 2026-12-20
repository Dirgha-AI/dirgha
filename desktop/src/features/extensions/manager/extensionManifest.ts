/**
 * Local extension manifests (`dirgha.extension/1`).
 *
 * Parsing happens in the renderer only to show the user what an extension asks
 * for before the native host installs it. The `entry` is a path the host may
 * later load; this module never imports or evaluates it, and nothing it returns
 * is executable by itself.
 *
 * Fail closed: a manifest that names a capability this client cannot describe
 * is refused, because a consent prompt that hides a permission is not consent.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const EXTENSION_MANIFEST_SCHEMA = "dirgha.extension/1";

/**
 * The capability vocabulary. Each entry is a thing the extension asks the host
 * to let it do; the list is closed so the prompt can always explain it.
 */
export const EXTENSION_CAPABILITIES = [
  "tools:provide",
  "commands:provide",
  "hooks:listen",
  "mcp:serve",
  "filesystem:read",
  "filesystem:write",
  "network:outbound",
  "process:spawn",
  "secrets:read",
] as const;

export type ExtensionCapability = (typeof EXTENSION_CAPABILITIES)[number];

const CAPABILITY_SET: ReadonlySet<string> = new Set(EXTENSION_CAPABILITIES);

export function isExtensionCapability(value: unknown): value is ExtensionCapability {
  return typeof value === "string" && CAPABILITY_SET.has(value);
}

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?$/;

/** Whether `value` is a release version the manager can compare and show. */
export function isExtensionVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION_RE.test(value);
}

export interface ExtensionManifest {
  schema: typeof EXTENSION_MANIFEST_SCHEMA;
  id: string;
  name: string;
  version: string;
  description: string;
  /** Host-relative module the native process loads. Never loaded here. */
  entry: string;
  capabilities: ExtensionCapability[];
}

export class ExtensionManifestError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(issues.join(" "));
    this.name = "ExtensionManifestError";
    this.issues = issues;
  }
}

const ID_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const ENTRY_RE = /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.(?:mjs|js|cjs)$/;
const MAX_NAME = 80;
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

function readCapabilities(value: unknown, issues: string[]): ExtensionCapability[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push("capabilities must be an array of capability names.");
    return [];
  }
  const accepted = new Set<ExtensionCapability>();
  for (const entry of value) {
    if (!isExtensionCapability(entry)) {
      issues.push(
        `unsupported capability ${JSON.stringify(entry)}; extensions are not installed with capabilities the client cannot show.`,
      );
      continue;
    }
    accepted.add(entry);
  }
  // Canonical order keeps the prompt and the list stable across manifests.
  return EXTENSION_CAPABILITIES.filter((capability) => accepted.has(capability));
}

/** Parse and validate manifest JSON text. Throws `ExtensionManifestError`. */
export function parseExtensionManifest(text: string): ExtensionManifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new ExtensionManifestError([
      `The manifest is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    ]);
  }
  const manifest = record(value);
  if (!manifest) {
    throw new ExtensionManifestError(["The manifest must be a JSON object."]);
  }

  const issues: string[] = [];
  if (manifest.schema !== EXTENSION_MANIFEST_SCHEMA) {
    issues.push(`schema must be "${EXTENSION_MANIFEST_SCHEMA}".`);
  }
  const id = readText(manifest.id, "id", 64, issues);
  if (id && !ID_RE.test(id)) {
    issues.push("id must be lowercase letters, digits, dots, dashes or underscores.");
  }
  const name = readText(manifest.name, "name", MAX_NAME, issues);
  if (!isExtensionVersion(manifest.version)) {
    issues.push("version must look like 1.2.3 (optionally with a -prerelease suffix).");
  }
  const entry = readText(manifest.entry, "entry", 160, issues);
  const normalizedEntry = entry.replace(/^\.\//, "");
  if (normalizedEntry && (!ENTRY_RE.test(normalizedEntry) || normalizedEntry.split("/").includes(".."))) {
    issues.push("entry must be a relative .mjs, .js or .cjs path inside the extension.");
  }
  const description =
    manifest.description === undefined
      ? ""
      : typeof manifest.description === "string"
        ? manifest.description.trim()
        : null;
  if (description === null) {
    issues.push("description must be a string when present.");
  } else if (description.length > MAX_DESCRIPTION) {
    issues.push(`description must be at most ${MAX_DESCRIPTION} characters.`);
  }
  const capabilities = readCapabilities(manifest.capabilities, issues);

  if (issues.length > 0) throw new ExtensionManifestError(issues);

  return {
    schema: EXTENSION_MANIFEST_SCHEMA,
    id,
    name,
    version: manifest.version as string,
    description: description ?? "",
    entry: normalizedEntry,
    capabilities,
  };
}
