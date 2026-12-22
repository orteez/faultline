/**
 * Local browser replay history backed by IndexedDB with automatic FIFO eviction.
 * Seamlessly falls back to an in-memory Map when IndexedDB is unavailable or fails.
 */

export const MAX_LOCAL_REPLAYS = 20;
export const REPLAY_DB_NAME = "faultline-replays";
export const REPLAY_STORE_NAME = "replays";
const REPLAY_DB_VERSION = 1;

export interface StoredReplayMeta {
  id: string;
  name: string;
  savedAtMs: number;
  mapId: string;
  mode: string;
  ticks: number;
  seed: number;
  bytes: number;
}

export interface StoredReplayRecord extends StoredReplayMeta {
  /** The gzipped FLR2 file. Absent on JSON replays saved by older versions, which cannot be played. */
  data?: Uint8Array;
  json?: string;
}

export const UNSUPPORTED_REPLAY_LABEL = "[Unsupported old format]";

export interface ReplayStoreOptions {
  maxEntries?: number;
  forceMemory?: boolean;
}

function toMeta(record: StoredReplayRecord): StoredReplayMeta {
  return {
    id: record.id,
    name: record.name,
    savedAtMs: record.savedAtMs,
    mapId: record.mapId,
    mode: record.mode,
    ticks: record.ticks,
    seed: record.seed,
    bytes: record.bytes,
  };
}

function cloneRecord(record: StoredReplayRecord): StoredReplayRecord {
  return {
    ...toMeta(record),
    ...(record.data ? { data: record.data.slice() } : {}),
    ...(record.json !== undefined ? { json: record.json } : {}),
  };
}

/** `list()` entry: old records stay visible, labelled. */
function toListing(record: StoredReplayRecord): StoredReplayMeta {
  const meta = toMeta(record);
  return record.data ? meta : { ...meta, name: `${UNSUPPORTED_REPLAY_LABEL} ${meta.name}` };
}

function sortNewestFirst(items: readonly StoredReplayMeta[]): StoredReplayMeta[] {
  return items.slice().sort((a, b) => b.savedAtMs - a.savedAtMs);
}

function selectEvictionIds(items: readonly StoredReplayMeta[], maxEntries: number): string[] {
  if (items.length <= maxEntries) return [];
  const oldestFirst = items.slice().sort((a, b) => a.savedAtMs - b.savedAtMs);
  const removeCount = oldestFirst.length - Math.max(0, maxEntries);
  return oldestFirst.slice(0, removeCount).map((item) => item.id);
}

function waitForRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function waitForTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export class ReplayStore {
  private readonly maxEntries: number;
  private readonly memory = new Map<string, StoredReplayRecord>();
  private useMemory: boolean;
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  constructor(opts: ReplayStoreOptions = {}) {
    const rawMax = opts.maxEntries ?? MAX_LOCAL_REPLAYS;
    this.maxEntries = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : MAX_LOCAL_REPLAYS;
    this.useMemory = Boolean(opts.forceMemory) || typeof globalThis.indexedDB === "undefined" || !globalThis.indexedDB;
  }

  private switchToMemory(): null {
    this.useMemory = true;
    this.dbPromise = null;
    return null;
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (this.useMemory) {
      return Promise.resolve(null);
    }
    if (this.dbPromise) {
      return this.dbPromise;
    }
    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const request = globalThis.indexedDB.open(REPLAY_DB_NAME, REPLAY_DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(REPLAY_STORE_NAME)) {
            db.createObjectStore(REPLAY_STORE_NAME, { keyPath: "id" });
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            db.close();
            this.dbPromise = null;
          };
          resolve(db);
        };
        request.onerror = () => resolve(this.switchToMemory());
        request.onblocked = () => resolve(this.switchToMemory());
      } catch {
        resolve(this.switchToMemory());
      }
    });
    return this.dbPromise;
  }

  private saveInMemory(record: StoredReplayRecord): void {
    // Delete first so overwriting preserves insertion order as recency for equal timestamps.
    this.memory.delete(record.id);
    if (this.maxEntries <= 0) {
      this.memory.clear();
      return;
    }
    this.memory.set(record.id, cloneRecord(record));
    const evictIds = selectEvictionIds(Array.from(this.memory.values(), toMeta), this.maxEntries);
    for (const id of evictIds) {
      this.memory.delete(id);
    }
  }

  async save(record: StoredReplayRecord): Promise<void> {
    const db = await this.openDb();
    if (!db) {
      this.saveInMemory(record);
      return;
    }
    try {
      const tx = db.transaction(REPLAY_STORE_NAME, "readwrite");
      const store = tx.objectStore(REPLAY_STORE_NAME);
      const done = waitForTransaction(tx);
      if (this.maxEntries <= 0) {
        store.clear();
        await done;
        return;
      }
      store.put(cloneRecord(record));
      const getAllReq = store.getAll() as IDBRequest<StoredReplayRecord[]>;
      getAllReq.onsuccess = () => {
        const all = getAllReq.result ?? [];
        const evictIds = selectEvictionIds(all.map(toMeta), this.maxEntries);
        for (const id of evictIds) {
          store.delete(id);
        }
      };
      await done;
    } catch {
      this.switchToMemory();
      this.saveInMemory(record);
    }
  }

  async list(): Promise<StoredReplayMeta[]> {
    const db = await this.openDb();
    if (!db) {
      return sortNewestFirst(Array.from(this.memory.values(), toListing));
    }
    try {
      const tx = db.transaction(REPLAY_STORE_NAME, "readonly");
      const store = tx.objectStore(REPLAY_STORE_NAME);
      const all = (await waitForRequest(store.getAll())) as StoredReplayRecord[];
      return sortNewestFirst(all.map(toListing));
    } catch {
      this.switchToMemory();
      return sortNewestFirst(Array.from(this.memory.values(), toListing));
    }
  }

  async get(id: string): Promise<StoredReplayRecord | null> {
    const db = await this.openDb();
    if (!db) {
      const found = this.memory.get(id);
      return found ? cloneRecord(found) : null;
    }
    try {
      const tx = db.transaction(REPLAY_STORE_NAME, "readonly");
      const store = tx.objectStore(REPLAY_STORE_NAME);
      const found = (await waitForRequest(store.get(id))) as StoredReplayRecord | undefined;
      return found ? cloneRecord(found) : null;
    } catch {
      this.switchToMemory();
      const found = this.memory.get(id);
      return found ? cloneRecord(found) : null;
    }
  }

  async delete(id: string): Promise<void> {
    const db = await this.openDb();
    if (!db) {
      this.memory.delete(id);
      return;
    }
    try {
      const tx = db.transaction(REPLAY_STORE_NAME, "readwrite");
      const store = tx.objectStore(REPLAY_STORE_NAME);
      const done = waitForTransaction(tx);
      store.delete(id);
      await done;
    } catch {
      this.switchToMemory();
      this.memory.delete(id);
    }
  }

  async clear(): Promise<void> {
    const db = await this.openDb();
    if (!db) {
      this.memory.clear();
      return;
    }
    try {
      const tx = db.transaction(REPLAY_STORE_NAME, "readwrite");
      const store = tx.objectStore(REPLAY_STORE_NAME);
      const done = waitForTransaction(tx);
      store.clear();
      await done;
    } catch {
      this.switchToMemory();
      this.memory.clear();
    }
  }
}
