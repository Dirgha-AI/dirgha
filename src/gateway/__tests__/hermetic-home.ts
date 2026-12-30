import { homedir, tmpdir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";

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
  const segments = rel.split(/[\\/]/);
  const escapes = rel === "" || isAbsolute(rel) || segments[0] === ".." || segments[0] === sep;
  if (!home || escapes) {
    throw new Error(`Expected a hermetic HOME inside ${tmpdir()}, got ${home}`);
  }
}
