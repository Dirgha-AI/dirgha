import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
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

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dirgha-keypool-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const NOW = new Date("2026-11-24T12:00:00.000Z");

describe("pool storage", () => {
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
});

describe("mutation helpers", () => {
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
});

describe("hydrateEnvFromPool", () => {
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
