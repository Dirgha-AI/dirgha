/**
 * Tests for atomic stack release state and upgrade/rollback bookkeeping.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLockfile } from "../lockfile.js";
import {
  initializeStackRelease,
  readStackReleaseState,
  rollbackStackRelease,
  sameStackLock,
  stackLockPath,
  stackPreviousLockPath,
  stackReleaseStatePath,
  upgradeStackRelease,
} from "../release.js";
import { stopStackServices } from "../supervisor.js";
import { availableModules, moduleManifest, stackManifest } from "./fixtures.js";
import type { StackLockfile } from "../types.js";

const directories: string[] = [];

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "dirgha-stack-release-"));
  directories.push(directory);
  return directory;
}

async function readLock(path: string): Promise<StackLockfile> {
  return JSON.parse(await readFile(path, "utf8")) as StackLockfile;
}

function v1(): StackLockfile {
  return createLockfile(stackManifest(), availableModules(), { createdAt: "2026-12-08T00:00:00.000Z" });
}

function v2(): StackLockfile {
  return createLockfile({
    ...stackManifest(),
    modules: {
      lokahi: { version: "1.5.0", api: 1 },
      arniko: { version: "0.3.0", api: 1 },
    },
  }, [moduleManifest({ version: "1.5.0" }), ...availableModules().slice(1)], {
    createdAt: "2026-12-08T01:00:00.000Z",
  });
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(async (directory) => {
    try {
      await stopStackServices(join(directory, ".dirgha", "stack-services.json"));
    } catch {
      // No services were started by a particular test.
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }));
});

describe("stack release state", () => {
  it("ignores lock creation time when comparing stable release state", () => {
    const left = v1();
    const right = { ...left, createdAt: "2026-12-08T02:00:00.000Z" };
    expect(sameStackLock(left, right)).toBe(true);
    expect(sameStackLock(left, v2())).toBe(false);
  });

  it("persists current and previous locks through upgrade and rollback", async () => {
    const directory = await tempDir();
    const record = {
      lockPath: stackLockPath(directory),
      baseDir: directory,
      modulesPath: join(directory, "modules.json"),
    };
    await initializeStackRelease(directory, v1(), record);
    expect(await readStackReleaseState(directory)).toMatchObject({ previous: null });

    await upgradeStackRelease(directory, v2(), record);
    expect((await readLock(stackLockPath(directory))).modules[0]).toMatchObject({
      name: "lokahi", version: "1.5.0",
    });
    expect((await readLock(stackPreviousLockPath(directory))).modules[0]).toMatchObject({
      name: "lokahi", version: "1.4.0",
    });

    await rollbackStackRelease(directory);
    expect((await readLock(stackLockPath(directory))).modules[0]).toMatchObject({
      name: "lokahi", version: "1.4.0",
    });
    expect((await readLock(stackPreviousLockPath(directory))).modules[0]).toMatchObject({
      name: "lokahi", version: "1.5.0",
    });
  });

  it("rejects malformed release state", async () => {
    const directory = await tempDir();
    await mkdir(join(directory, ".dirgha"), { recursive: true });
    await writeFile(stackReleaseStatePath(directory), "{}", "utf8");
    await expect(readStackReleaseState(directory)).rejects.toThrow(/invalid stack release state/);
  });
});
