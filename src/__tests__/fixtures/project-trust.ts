/**
 * Test helper for the project trust store (`~/.dirgha/trusted-projects.json`).
 *
 * HOME is redirected to a per-file temp sandbox by the hermetic setup, so the
 * helper only ever writes inside that sandbox.
 */
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function storePath(): string {
  return join(homedir(), ".dirgha", "trusted-projects.json");
}

export function trustProject(root: string): void {
  let roots: string[] = [];
  try {
    const raw = JSON.parse(readFileSync(storePath(), "utf8"));
    if (Array.isArray(raw)) roots = raw.map(String);
  } catch {
    roots = [];
  }
  if (!roots.includes(root)) roots.push(root);
  mkdirSync(join(homedir(), ".dirgha"), { recursive: true });
  writeFileSync(storePath(), JSON.stringify(roots), "utf8");
}

export function clearTrustedProjects(): void {
  try {
    unlinkSync(storePath());
  } catch {
    /* nothing to clear */
  }
}
