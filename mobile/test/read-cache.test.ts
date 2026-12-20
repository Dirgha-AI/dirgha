import { describe, expect, it } from "vitest";
import { MemoryStorage } from "../www/cache/storage.js";
import {
  READ_CACHE_KEY_PREFIX,
  ReadCache,
  sanitizeItems,
} from "../www/cache/read-cache.js";
import { OfflineReadRepository } from "../www/cache/offline-read.js";

const T0 = 1_700_000_000_000;

function run(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Run ${id}`,
    status: "running",
    updatedAt: "2026-12-19T10:00:00.000Z",
    branch: "main",
    ...overrides,
  };
}

function approval(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    action: "shell",
    target: "npm test",
    status: "pending",
    requestedAt: "2026-12-19T09:00:00.000Z",
    expiresAt: "2026-12-19T11:00:00.000Z",
    runId: "run-1",
    ...overrides,
  };
}

describe("ReadCache read/write", () => {
  it("writes and reads a runs list with saved-at timestamp", async () => {
    const storage = new MemoryStorage();
    const cache = new ReadCache({ storage });
    const write = await cache.write("runs", [run("r1")], T0);
    expect(write).toMatchObject({ saved: true, savedAt: T0, count: 1 });

    const read = await cache.read("runs", T0 + 1000);
    expect(read).toEqual({
      kind: "hit",
      savedAt: T0,
      items: [
        {
          id: "r1",
          title: "Run r1",
          status: "running",
          updatedAt: "2026-12-19T10:00:00.000Z",
          branch: "main",
        },
      ],
    });
  });

  it("returns miss when nothing was cached and clears both resources", async () => {
    const storage = new MemoryStorage();
    const cache = new ReadCache({ storage });
    expect(await cache.read("runs", T0)).toEqual({ kind: "miss" });
    await cache.write("runs", [run("r1")], T0);
    await cache.write("approvals", [approval("a1")], T0);
    await cache.clear();
    expect(await cache.read("runs", T0)).toEqual({ kind: "miss" });
    expect(await cache.read("approvals", T0)).toEqual({ kind: "miss" });
  });

  it("rejects unknown resources and invalid timestamps", async () => {
    const cache = new ReadCache({ storage: new MemoryStorage() });
    await expect(cache.write("sessions" as any, [], T0)).rejects.toThrow(TypeError);
    await expect(cache.write("runs", [], Number.NaN)).rejects.toThrow(RangeError);
    await expect(cache.read("runs", Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
  });
});

describe("ReadCache expiry", () => {
  it("keeps an entry up to the TTL boundary and expires past it", async () => {
    const storage = new MemoryStorage();
    const cache = new ReadCache({ storage, ttlMs: 1000 });
    await cache.write("runs", [run("r1")], T0);

    expect((await cache.read("runs", T0 + 1000)).kind).toBe("hit");
    const expired = await cache.read("runs", T0 + 1001);
    expect(expired).toEqual({ kind: "expired", savedAt: T0 });
    expect(await storage.getItem(`${READ_CACHE_KEY_PREFIX}runs`)).toBeNull();
    expect(await cache.read("runs", T0 + 1001)).toEqual({ kind: "miss" });
  });
});

describe("ReadCache schema versioning", () => {
  it("invalidates and removes entries written under an older schema", async () => {
    const storage = new MemoryStorage();
    const v1 = new ReadCache({ storage, schemaVersion: 1 });
    await v1.write("approvals", [approval("a1")], T0);
    expect(await storage.getItem(`${READ_CACHE_KEY_PREFIX}approvals`)).not.toBeNull();

    const v2 = new ReadCache({ storage, schemaVersion: 2 });
    const result = await v2.read("approvals", T0 + 10);
    expect(result).toEqual({ kind: "version-mismatch", storedVersion: 1 });
    expect(await storage.getItem(`${READ_CACHE_KEY_PREFIX}approvals`)).toBeNull();
  });

  it("treats corrupt payloads and malformed envelopes as corrupt", async () => {
    const storage = new MemoryStorage();
    const cache = new ReadCache({ storage });
    await storage.setItem(`${READ_CACHE_KEY_PREFIX}runs`, "{not json");
    expect(await cache.read("runs", T0)).toEqual({ kind: "corrupt" });
    expect(await storage.getItem(`${READ_CACHE_KEY_PREFIX}runs`)).toBeNull();

    await storage.setItem(
      `${READ_CACHE_KEY_PREFIX}runs`,
      JSON.stringify({ schemaVersion: 1, savedAt: T0, items: "nope" }),
    );
    expect(await cache.read("runs", T0)).toEqual({ kind: "corrupt" });
  });
});

describe("ReadCache bounds and secret hygiene", () => {
  it("bounds item count and serialized bytes", async () => {
    const storage = new MemoryStorage();
    const countCache = new ReadCache({ storage, maxItems: 2 });
    const write = await countCache.write(
      "runs",
      [run("r1"), run("r2"), run("r3")],
      T0,
    );
    expect(write.saved).toBe(true);
    expect(write.count).toBe(2);
    const read = await countCache.read("runs", T0);
    expect(read.kind).toBe("hit");
    if (read.kind === "hit") {
      expect(read.items.map((item) => item.id)).toEqual(["r1", "r2"]);
    }

    const byteCache = new ReadCache({ storage, maxBytes: 260 });
    const big = [1, 2, 3, 4, 5].map((n) =>
      run(`r${n}`, { title: "x".repeat(80) }),
    );
    const byteWrite = await byteCache.write("runs", big, T0);
    expect(byteWrite.saved).toBe(true);
    expect(byteWrite.count).toBeGreaterThan(0);
    expect(byteWrite.count).toBeLessThan(5);
    expect(byteWrite.bytes).toBeLessThanOrEqual(260);
    const raw = await storage.getItem(`${READ_CACHE_KEY_PREFIX}runs`);
    expect(raw).not.toBeNull();
    expect(new TextEncoder().encode(raw ?? "").length).toBeLessThanOrEqual(260);
  });

  it("refuses to store when even one item exceeds the byte budget", async () => {
    const storage = new MemoryStorage();
    const cache = new ReadCache({ storage, maxBytes: 80 });
    const write = await cache.write("runs", [run("r1")], T0);
    expect(write).toMatchObject({ saved: false, count: 0, reason: "size" });
    expect(await storage.getItem(`${READ_CACHE_KEY_PREFIX}runs`)).toBeNull();
  });

  it("never stores tokens, headers, credentials or unknown fields", async () => {
    const storage = new MemoryStorage();
    const cache = new ReadCache({ storage });
    await cache.write(
      "runs",
      [
        run("r1", {
          token: "tok-secret-1",
          authorization: "Bearer secret-2",
          headers: { cookie: "sid=secret-3" },
          extra: "should-drop",
        }),
      ],
      T0,
    );
    await cache.write(
      "approvals",
      [
        approval("a1", {
          sessionToken: "tok-secret-4",
          credential: "secret-5",
          apiKey: "secret-6",
          privateKey: "secret-7",
        }),
      ],
      T0,
    );

    const runsRaw = (await storage.getItem(`${READ_CACHE_KEY_PREFIX}runs`)) ?? "";
    const approvalsRaw = (await storage.getItem(`${READ_CACHE_KEY_PREFIX}approvals`)) ?? "";
    for (const secret of [
      "tok-secret-1",
      "secret-2",
      "secret-3",
      "should-drop",
      "tok-secret-4",
      "secret-5",
      "secret-6",
      "secret-7",
    ]) {
      expect(runsRaw).not.toContain(secret);
      expect(approvalsRaw).not.toContain(secret);
    }

    const runsRead = await cache.read("runs", T0);
    expect(runsRead.kind).toBe("hit");
    if (runsRead.kind === "hit") {
      expect(Object.keys(runsRead.items[0]).sort()).toEqual([
        "branch",
        "id",
        "status",
        "title",
        "updatedAt",
      ]);
    }
  });

  it("re-sanitizes tampered payloads on read", async () => {
    const storage = new MemoryStorage();
    const cache = new ReadCache({ storage });
    await storage.setItem(
      `${READ_CACHE_KEY_PREFIX}approvals`,
      JSON.stringify({
        schemaVersion: 1,
        savedAt: T0,
        items: [approval("a1", { token: "leak", injected: "x" })],
      }),
    );
    const read = await cache.read("approvals", T0);
    expect(read.kind).toBe("hit");
    if (read.kind === "hit") {
      expect(read.items[0]).not.toHaveProperty("token");
      expect(read.items[0]).not.toHaveProperty("injected");
    }
  });

  it("sanitizeItems drops entries without an id", () => {
    expect(sanitizeItems("runs", [{ title: "no id" }, run("r1")])).toHaveLength(1);
    expect(sanitizeItems("runs", "not-an-array")).toEqual([]);
  });
});

describe("OfflineReadRepository", () => {
  it("caches a live response and serves it when the network fails", async () => {
    const storage = new MemoryStorage();
    const cache = new ReadCache({ storage });
    let online = true;
    let calls = 0;
    const repository = new OfflineReadRepository({
      cache,
      transports: {
        runs: async () => {
          calls += 1;
          if (!online) throw new Error("offline");
          return [run("r1", { token: "drop-me" })];
        },
      },
      now: () => T0,
      isOnline: () => true,
    });

    const live = await repository.load("runs");
    expect(live.status).toBe("live");
    expect(live.items[0].title).toBe("Run r1");
    expect(live.items[0]).not.toHaveProperty("token");
    expect(calls).toBe(1);

    online = false;
    const offline = await repository.load("runs");
    expect(offline).toEqual({
      status: "offline",
      savedAt: T0,
      items: [live.items[0]],
    });
    expect(calls).toBe(2);
  });

  it("returns explicit unavailable reasons when no cache is usable", async () => {
    const storage = new MemoryStorage();
    const cache = new ReadCache({ storage, ttlMs: 1000 });
    let now = T0;
    const repository = new OfflineReadRepository({
      cache,
      transports: {
        runs: async () => {
          throw new Error("offline");
        },
        approvals: async () => {
          throw new Error("offline");
        },
      },
      now: () => now,
    });

    expect(await repository.load("runs")).toEqual({
      status: "unavailable",
      items: [],
      reason: "miss",
    });

    await cache.write("runs", [run("r1")], T0);
    now = T0 + 2000;
    expect(await repository.load("runs")).toEqual({
      status: "unavailable",
      items: [],
      reason: "expired",
    });
  });

  it("skips the transport when offline and reports invalid live responses", async () => {
    const cache = new ReadCache({ storage: new MemoryStorage() });
    let called = 0;
    const offlineRepo = new OfflineReadRepository({
      cache,
      transports: {
        runs: async () => {
          called += 1;
          return [run("r1")];
        },
      },
      now: () => T0,
      isOnline: () => false,
    });
    expect(await offlineRepo.load("runs")).toEqual({
      status: "unavailable",
      items: [],
      reason: "miss",
    });
    expect(called).toBe(0);

    const badRepo = new OfflineReadRepository({
      cache,
      transports: { runs: async () => ({ not: "an array" }) },
      now: () => T0,
    });
    expect(await badRepo.load("runs")).toEqual({
      status: "unavailable",
      items: [],
      reason: "invalid-response",
    });
  });

  it("loadAll loads runs and approvals independently", async () => {
    const cache = new ReadCache({ storage: new MemoryStorage() });
    const repository = new OfflineReadRepository({
      cache,
      transports: {
        runs: async () => [run("r1")],
        approvals: async () => {
          throw new Error("offline");
        },
      },
      now: () => T0,
    });
    const results = await repository.loadAll();
    expect(results.runs.status).toBe("live");
    expect(results.approvals.status).toBe("unavailable");
    if (results.approvals.status === "unavailable") {
      expect(results.approvals.reason).toBe("miss");
    }
  });
});
