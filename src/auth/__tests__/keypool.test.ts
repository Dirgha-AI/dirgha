import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addEntry,
  clearProvider,
  hydrateEnvFromPool,
  markExhausted,
  pickEntry,
  poolPath,
  readPool,
  removeEntry,
  touchEntry,
  type Pool,
} from "../keypool.js";
import { canRestrictWindowsAcl } from "../../utils/fs.js";

/**
 * `addEntry` / `markExhausted` / `touchEntry` / `clearProvider` write
 * `~/.dirgha/keypool.json` through `writePrivateFile`, which restricts the DACL.
 * A Windows host without WRITE_DAC on this volume refuses that, so the cases
 * that write are skipped with a reason rather than reported as a failure.
 * See utils/fs.ts canRestrictWindowsAcl.
 */
const DACL_WRITABLE = process.platform !== "win32" || canRestrictWindowsAcl();

// Only `stat` is intercepted, and only for a path a single test opts into via
// `statControl.failFor`; every other binding (and every other call) is real.
// A stat that fails while `writeFile(..., { flag: "wx" })` still throws EEXIST
// is the portable way to drive the post-loop lock-recovery branch, since
// symlinks (the obvious alternative) are unavailable on stock Windows.
const statControl = vi.hoisted(() => ({ failFor: null as string | null }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: async (target: any, ...rest: any[]) => {
      if (statControl.failFor !== null && String(target) === statControl.failFor) {
        const error = new Error("ENOENT: raced lock") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return (actual.stat as (...args: any[]) => Promise<unknown>)(target, ...rest);
    },
  };
});

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dirgha-keypool-"));
  statControl.failFor = null;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const NOW = new Date("2026-11-24T12:00:00.000Z");

describe.skipIf(!DACL_WRITABLE)("pool storage", () => {
  it("creates ~/.dirgha/keypool.json with private permissions", async () => {
    await addEntry("OPENROUTER_API_KEY", "sk-one", { home });
    const path = poolPath(home);
    if (process.platform === "win32") {
      const icacls = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
      const acl = execFileSync(icacls, [path], { encoding: "utf8" });
      expect(acl).not.toContain("BUILTIN\\Users:");
      expect(acl).not.toContain("Everyone:");
      expect(acl).not.toMatch(/\(I\)/);
    } else {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  it("assigns default labels, priority and timestamps", async () => {
    const first = await addEntry("OPENAI_API_KEY", "a", { home });
    const second = await addEntry("OPENAI_API_KEY", "b", {
      home,
      label: "paid",
      priority: 5,
    });
    expect(first.label).toBe("key-1");
    expect(first.priority).toBe(0);
    expect(second.label).toBe("paid");
    expect(second.priority).toBe(5);
    expect(second.exhaustedUntil).toBeNull();
    expect(second.lastUsedAt).toBeNull();
    expect(first.id).not.toBe(second.id);
  });

  it("treats missing and corrupt files as an empty pool", async () => {
    expect(await readPool(home)).toEqual({});
    mkdirSync(join(home, ".dirgha"), { recursive: true });
    writeFileSync(poolPath(home), "{not json", "utf8");
    expect(await readPool(home)).toEqual({});
    writeFileSync(poolPath(home), "null", "utf8");
    expect(await readPool(home)).toEqual({});
  });

  it("persists entries as JSON with the stored value", async () => {
    await addEntry("GROQ_API_KEY", "gsk-1", { home });
    const onDisk = JSON.parse(readFileSync(poolPath(home), "utf8")) as Pool;
    expect(onDisk.GROQ_API_KEY[0].value).toBe("gsk-1");
  });

  it("defaults the home to homedir() when none is given", async () => {
    // Covers addEntry's `opts.home ?? homedir()` default. The suite's hermetic
    // setup points homedir() at a throwaway sandbox, so this never touches the
    // real ~/.dirgha.
    const entry = await addEntry("DEFAULT_HOME_KEY", "v");
    expect(entry.value).toBe("v");
    expect((await readPool()).DEFAULT_HOME_KEY?.[0]?.id).toBe(entry.id);
  });
});

describe.skipIf(!DACL_WRITABLE)("lock handling", () => {
  const lockFile = () => join(home, ".dirgha", "keypool.json.lock");

  it("steals a lock older than the timeout and publishes the entry", async () => {
    mkdirSync(join(home, ".dirgha"), { recursive: true });
    writeFileSync(lockFile(), "999999");
    const stale = new Date(Date.now() - 60_000);
    utimesSync(lockFile(), stale, stale);

    const entry = await addEntry("X_API_KEY", "v", { home });

    expect(entry.value).toBe("v");
    expect((await readPool(home)).X_API_KEY).toHaveLength(1);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("gives up after the retry budget when a fresh lock is held", async () => {
    mkdirSync(join(home, ".dirgha"), { recursive: true });
    writeFileSync(lockFile(), "999999");
    const fresh = new Date();
    utimesSync(lockFile(), fresh, fresh);

    // The retry sleep is 100ms x 30; clamp every timer to 0ms so the loop
    // drains in milliseconds without leaving a multi-second real sleep.
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout);
    try {
      await expect(addEntry("X_API_KEY", "v", { home })).rejects.toThrow(
        /Could not acquire keypool lock/,
      );
    } finally {
      spy.mockRestore();
    }
    expect(existsSync(poolPath(home))).toBe(false);
  });

  it("recovers the lock after the retry budget when it cannot be stat'd", async () => {
    mkdirSync(join(home, ".dirgha"), { recursive: true });
    const lock = lockFile();
    writeFileSync(lock, "999999");
    // The lock exists (so the exclusive create keeps failing) but is never
    // visible to stat, forcing the exhaustion path at the end of acquireLock.
    statControl.failFor = lock;

    const entry = await (async () => {
      const realSetTimeout = globalThis.setTimeout;
      const spy = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementation(((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout);
      try {
        return await addEntry("X_API_KEY", "v", { home });
      } finally {
        spy.mockRestore();
        statControl.failFor = null;
      }
    })();

    expect(entry.value).toBe("v");
    expect((await readPool(home)).X_API_KEY).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);
  });

  it("unlinks the temp file and rethrows when the pool cannot be published", async () => {
    const dir = join(home, ".dirgha");
    mkdirSync(dir, { recursive: true });
    // A directory sitting where the pool file must be renamed into place makes
    // the atomic publish fail after the temp file has been written.
    mkdirSync(poolPath(home));

    await expect(addEntry("X_API_KEY", "v", { home })).rejects.toThrow();

    expect(readdirSync(dir).filter((name) => name.includes(".tmp-"))).toEqual([]);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("touchEntry swallows an unacquirable lock instead of throwing", async () => {
    mkdirSync(join(home, ".dirgha"), { recursive: true });
    writeFileSync(lockFile(), "999999");
    const fresh = new Date();
    utimesSync(lockFile(), fresh, fresh);

    // touchEntry takes the lock on a best-effort basis: acquireLock().catch(() => null).
    // Clamp the retry sleep so the give-up path drains in milliseconds.
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout);
    try {
      await expect(touchEntry("X_API_KEY", "missing", home)).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    // Nothing was written, because the lock was never taken.
    expect(existsSync(poolPath(home))).toBe(false);
  });
});

describe("pickEntry", () => {
  const entry = (id: string, extra: Partial<Pool["x"][number]> = {}) => ({
    id,
    value: `v-${id}`,
    label: id,
    priority: 0,
    addedAt: "2026-11-01T00:00:00.000Z",
    lastUsedAt: null,
    exhaustedUntil: null,
    ...extra,
  });

  it("returns undefined for unknown or empty providers", () => {
    expect(pickEntry({}, "X", NOW)).toBeUndefined();
    expect(pickEntry({ X: [] }, "X", NOW)).toBeUndefined();
  });

  it("prefers the highest priority live entry", () => {
    const pool = {
      X: [entry("low", { priority: 1 }), entry("high", { priority: 9 })],
    };
    expect(pickEntry(pool, "X", NOW)?.id).toBe("high");
  });

  it("skips exhausted entries until their time passes", () => {
    const pool = {
      X: [
        entry("hot", { priority: 9, exhaustedUntil: "2026-11-24T12:01:00.000Z" }),
        entry("cold", { priority: 1 }),
      ],
    };
    expect(pickEntry(pool, "X", NOW)?.id).toBe("cold");
    expect(pickEntry(pool, "X", new Date("2026-11-24T12:01:00.000Z"))?.id).toBe(
      "hot"
    );
  });

  it("returns undefined when every entry is exhausted", () => {
    const pool = {
      X: [entry("a", { exhaustedUntil: "2026-11-24T13:00:00.000Z" })],
    };
    expect(pickEntry(pool, "X", NOW)).toBeUndefined();
  });

  it("tie-breaks equal priority on least-recently-used", () => {
    const pool = {
      X: [
        entry("recent", { lastUsedAt: "2026-11-24T11:59:00.000Z" }),
        entry("stale", { lastUsedAt: "2026-11-20T00:00:00.000Z" }),
        entry("never"),
      ],
    };
    expect(pickEntry(pool, "X", NOW)?.id).toBe("never");
    pool.X[2].lastUsedAt = "2026-11-24T11:58:00.000Z";
    expect(pickEntry(pool, "X", NOW)?.id).toBe("stale");
  });

  it("orders two stamped equal-priority entries by lastUsedAt regardless of input order", () => {
    // Both entries carry a lastUsedAt, so the comparator's `b.lastUsedAt ? ... : 0`
    // branch on the truthy side is exercised for the right-hand operand too.
    const pool = {
      X: [
        entry("older", { lastUsedAt: "2026-11-01T00:00:00.000Z" }),
        entry("newer", { lastUsedAt: "2026-11-24T00:00:00.000Z" }),
      ],
    };
    expect(pickEntry(pool, "X", NOW)?.id).toBe("older");
    pool.X.reverse();
    expect(pickEntry(pool, "X", NOW)?.id).toBe("older");

    // Two elements, stamped first and unstamped second: the comparator sees an
    // unstamped entry as `b`, covering the `: 0` side of the lastUsedAt branch.
    const mixed = {
      X: [entry("used", { lastUsedAt: "2026-11-24T00:00:00.000Z" }), entry("never")],
    };
    expect(pickEntry(mixed, "X", NOW)?.id).toBe("never");
  });
});

describe.skipIf(!DACL_WRITABLE)("mutation helpers", () => {
  it("marks an entry exhausted, then un-exhausts it by time", async () => {
    const { id } = await addEntry("X_API_KEY", "v", { home });
    await markExhausted("X_API_KEY", id, "2026-11-24T13:00:00.000Z", home);
    expect(pickEntry(await readPool(home), "X_API_KEY", NOW)).toBeUndefined();
    const later = new Date("2026-11-24T13:00:01.000Z");
    expect(pickEntry(await readPool(home), "X_API_KEY", later)?.id).toBe(id);
  });

  it("stamps lastUsedAt on touch and ignores unknown ids", async () => {
    const { id } = await addEntry("X_API_KEY", "v", { home });
    await touchEntry("X_API_KEY", id, home);
    const pool = await readPool(home);
    expect(pool.X_API_KEY[0].lastUsedAt).not.toBeNull();
    await expect(touchEntry("X_API_KEY", "missing", home)).resolves.toBeUndefined();
    await expect(markExhausted("X_API_KEY", "missing", NOW.toISOString(), home)).resolves.toBeUndefined();
  });

  it("removes one entry, deleting the provider on the last one", async () => {
    const a = await addEntry("X_API_KEY", "a", { home });
    const b = await addEntry("X_API_KEY", "b", { home });
    expect(await removeEntry("X_API_KEY", a.id, home)).toBe(true);
    expect(await removeEntry("X_API_KEY", "nope", home)).toBe(false);
    expect((await readPool(home)).X_API_KEY).toHaveLength(1);
    expect(await removeEntry("X_API_KEY", b.id, home)).toBe(true);
    expect((await readPool(home)).X_API_KEY).toBeUndefined();
  });

  it("clearProvider reports how many entries it dropped", async () => {
    await addEntry("X", "1", { home });
    await addEntry("X", "2", { home });
    await addEntry("Y", "3", { home });
    expect(await clearProvider("X", home)).toBe(2);
    expect(await clearProvider("X", home)).toBe(0);
    expect(Object.keys(await readPool(home))).toEqual(["Y"]);
  });

  it("treats an unknown provider as empty for removeEntry and markExhausted", async () => {
    // Both helpers read `pool[envName] ?? []`; with the provider absent they must
    // no-op rather than throw or create an empty entry.
    expect(await removeEntry("ABSENT_KEY", "x", home)).toBe(false);
    await expect(
      markExhausted("ABSENT_KEY", "x", NOW.toISOString(), home),
    ).resolves.toBeUndefined();
    expect((await readPool(home)).ABSENT_KEY).toBeUndefined();
  });

  it("touchEntry on an unknown provider is a no-op that leaves the pool untouched", async () => {
    await addEntry("X_API_KEY", "v", { home });
    const before = readFileSync(poolPath(home), "utf8");
    await expect(touchEntry("ABSENT_KEY", "x", home)).resolves.toBeUndefined();
    expect(readFileSync(poolPath(home), "utf8")).toBe(before);
  });
});

describe.skipIf(!DACL_WRITABLE)("hydrateEnvFromPool", () => {
  it("exports the highest-priority value only when the env var is unset", async () => {
    await addEntry("UNSET_KEY", "from-pool", { home });
    await addEntry("SET_KEY", "from-pool", { home });
    await addEntry("EMPTY_KEY", "from-pool", { home });
    const env: NodeJS.ProcessEnv = { SET_KEY: "from-shell", EMPTY_KEY: "" };

    const hydrated = await hydrateEnvFromPool(env, home);

    expect(env.UNSET_KEY).toBe("from-pool");
    expect(env.SET_KEY).toBe("from-shell");
    expect(env.EMPTY_KEY).toBe("from-pool");
    expect(hydrated.sort()).toEqual(["EMPTY_KEY", "UNSET_KEY"]);
  });

  it("skips providers whose entries are all exhausted", async () => {
    const { id } = await addEntry("BUSY_KEY", "v", { home });
    await markExhausted("BUSY_KEY", id, new Date(Date.now() + 60_000).toISOString(), home);
    const env: NodeJS.ProcessEnv = {};
    expect(await hydrateEnvFromPool(env, home)).toEqual([]);
    expect(env.BUSY_KEY).toBeUndefined();
  });
});
