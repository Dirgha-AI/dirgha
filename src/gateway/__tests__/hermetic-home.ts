import { homedir, tmpdir } from "node:os";
import { isAbsolute, relative } from "node:path";

/**
 * The vitest setup file src/__tests__/setup/hermetic-home.ts redirects HOME
 * (and USERPROFILE) to a per-file temp directory before any test module loads,
 * so workspace trust anchors and audit keys written under ~/.dirgha stay in
 * that sandbox and never touch a developer's real home. This guard fails
 * loudly if the redirect is ever missing.
 */
export function assertHermeticHome(): void {
  const home = homedir();
  const rel = relative(tmpdir(), home);
  if (!home || isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel === "") {
    throw new Error(`Expected a hermetic HOME inside ${tmpdir()}, got ${home}`);
  }
}
