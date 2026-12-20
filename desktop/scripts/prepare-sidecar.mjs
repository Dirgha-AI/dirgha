#!/usr/bin/env node
/**
 * Optional Python app-server sidecar preparation for Tauri release builds.
 *
 * The sidecar is strictly opt-in: set `DIRGHA_BUILD_SIDECAR=true` to build it.
 * When it is not requested (the normal tag path), this script removes the
 * optional `app-server/` resource from `tauri.conf.json` if its onedir bundle
 * is absent. That keeps a release build clean: Tauri never fails on a missing
 * optional resource, and no Python/PyInstaller step is required to cut a
 * Windows, macOS or Linux installer.
 *
 * When opt-in is enabled, the existing `setup-sidecar-env.py` and
 * `build-sidecar.py` scripts do all the real work; this script only discovers a
 * Python 3.12 interpreter, runs them in order and checks that a bundle was
 * produced. A failed opt-in build fails loudly rather than shipping a broken
 * bundle.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readHarnessEnv } from "./harness-env.mjs";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const configPath = join(desktopRoot, "src-tauri", "tauri.conf.json");
const sidecarDist = join(desktopRoot, "build", "sidecar", "dist", "deepcode-app-server");
const sidecarResourceKey = "../build/sidecar/dist/deepcode-app-server/";

function run(command, args) {
  const result = spawnSync(command, args, { cwd: desktopRoot, stdio: "inherit" });
  if (result.error) throw new Error(`[sidecar] could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`[sidecar] ${command} exited with ${result.status}`);
}

function findPython312() {
  const configured = readHarnessEnv("DIRGHA_SIDECAR_BOOTSTRAP_PYTHON");
  const candidates = configured ? [configured] : ["python3.12", "python3", "python"];
  for (const candidate of candidates) {
    const probe = spawnSync(
      candidate,
      ["-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')"],
      { encoding: "utf8", windowsHide: true },
    );
    if (probe.error || probe.status !== 0) continue;
    if (probe.stdout.trim() === "3.12") return candidate;
  }
  throw new Error(
    "[sidecar] DIRGHA_BUILD_SIDECAR=true requires Python 3.12 on PATH (or " +
      "DIRGHA_SIDECAR_BOOTSTRAP_PYTHON). Leave the option off for a normal " +
      "sidecar-free release.",
  );
}

/** Make the optional resource entry match what is actually on disk. */
function syncTauriResource() {
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const bundle = config?.bundle;
  if (!bundle || typeof bundle !== "object") return false;
  const present = existsSync(sidecarDist);
  const resources = bundle.resources;
  if (!resources || typeof resources !== "object" || Array.isArray(resources)) {
    // The base config always declares a resources object; do not invent one.
    return false;
  }
  const declared = sidecarResourceKey in resources;
  if (declared === present) return false;
  if (present) {
    // Insert last so the optional bundle is clearly separate from the docs.
    bundle.resources = { ...resources, [sidecarResourceKey]: "app-server/" };
  } else {
    delete resources[sidecarResourceKey];
  }
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return true;
}

const optedIn = process.env.DIRGHA_BUILD_SIDECAR === "true";
if (optedIn) {
  const python = findPython312();
  console.log(`[sidecar] building optional Python sidecar with ${python}`);
  run(python, [join("scripts", "setup-sidecar-env.py")]);
  run(python, [join("scripts", "build-sidecar.py")]);
  if (!existsSync(sidecarDist)) {
    throw new Error(`[sidecar] build-sidecar.py did not produce ${sidecarDist}`);
  }
}

const removed = syncTauriResource();
if (removed) {
  console.log(
    existsSync(sidecarDist)
      ? "[sidecar] added the optional sidecar resource to tauri.conf.json"
      : "[sidecar] removed the missing optional sidecar resource from tauri.conf.json",
  );
} else if (optedIn) {
  console.log("[sidecar] optional sidecar bundle present and configured");
} else {
  console.log("[sidecar] not requested; release stays sidecar-free");
}
