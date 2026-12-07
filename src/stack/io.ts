/**
 * JSON file I/O for stack manifests, module registries and lockfiles.
 *
 * YAML remains a follow-up and is intentionally not parsed here.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFile, writeFile } from "node:fs/promises";
import {
  assertStackLockfile,
  assertStackManifest,
  assertStackModuleManifests,
} from "./validation.js";
import type { StackLockfile, StackManifest, StackModuleManifest } from "./types.js";

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

export async function loadStackManifest(path: string): Promise<StackManifest> {
  return assertStackManifest(await readJson(path));
}

export async function loadModuleManifests(path: string): Promise<StackModuleManifest[]> {
  return assertStackModuleManifests(await readJson(path));
}

export async function loadLockfile(path: string): Promise<StackLockfile> {
  return assertStackLockfile(await readJson(path));
}

export async function writeLockfile(path: string, lock: StackLockfile): Promise<void> {
  assertStackLockfile(lock);
  await writeFile(path, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
}
