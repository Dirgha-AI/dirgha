import { homedir, tmpdir } from "node:os";
import { isAbsolute, relative } from "node:path";
import { vi } from "vitest";

/**
 * The vitest setup file src/__tests__/setup/hermetic-home.ts redirects HOME
 * (and USERPROFILE) to a per-file temp directory before any test module loads,
 * so these CLI fixtures never read or delete a developer's real ~/.dirgha.
 * This guard fails loudly if that redirect is ever missing.
 */
export function assertHermeticHome(): void {
  const home = homedir();
  const rel = relative(tmpdir(), home);
  const segments = rel.split(/[\\/]/);
  if (!home || rel === "" || isAbsolute(rel) || segments[0] === "..") {
    throw new Error(`Expected a hermetic HOME inside ${tmpdir()}, got ${home}`);
  }
}

/** Capture process.stdout / process.stderr writes for one subcommand run. */
export async function capture(
  run: () => Promise<number>,
): Promise<{ code: number; out: string; err: string }> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    outChunks.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    errChunks.push(String(chunk));
    return true;
  });
  try {
    const code = await run();
    return { code, out: outChunks.join(""), err: errChunks.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}
