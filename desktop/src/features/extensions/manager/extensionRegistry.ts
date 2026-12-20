/**
 * The extension registry seam.
 *
 * The page talks to an `ExtensionRegistryClient`; production resolves the Tauri
 * bridge, tests inject a fake. Two rules shape this module:
 *
 * 1. **Fail closed.** With no bridge and no registry configured, every method
 *    rejects with `EXTENSION_REGISTRY_UNAVAILABLE`. A host answer that does not
 *    match the contract (unknown capability, missing field) rejects too — the
 *    page never renders a permission set it cannot explain.
 * 2. **The renderer is not the installer.** A bridge call names an action and
 *    hands over a validated manifest or a user-picked path; the native host
 *    does the reading, unpacking and activation. No URL is fetched here.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  EXTENSION_CAPABILITIES,
  isExtensionCapability,
  isExtensionVersion,
  type ExtensionCapability,
  type ExtensionManifest,
} from "./extensionManifest";

export type ExtensionSource = "local" | "registry";

/** One installed extension, as the host describes it. */
export interface InstalledExtension {
  id: string;
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  capabilities: ExtensionCapability[];
  source: ExtensionSource;
  /** The release the registry offers, when it is newer than `version`. */
  updateAvailable: { version: string } | null;
  /** Set when the host loaded the extension but activation failed. */
  error: string | null;
}

export interface ExtensionSnapshot {
  extensions: InstalledExtension[];
}

export type ExtensionRegistryAvailability =
  | { available: true }
  | { available: false; reason: string };

export interface ExtensionRegistryClient {
  readonly availability: ExtensionRegistryAvailability;
  list(): Promise<ExtensionSnapshot>;
  installFromManifest(manifest: ExtensionManifest): Promise<ExtensionSnapshot>;
  installFromPackage(path: string): Promise<ExtensionSnapshot>;
  /**
   * `acknowledgedCapabilities` is exactly what the consent prompt displayed;
   * the host may compare it with the manifest and refuse on a mismatch.
   */
  setEnabled(
    extensionId: string,
    enabled: boolean,
    acknowledgedCapabilities: readonly ExtensionCapability[],
  ): Promise<ExtensionSnapshot>;
  update(extensionId: string): Promise<ExtensionSnapshot>;
  remove(extensionId: string): Promise<ExtensionSnapshot>;
}

export const EXTENSION_REGISTRY_UNAVAILABLE = "EXTENSION_REGISTRY_UNAVAILABLE";
export const EXTENSION_BRIDGE_FAILED = "EXTENSION_BRIDGE_FAILED";
export const EXTENSION_BRIDGE_INVALID = "EXTENSION_BRIDGE_INVALID";

export class ExtensionRegistryError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "ExtensionRegistryError";
  }
}

export class ExtensionRegistryUnavailableError extends ExtensionRegistryError {
  constructor(reason: string) {
    super(reason, EXTENSION_REGISTRY_UNAVAILABLE);
    this.name = "ExtensionRegistryUnavailableError";
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function invalid(message: string): ExtensionRegistryError {
  return new ExtensionRegistryError(message, EXTENSION_BRIDGE_INVALID);
}

/** The client used when this build has no extension host. */
export function createUnavailableExtensionRegistry(
  reason: string,
): ExtensionRegistryClient {
  const reject = () => Promise.reject(new ExtensionRegistryUnavailableError(reason));
  return {
    availability: { available: false, reason },
    list: reject,
    installFromManifest: reject,
    installFromPackage: reject,
    setEnabled: reject,
    update: reject,
    remove: reject,
  };
}

/** The native host command. `desktop/src-tauri` owns the implementation. */
export const EXTENSION_BRIDGE_COMMAND = "extension_registry";

export interface ExtensionBridge {
  invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readCapabilities(value: unknown, at: string): ExtensionCapability[] {
  if (!Array.isArray(value)) throw invalid(`${at} has no capabilities array.`);
  for (const entry of value) {
    if (!isExtensionCapability(entry)) {
      throw invalid(
        `${at} reports capability ${JSON.stringify(entry)}, which this client cannot display; refusing to show it.`,
      );
    }
  }
  // A duplicated or reordered list is harmless: normalise to the vocabulary.
  return EXTENSION_CAPABILITIES.filter((capability) =>
    (value as unknown[]).includes(capability),
  );
}

function parseInstalledExtension(value: unknown, index: number): InstalledExtension {
  const at = `extension ${index + 1}`;
  const record = readRecord(value);
  if (!record) throw invalid(`${at} is not an object.`);
  const id = record.id;
  const name = record.name;
  const version = record.version;
  const description = record.description ?? "";
  const enabled = record.enabled;
  const source = record.source;
  if (typeof id !== "string" || id === "") throw invalid(`${at} has no id.`);
  if (typeof name !== "string" || name === "") throw invalid(`${at} has no name.`);
  if (!isExtensionVersion(version)) throw invalid(`${at} has no readable version.`);
  if (typeof description !== "string") throw invalid(`${at} has a non-string description.`);
  if (typeof enabled !== "boolean") throw invalid(`${at} has no enabled flag.`);
  if (source !== "local" && source !== "registry") {
    throw invalid(`${at} has an unknown source.`);
  }
  const updateAvailable =
    record.updateAvailable === null || record.updateAvailable === undefined
      ? null
      : readRecord(record.updateAvailable);
  if (updateAvailable !== null && !isExtensionVersion(updateAvailable.version)) {
    throw invalid(`${at} offers an update with no readable version.`);
  }
  const error = record.error ?? null;
  if (error !== null && typeof error !== "string") {
    throw invalid(`${at} has a non-string activation error.`);
  }
  return {
    id,
    name,
    version,
    description,
    enabled,
    source,
    capabilities: readCapabilities(record.capabilities, at),
    updateAvailable: updateAvailable ? { version: updateAvailable.version as string } : null,
    error,
  };
}

/** Validate a host snapshot. Exported so bridge-shape tests can plant defects. */
export function parseExtensionSnapshot(value: unknown): ExtensionSnapshot {
  const record = readRecord(value);
  if (!record) throw invalid("The extension host returned no snapshot object.");
  if (!Array.isArray(record.extensions)) {
    throw invalid("The extension host snapshot has no extensions array.");
  }
  return {
    extensions: record.extensions.map(parseInstalledExtension),
  };
}

/** A registry over the native bridge: one command, one action per call. */
export function createBridgeExtensionRegistry(
  bridge: ExtensionBridge,
): ExtensionRegistryClient {
  const call = async (
    action: string,
    payload: Record<string, unknown> = {},
  ): Promise<ExtensionSnapshot> => {
    let result: unknown;
    try {
      result = await bridge.invoke(EXTENSION_BRIDGE_COMMAND, { action, ...payload });
    } catch (cause) {
      throw new ExtensionRegistryError(
        `The native extension host refused ${action}: ${describe(cause)}`,
        EXTENSION_BRIDGE_FAILED,
      );
    }
    return parseExtensionSnapshot(result);
  };

  return {
    availability: { available: true },
    list: () => call("list"),
    installFromManifest: (manifest) => call("install", { source: "manifest", manifest }),
    installFromPackage: (path) => call("install", { source: "package", path }),
    setEnabled: (extensionId, enabled, acknowledgedCapabilities) =>
      call("set-enabled", {
        extensionId,
        enabled,
        acknowledgedCapabilities: [...acknowledgedCapabilities],
      }),
    update: (extensionId) => call("update", { extensionId }),
    remove: (extensionId) => call("remove", { extensionId }),
  };
}

export interface ExtensionRegistryEnvironment {
  bridge?: ExtensionBridge | null;
  /** Set when the build knows a registry origin but cannot download from it. */
  registryUrl?: string | null;
}

/**
 * Pick the client from the environment. Only the native bridge is a working
 * path: the renderer never downloads or unpacks packages, so a configured
 * registry without a host is still unavailable, with a reason that says so.
 */
export function resolveExtensionRegistry(
  environment: ExtensionRegistryEnvironment = {},
): ExtensionRegistryClient {
  if (environment.bridge) return createBridgeExtensionRegistry(environment.bridge);
  if (environment.registryUrl) {
    return createUnavailableExtensionRegistry(
      `A registry is configured at ${environment.registryUrl}, but this window does not download or unpack extension packages. Install from a local manifest, or connect the desktop host that brokers registry downloads.`,
    );
  }
  return createUnavailableExtensionRegistry(
    "No extension registry or native bridge is configured, so extensions cannot be listed, installed or enabled here. Run the desktop host to manage extensions.",
  );
}
