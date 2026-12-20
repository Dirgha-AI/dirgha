/**
 * Storage adapters for the outbox.
 *
 * `OutboxStorage` is the only persistence contract the queue knows about:
 * tests inject `MemoryOutboxStorage`, the app gets IndexedDB when the platform
 * has it and falls back to memory otherwise. No runtime dependency is added.
 */

import type { OutboxItem } from "./types";

export interface OutboxStorage {
  getAll(): Promise<OutboxItem[]>;
  get(id: string): Promise<OutboxItem | undefined>;
  put(item: OutboxItem): Promise<void>;
  delete(id: string): Promise<void>;
  clear(): Promise<void>;
}

function cloneItem(item: OutboxItem): OutboxItem {
  const structured = (globalThis as { structuredClone?: <T>(value: T) => T }).structuredClone;
  if (typeof structured === "function") return structured(item);
  return JSON.parse(JSON.stringify(item)) as OutboxItem;
}

/** In-process adapter used by tests and by platforms without IndexedDB. */
export class MemoryOutboxStorage implements OutboxStorage {
  private readonly items = new Map<string, OutboxItem>();

  async getAll(): Promise<OutboxItem[]> {
    return [...this.items.values()].map(cloneItem);
  }

  async get(id: string): Promise<OutboxItem | undefined> {
    const item = this.items.get(id);
    return item ? cloneItem(item) : undefined;
  }

  async put(item: OutboxItem): Promise<void> {
    this.items.set(item.id, cloneItem(item));
  }

  async delete(id: string): Promise<void> {
    this.items.delete(id);
  }

  async clear(): Promise<void> {
    this.items.clear();
  }
}

export const OUTBOX_DB_NAME = "dirgha-outbox";
export const OUTBOX_DB_VERSION = 1;
export const OUTBOX_STORE_NAME = "items";

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(OUTBOX_DB_NAME, OUTBOX_DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(OUTBOX_STORE_NAME)) {
        database.createObjectStore(OUTBOX_STORE_NAME, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open the outbox database"));
  });
}

/** IndexedDB-backed adapter; one object store keyed by item id. */
export class IndexedDbOutboxStorage implements OutboxStorage {
  private constructor(private readonly database: IDBDatabase) {}

  static async open(factory: IDBFactory): Promise<IndexedDbOutboxStorage> {
    return new IndexedDbOutboxStorage(await openDatabase(factory));
  }

  private store(mode: IDBTransactionMode): IDBObjectStore {
    return this.database.transaction(OUTBOX_STORE_NAME, mode).objectStore(OUTBOX_STORE_NAME);
  }

  private async write(action: (store: IDBObjectStore) => void): Promise<void> {
    const transaction = this.database.transaction(OUTBOX_STORE_NAME, "readwrite");
    const done = transactionDone(transaction);
    action(transaction.objectStore(OUTBOX_STORE_NAME));
    await done;
  }

  async getAll(): Promise<OutboxItem[]> {
    const items = await requestResult(this.store("readonly").getAll());
    return items as OutboxItem[];
  }

  async get(id: string): Promise<OutboxItem | undefined> {
    const item = await requestResult(this.store("readonly").get(id));
    return item as OutboxItem | undefined;
  }

  async put(item: OutboxItem): Promise<void> {
    await this.write((store) => {
      store.put(item);
    });
  }

  async delete(id: string): Promise<void> {
    await this.write((store) => {
      store.delete(id);
    });
  }

  async clear(): Promise<void> {
    await this.write((store) => {
      store.clear();
    });
  }

  close(): void {
    this.database.close();
  }
}

/**
 * IndexedDB storage when the platform exposes it. Pass `null` explicitly to
 * force the "not available" branch in tests.
 */
export async function createIndexedDbStorage(
  factory?: IDBFactory | null,
): Promise<OutboxStorage | null> {
  const resolved =
    factory === undefined
      ? typeof indexedDB === "undefined"
        ? null
        : indexedDB
      : factory;
  if (!resolved) return null;
  return IndexedDbOutboxStorage.open(resolved);
}

/** IndexedDB when available, in-memory otherwise. */
export async function createDefaultOutboxStorage(): Promise<OutboxStorage> {
  return (await createIndexedDbStorage()) ?? new MemoryOutboxStorage();
}
