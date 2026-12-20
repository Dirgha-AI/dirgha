/**
 * Installing a marketplace entry through the existing extension registry.
 *
 * The marketplace never writes extension files itself: it parses the manifest
 * text the catalog served and hands the validated manifest to
 * `ExtensionRegistryClient.installFromManifest`, the same path a pasted
 * manifest takes on the Extensions page.
 *
 * The catalog is a claim and the manifest is the installable truth, so the two
 * are cross-checked first: id, version and the requested capability set must
 * agree, or the install is refused rather than installing something other than
 * what was displayed.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  parseExtensionManifest,
  type ExtensionManifest,
} from "../manager/extensionManifest";
import type {
  ExtensionRegistryClient,
  ExtensionSnapshot,
} from "../manager/extensionRegistry";
import type { MarketplaceCatalogDetail } from "./marketplaceCatalog";

/** Every outcome is named: nothing is swallowed into an empty list. */
export type CatalogInstallResult =
  | { status: "installed"; manifest: ExtensionManifest; snapshot: ExtensionSnapshot }
  | { status: "unavailable"; reason: string }
  | { status: "failed"; message: string };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameCapabilities(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((capability, index) => capability === b[index]);
}

/**
 * Why the catalog entry cannot be trusted as a description of `manifest`,
 * or null when they agree.
 */
export function catalogManifestMismatch(
  detail: MarketplaceCatalogDetail,
  manifest: ExtensionManifest,
): string | null {
  const problems: string[] = [];
  if (manifest.id !== detail.id) {
    problems.push(`the catalog id is “${detail.id}” but the manifest is “${manifest.id}”`);
  }
  if (manifest.version !== detail.version) {
    problems.push(
      `the catalog offers ${detail.version} but the manifest is ${manifest.version}`,
    );
  }
  if (!sameCapabilities(manifest.capabilities, detail.capabilities)) {
    problems.push("the manifest requests different capabilities than the catalog lists");
  }
  if (problems.length === 0) return null;
  return `The marketplace entry “${detail.name}” does not match the manifest it would install (${problems.join("; ")}); refusing to install something other than what was shown.`;
}

export async function installCatalogEntry(
  registry: ExtensionRegistryClient,
  detail: MarketplaceCatalogDetail,
): Promise<CatalogInstallResult> {
  if (registry.availability.available === false) {
    return { status: "unavailable", reason: registry.availability.reason };
  }
  let manifest: ExtensionManifest;
  try {
    manifest = parseExtensionManifest(detail.manifest);
  } catch (error: unknown) {
    return {
      status: "failed",
      message: `The catalog entry “${detail.name}” does not carry a valid manifest: ${message(error)}`,
    };
  }
  const mismatch = catalogManifestMismatch(detail, manifest);
  if (mismatch) return { status: "failed", message: mismatch };
  try {
    const snapshot = await registry.installFromManifest(manifest);
    return { status: "installed", manifest, snapshot };
  } catch (error: unknown) {
    return {
      status: "failed",
      message: `Install of “${detail.name}” failed: ${message(error)}`,
    };
  }
}
