import { describe, expect, it } from "vitest";
import {
  createDefaultOutboxStorage,
  createIndexedDbStorage,
  IndexedDbOutboxStorage,
  MemoryOutboxStorage,
  OUTBOX_DB_NAME,
  OUTBOX_STORE_NAME,
  type OutboxStorage,
} from "../outbox/storage";
import type { OutboxItem } from "../outbox/types";

const clone = <T>(value: T): T =>
  typeof structuredClone === "function"
    ? structuredClone(value)
    : (JSON.parse(JSON.stringify(value)) as T);

const item = (id: string): OutboxItem => ({
  id,
  idempotencyKey: `key-${id}`,
  requestHash: `hash-${id}`,
  kind: "prompt",
  method: "POST",
  url: "/api/runs",
  body: { text: id },
  seq: Number(id.replace(/\D/g, "")) || 1,
  createdAt: 1,
  updatedAt: 1,
  expiresAt: 10,
  attempts: 0,
  nextAttemptAt: 1,
  state: "queued",
});

describe("MemoryOutboxStorage", () => {
  it("round-trips, deletes and clears", async () => {
    const storage = new MemoryOutboxStorage();
    await storage.put(item("1"));
    expect(await storage.getAll()).toHaveLength(1);
    expect((await storage.get("1"))?.body).toEqual({ text: "1" });
    await storage.delete("1");
    expect(await storage.get("1")).toBeUndefined();
    await storage.put(item("2"));
    await storage.clear();
    expect(await storage.getAll()).toEqual([]);
  });

  it("isolates callers from stored objects", async () => {
    const storage = new MemoryOutboxStorage();
    const original = item("1");
    await storage.put(original);
    original.state = "failed";
    expect((await storage.get("1"))?.state).toBe("queued");
    const read = (await storage.get("1"))!;
    read.state = "acked";
    expect((await storage.get("1"))?.state).toBe("queued");
  });
});

/* ------------------------------------------------------------------ */
/* Minimal in-memory IndexedDB contract fake (no runtime dependency).  */
/* ------------------------------------------------------------------ */

class FakeRequest<T> {
  result!: T;
  error: Error | null = null;
  onsuccess: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onupgradeneeded: ((event: Event) => void) | null = null;
}

interface StoreState {
  data: Map<string, unknown>;
  keyPath: string;
}

class FakeTransaction {
  oncomplete: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onabort: ((event: Event) => void) | null = null;
  error: Error | null = null;
  private pending = 0;
  readonly store: FakeObjectStore;

  constructor(state: StoreState) {
    this.store = new FakeObjectStore(state, this);
  }

  track<T>(run: () => T): FakeRequest<T> {
    const request = new FakeRequest<T>();
    this.pending += 1;
    queueMicrotask(() => {
      try {
        request.result = run();
        request.onsuccess?.(new Event("success"));
      } catch (error) {
        request.error = error as Error;
        request.onerror?.(new Event("error"));
        this.error = error as Error;
        this.onerror?.(new Event("error"));
      }
      this.pending -= 1;
      if (this.pending === 0) queueMicrotask(() => this.oncomplete?.(new Event("complete")));
    });
    return request;
  }

  objectStore(): FakeObjectStore {
    return this.store;
  }
}

class FakeObjectStore {
  constructor(
    private readonly state: StoreState,
    private readonly transaction: FakeTransaction,
  ) {}

  private op<T>(run: () => T): FakeRequest<T> {
    return this.transaction.track(run);
  }

  getAll(): FakeRequest<unknown[]> {
    return this.op(() =>
      [...this.state.data.values()].map((value) => clone(value)),
    );
  }

  get(key: string): FakeRequest<unknown> {
    return this.op(() => {
      const value = this.state.data.get(key);
      return value === undefined ? undefined : clone(value);
    });
  }

  put(value: Record<string, unknown>): FakeRequest<string> {
    return this.op(() => {
      const key = String(value[this.state.keyPath]);
      this.state.data.set(key, clone(value));
      return key;
    });
  }

  delete(key: string): FakeRequest<undefined> {
    return this.op(() => {
      this.state.data.delete(key);
      return undefined;
    });
  }

  clear(): FakeRequest<undefined> {
    return this.op(() => {
      this.state.data.clear();
      return undefined;
    });
  }
}

class FakeDatabase {
  readonly stores = new Map<string, StoreState>();
  readonly objectStoreNames = { contains: (name: string) => this.stores.has(name) };

  constructor(
    readonly name: string,
    readonly version: number,
  ) {}

  createObjectStore(name: string, options: { keyPath: string }): void {
    if (!this.stores.has(name)) {
      this.stores.set(name, { data: new Map(), keyPath: options.keyPath });
    }
  }

  transaction(name: string): FakeTransaction {
    const state = this.stores.get(name);
    if (!state) throw new Error(`Missing object store: ${name}`);
    return new FakeTransaction(state);
  }

  close(): void {}
}

class FakeIndexedDbFactory {
  readonly databases = new Map<string, FakeDatabase>();

  open(name: string, version = 1): FakeRequest<FakeDatabase> {
    const request = new FakeRequest<FakeDatabase>();
    queueMicrotask(() => {
      let database = this.databases.get(name);
      const created = !database;
      if (!database) {
        database = new FakeDatabase(name, version);
        this.databases.set(name, database);
      }
      request.result = database;
      if (created) request.onupgradeneeded?.(new Event("upgradeneeded"));
      request.onsuccess?.(new Event("success"));
    });
    return request;
  }
}

const fakeFactory = () => new FakeIndexedDbFactory() as unknown as IDBFactory;

/* ------------------------------------------------------------------ */

function storageImplementations(): Array<[string, () => Promise<OutboxStorage>]> {
  return [
    ["in-memory", async () => new MemoryOutboxStorage()],
    [
      "indexeddb (contract fake)",
      async () => {
        const storage = await createIndexedDbStorage(fakeFactory());
        expect(storage).toBeInstanceOf(IndexedDbOutboxStorage);
        return storage!;
      },
    ],
  ];
}

describe.each(storageImplementations())("OutboxStorage contract: %s", (_name, create) => {
  it("round-trips items", async () => {
    const storage = await create();
    await storage.put(item("1"));
    await storage.put(item("2"));
    expect((await storage.get("1"))?.body).toEqual({ text: "1" });
    const all = await storage.getAll();
    expect(all.map((entry) => entry.id).sort()).toEqual(["1", "2"]);
  });

  it("returns undefined for missing ids", async () => {
    expect(await (await create()).get("missing")).toBeUndefined();
  });

  it("overwrites by id", async () => {
    const storage = await create();
    await storage.put(item("1"));
    await storage.put({ ...item("1"), state: "acked" });
    expect(await storage.getAll()).toHaveLength(1);
    expect((await storage.get("1"))?.state).toBe("acked");
  });

  it("deletes and clears", async () => {
    const storage = await create();
    await storage.put(item("1"));
    await storage.delete("1");
    expect(await storage.getAll()).toEqual([]);
    await storage.put(item("2"));
    await storage.clear();
    expect(await storage.getAll()).toEqual([]);
  });

  it("isolates callers from stored objects", async () => {
    const storage = await create();
    const original = item("1");
    await storage.put(original);
    original.state = "failed";
    expect((await storage.get("1"))?.state).toBe("queued");
  });
});

describe("IndexedDB adapter", () => {
  it("opens the named database and store", async () => {
    const factory = new FakeIndexedDbFactory();
    const storage = await createIndexedDbStorage(factory as unknown as IDBFactory);
    expect(storage).toBeInstanceOf(IndexedDbOutboxStorage);
    const database = factory.databases.get(OUTBOX_DB_NAME);
    expect(database).toBeDefined();
    expect(database!.stores.has(OUTBOX_STORE_NAME)).toBe(true);
  });

  it("persists across adapter instances sharing one factory", async () => {
    const factory = fakeFactory();
    const first = await createIndexedDbStorage(factory);
    await first!.put(item("7"));
    const second = await createIndexedDbStorage(factory);
    expect((await second!.get("7"))?.body).toEqual({ text: "7" });
  });

  it("returns null when IndexedDB is not available", async () => {
    expect(await createIndexedDbStorage(null)).toBeNull();
  });

  it("falls back to memory without a platform IndexedDB", async () => {
    expect(await createDefaultOutboxStorage()).toBeInstanceOf(MemoryOutboxStorage);
  });
});
