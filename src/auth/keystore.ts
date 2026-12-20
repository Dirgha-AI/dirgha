/**
 * BYOK key store. The `dirgha keys` subcommand writes provider API keys
 * to `~/.dirgha/keys.json` (mode 0600). Without this loader, those keys
 * never reach the provider classes — every provider reads
 * `process.env.<NAME>_API_KEY`, so we hydrate the env on startup.
 *
 * Real env vars take precedence over the file — letting users override
 * a stored key for one invocation by exporting in the shell.
 */

import { mkdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { restrictFilePermissions } from "../utils/fs.js";
import { isCleanMode } from "../cli/clean-mode.js";

export interface KeyStore {
  [envVar: string]: string;
}

export function keyStorePath(): string {
  return join(homedir(), ".dirgha", "keys.json");
}

export async function readKeyStore(
  path: string = keyStorePath(),
): Promise<KeyStore> {
  const text = await readFile(path, "utf8").catch(() => "");
  if (!text) return {};
  try {
    return JSON.parse(text) as KeyStore;
  } catch {
    return {};
  }
}

/**
 * Read `~/.dirgha/keys.json` and copy each entry into `process.env` if
 * (and only if) the env var is not already set. Returns the list of
 * names that were hydrated (useful for `--verbose` startup logs).
 */
export async function hydrateEnvFromKeyStore(
  env: NodeJS.ProcessEnv = process.env,
  path: string = keyStorePath(),
): Promise<string[]> {
  if (isCleanMode() || isCleanMode(env)) return [];
  const store = await readKeyStore(path);
  const hydrated: string[] = [];
  for (const [name, value] of Object.entries(store)) {
    if (typeof value !== "string" || value.length === 0) continue;
    if (env[name] === undefined || env[name] === "") {
      env[name] = value;
      hydrated.push(name);
    }
  }
  return hydrated;
}

/** Persist a single key to ~/.dirgha/keys.json and hydrate process.env immediately. */
export async function saveKey(
  envVar: string,
  value: string,
  path: string = keyStorePath(),
): Promise<void> {
  const store = await readKeyStore(path);
  store[envVar] = value;
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tmp, "", { mode: 0o600 });
    await restrictFilePermissions(tmp);
    await writeFile(tmp, JSON.stringify(store, null, 2) + "\n", "utf8");
    try {
      await rename(tmp, path);
    } catch (err: any) {
      if (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EXDEV") {
        const { copyFile } = await import("node:fs/promises");
        await writeFile(path, "", { mode: 0o600 });
        await restrictFilePermissions(path);
        await copyFile(tmp, path);
        await unlink(tmp).catch(() => {});
      } else {
        throw err;
      }
    }
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
  process.env[envVar] = value;
}
