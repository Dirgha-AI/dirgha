/**
 * F-6: a fresh `~/.dirgha` store is created private — 0700 directories and
 * 0600 files — independent of the process umask, and an existing 0700
 * directory is left untouched.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardSubcommand } from "../../cli/subcommands/guard.js";
import { writeTelemetryConfig } from "../../cli/subcommands/telemetry.js";
import { appendAudit } from "../../audit/writer.js";
import { SessionStore } from "../../context/session.js";

const homes: string[] = [];
const savedHome = process.env.HOME;
const savedAuditDir = process.env.DIRGHA_AUDIT_DIR;
const savedSessionsDir = process.env.DIRGHA_SESSIONS_DIR;

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function freshHome(): string {
  const home = mkdtempSync(join(tmpdir(), "dirgha-private-home-"));
  homes.push(home);
  process.env.HOME = home;
  delete process.env.DIRGHA_AUDIT_DIR;
  delete process.env.DIRGHA_SESSIONS_DIR;
  return home;
}

afterEach(() => {
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedAuditDir === undefined) delete process.env.DIRGHA_AUDIT_DIR;
  else process.env.DIRGHA_AUDIT_DIR = savedAuditDir;
  if (savedSessionsDir === undefined) delete process.env.DIRGHA_SESSIONS_DIR;
  else process.env.DIRGHA_SESSIONS_DIR = savedSessionsDir;
  while (homes.length > 0) {
    rmSync(homes.pop()!, { recursive: true, force: true });
  }
});

/** Run a body under a permissive umask so default modes would be 0775/0664. */
async function withPermissiveUmask<T>(body: () => Promise<T> | T): Promise<T> {
  const previous = process.umask(0o002);
  try {
    return await body();
  } finally {
    process.umask(previous);
  }
}

describe("F-6 private store modes", () => {
  it("F-6: a fresh HOME gets a 0700 ~/.dirgha and 0600 guard log and audit trail", async () => {
    await withPermissiveUmask(async () => {
      const home = freshHome();
      vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      await guardSubcommand.run(
        [
          "check",
          "--tool=fs_read",
          "--action=read",
          "--target=src/index.ts",
          "--log=guard-log.jsonl",
        ],
        { cwd: home },
      );

      expect(mode(join(home, ".dirgha"))).toBe(0o700);
      expect(mode(join(home, ".dirgha", "audit"))).toBe(0o700);
      expect(mode(join(home, ".dirgha", "audit", "events.jsonl"))).toBe(0o600);
      expect(mode(join(home, "guard-log.jsonl"))).toBe(0o600);
    });
  });

  it("F-6: a new session store directory and session file are private", async () => {
    await withPermissiveUmask(async () => {
      const home = freshHome();
      const store = new SessionStore();
      const session = await store.create("session-private-1");
      await session.close();

      expect(mode(join(home, ".dirgha"))).toBe(0o700);
      expect(mode(join(home, ".dirgha", "sessions"))).toBe(0o700);
      expect(mode(join(home, ".dirgha", "sessions", "session-private-1.jsonl"))).toBe(
        0o600,
      );
    });
  });

  it("F-6: telemetry config and telemetry-id are written 0600", async () => {
    await withPermissiveUmask(() => {
      const home = freshHome();
      writeTelemetryConfig({ enabled: true });

      expect(mode(join(home, ".dirgha"))).toBe(0o700);
      expect(mode(join(home, ".dirgha", "config.json"))).toBe(0o600);
      expect(mode(join(home, ".dirgha", "telemetry-id"))).toBe(0o600);
    });
  });

  it("F-6: an existing 0700 ~/.dirgha is left untouched", async () => {
    await withPermissiveUmask(async () => {
      const home = freshHome();
      const dir = join(home, ".dirgha");
      mkdirSync(dir, { mode: 0o700 });
      const before = statSync(dir);

      await appendAudit({ kind: "test.private-mode", summary: "existing dir" });

      const after = statSync(dir);
      expect(after.ino).toBe(before.ino);
      expect(mode(dir)).toBe(0o700);
      expect(mode(join(dir, "audit"))).toBe(0o700);
      expect(mode(join(dir, "audit", "events.jsonl"))).toBe(0o600);
    });
  });
});
