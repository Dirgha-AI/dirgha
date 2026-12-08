/**
 * JSON/YAML file I/O for stack manifests, module registries and lockfiles.
 *
 * YAML uses the deliberately narrow parser in `yaml.ts`; unsupported constructs
 * fail closed instead of being interpreted approximately.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, writeFile } from "node:fs/promises";
import { extname } from "node:path";
import {
  assertStackLockfile,
  assertStackManifest,
  assertStackModuleManifests,
} from "./validation.js";
import type { StackLockfile, StackManifest, StackModuleManifest } from "./types.js";
import { parseStackYaml } from "./yaml.js";

async function readDocument(path: string): Promise<unknown> {
  const text = await readFile(path, "utf8");
  const extension = extname(path).toLowerCase();
  if (extension === ".yaml" || extension === ".yml") return parseStackYaml(text);
  return JSON.parse(text) as unknown;
}

export async function loadStackManifest(path: string): Promise<StackManifest> {
  return assertStackManifest(await readDocument(path));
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
