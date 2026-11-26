/**
 * Redirects the platform home directory into a throwaway temp dir for the
 * lifetime of one test file.
 *
 * Before this existed, suites wrote to the developer's real `~/.dirgha`
 * (leaving `DIRGHA_REGRESSION_*` keys in `keys.json`) and `cluster.test.ts`
 * deleted `~/.dirgha/cluster-state.json` before and after every case — that
 * is a user's real cluster config, destroyed by running `npm test`.
 *
 * Node's `os.homedir()` resolves HOME on POSIX and USERPROFILE on Windows,
 * and caches nothing, so setting them here is enough for modules that call
 * `homedir()` lazily. Modules that compute a path at import time still see
 * the redirected value, because setup files run before the test file loads.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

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

const saved = new Map<string, string | undefined>();

// Redirected at module scope, not in beforeAll: setup files are imported before
// the test module, so constants such as `join(homedir(), ...)` evaluated at the
// top of a test file already see the sandbox. A beforeAll would run too late.
const sandboxHome = mkdtempSync(join(tmpdir(), "dirgha-home-"));

for (const name of HOME_VARS) {
  saved.set(name, process.env[name]);
}
process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;
process.env.HOMEDRIVE = "";
process.env.HOMEPATH = sandboxHome;
process.env.XDG_CONFIG_HOME = join(sandboxHome, ".config");
process.env.XDG_DATA_HOME = join(sandboxHome, ".local", "share");
process.env.XDG_STATE_HOME = join(sandboxHome, ".local", "state");
process.env.XDG_CACHE_HOME = join(sandboxHome, ".cache");

afterAll(async () => {
  const { _resetForTests } = await import("../../state/db.js");
  await _resetForTests();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  rmSync(sandboxHome, { recursive: true, force: true });
});
