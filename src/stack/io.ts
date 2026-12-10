/**
 * JSON/YAML file I/O for stack manifests, module registries and lockfiles.
 *
 * YAML uses the deliberately narrow parser in `yaml.ts`; unsupported constructs
 * fail closed instead of being interpreted approximately.
 *
 * Stack files are also discoverable by convention in a working directory
 * (`dirgha.stack.json|yaml|yml`, `modules.json|yaml|yml`,
 * `.dirgha/stack.lock.json`) so `dirgha stack up --profile solo` and
 * `dirgha doctor --strict` work in a prepared stack directory without
 * positional arguments. A manifest written with the stack-layer profile
 * alias `solo` is normalised to the canonical `developer` profile on load.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { normalizeStackProfile } from "./presets.js";
import {
  assertStackLockfile,
  assertStackManifest,
  assertStackModuleManifests,
  isObject,
} from "./validation.js";
import type { StackLockfile, StackManifest, StackModuleManifest } from "./types.js";
import { parseStackYaml } from "./yaml.js";

async function readDocument(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  const extension = extname(path).toLowerCase();
  if (extension === ".yaml" || extension === ".yml") return parseStackYaml(text);
  return JSON.parse(text) as unknown;
}

async function firstExisting(cwd: string, names: readonly string[]): Promise<string | undefined> {
  for (const name of names) {
    const candidate = join(cwd, name);
    try {
      await stat(candidate);
      return candidate;
    } catch {
      // try the next candidate name
    }
  }
  return undefined;
}

export interface StackFileDiscovery {
  readonly manifestPath?: string;
  readonly modulesPath?: string;
  readonly lockPath?: string;
}

export const STACK_MANIFEST_CANDIDATES = [
  "dirgha.stack.json",
  "dirgha.stack.yaml",
  "dirgha.stack.yml",
] as const;

export const STACK_MODULES_CANDIDATES = ["modules.json", "modules.yaml", "modules.yml"] as const;

export const STACK_LOCK_CANDIDATES = [
  join(".dirgha", "stack.lock.json"),
  "dirgha.stack.lock.json",
] as const;

/** Locate stack files by convention in `cwd` (no arguments required). */
export async function findStackFiles(cwd: string): Promise<StackFileDiscovery> {
  const [manifestPath, modulesPath, lockPath] = await Promise.all([
    firstExisting(cwd, STACK_MANIFEST_CANDIDATES),
    firstExisting(cwd, STACK_MODULES_CANDIDATES),
    firstExisting(cwd, STACK_LOCK_CANDIDATES),
  ]);
  return {
    ...(manifestPath ? { manifestPath } : {}),
    ...(modulesPath ? { modulesPath } : {}),
    ...(lockPath ? { lockPath } : {}),
  };
}

export async function loadStackManifest(path: string): Promise<StackManifest> {
  const document = await readDocument(path);
  if (isObject(document) && typeof document.profile === "string") {
    const normalized = normalizeStackProfile(document.profile);
    if (normalized && normalized !== document.profile) {
      return assertStackManifest({ ...document, profile: normalized });
    }
  }
  return assertStackManifest(document);
}

export async function loadModuleManifests(path: string): Promise<StackModuleManifest[]> {
  return assertStackModuleManifests(await readDocument(path));
}

export async function loadLockfile(path: string): Promise<StackLockfile> {
  return assertStackLockfile(await readDocument(path));
}

export async function writeLockfile(path: string, lock: StackLockfile): Promise<void> {
  assertStackLockfile(lock);
  await writeFile(path, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
}
