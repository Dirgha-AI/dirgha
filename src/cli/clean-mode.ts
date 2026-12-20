/**
 * `--clean` safe mode.
 *
 * Clean mode starts from built-in defaults and ignores user state:
 *   - `~/.dirgha/config.json` and project `.dirgha/config.json`
 *   - stored keys / key pool hydration
 *   - long-term memory
 *   - hooks, skills, user soul override
 *   - user extensions and persisted MCP servers
 *
 * When `isolate` is enabled (the CLI path), HOME/USERPROFILE/XDG directories
 * are redirected to a fresh temporary directory so even writes (sessions,
 * audit, state index) stay out of the real home. The directory is removed on
 * restore.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CLEAN_ENV = "DIRGHA_CLEAN";

const HOME_VARS = [
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
] as const;

function truthy(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export function isCleanMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return truthy(env[CLEAN_ENV]);
}

export interface EnableCleanModeOptions {
  /** Environment object to mutate. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Redirect home/XDG paths to a temporary isolated directory. */
  isolate?: boolean;
}

export interface CleanModeHandle {
  isolatedHome: string | null;
  restore: () => void;
}

export function enableCleanMode(
  opts: EnableCleanModeOptions = {},
): CleanModeHandle {
  const env = opts.env ?? process.env;
  const previousClean = env[CLEAN_ENV];
  const previousUpdate = env["DIRGHA_NO_UPDATE_CHECK"];
  env[CLEAN_ENV] = "1";
  env["DIRGHA_NO_UPDATE_CHECK"] = "1";

  if (!opts.isolate) {
    return {
      isolatedHome: null,
      restore: () => {
        if (previousClean === undefined) delete env[CLEAN_ENV];
        else env[CLEAN_ENV] = previousClean;
        if (previousUpdate === undefined) delete env["DIRGHA_NO_UPDATE_CHECK"];
        else env["DIRGHA_NO_UPDATE_CHECK"] = previousUpdate;
      },
    };
  }

  const home = mkdtempSync(join(tmpdir(), "dirgha-clean-"));
  const saved = new Map<string, string | undefined>();
  for (const name of HOME_VARS) {
    saved.set(name, env[name]);
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.HOMEDRIVE = "";
  env.HOMEPATH = home;
  env.XDG_CONFIG_HOME = join(home, ".config");
  env.XDG_DATA_HOME = join(home, ".local", "share");
  env.XDG_STATE_HOME = join(home, ".local", "state");
  env.XDG_CACHE_HOME = join(home, ".cache");

  return {
    isolatedHome: home,
    restore: () => {
      for (const [name, value] of saved) {
        if (value === undefined) delete env[name];
        else env[name] = value;
      }
      if (previousClean === undefined) delete env[CLEAN_ENV];
      else env[CLEAN_ENV] = previousClean;
      if (previousUpdate === undefined) delete env["DIRGHA_NO_UPDATE_CHECK"];
      else env["DIRGHA_NO_UPDATE_CHECK"] = previousUpdate;
      rmSync(home, { recursive: true, force: true });
    },
  };
}
