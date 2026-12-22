import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_LOCAL_REPLAYS,
  REPLAY_DB_NAME,
  REPLAY_STORE_NAME,
  ReplayStore,
  type StoredReplayRecord,
} from "../src/replay/replay-store.ts";

function makeRecord(index: number, overrides: Partial<StoredReplayRecord> = {}): StoredReplayRecord {
  const json = JSON.stringify({ seed: index, ticks: index * 20 });
  return {
    id: `replay-${index}`,
    name: `Match ${index}`,
    savedAtMs: 1_000_000 + index * 1000,
    mapId: `map-${index % 3}`,
    mode: index % 2 === 0 ? "1v1" : "2v2",
    ticks: index * 20,
    seed: index,
    bytes: json.length,
    data: new TextEncoder().encode(json),
    ...overrides,
  };
}

const originalIndexedDB = globalThis.indexedDB;

afterEach(() => {
  Object.defineProperty(globalThis, "indexedDB", {
    value: originalIndexedDB,
    configurable: true,
    writable: true,
  });
});

describe("ReplayStore (memory mode)", () => {
  it("exports MAX_LOCAL_REPLAYS = 20", () => {
    expect(MAX_LOCAL_REPLAYS).toBe(20);
  });

  it("evicts oldest entries by savedAtMs when saving 25 replays (retaining 20 newest)", async () => {
    const store = new ReplayStore({ forceMemory: true });
    for (let i = 1; i <= 25; i++) {
      await store.save(makeRecord(i));
    }

    const list = await store.list();
    expect(list).toHaveLength(20);
    // Newest first: 25 down to 6.
    expect(list.map((m) => m.id)).toEqual(Array.from({ length: 20 }, (_, i) => `replay-${25 - i}`));

    for (let i = 1; i <= 5; i++) {
      expect(await store.get(`replay-${i}`)).toBeNull();
    }
    const newest = await store.get("replay-25");
    expect(newest?.id).toBe("replay-25");
    expect(new TextDecoder().decode(newest?.data)).toContain('"seed":25');
  });

  it("respects custom maxEntries and evicts strictly by savedAtMs regardless of save order", async () => {
    const store = new ReplayStore({ forceMemory: true, maxEntries: 3 });
    await store.save(makeRecord(1, { id: "mid", savedAtMs: 200 }));
    await store.save(makeRecord(2, { id: "newest", savedAtMs: 300 }));
    await store.save(makeRecord(3, { id: "oldest", savedAtMs: 100 }));
    await store.save(makeRecord(4, { id: "newer", savedAtMs: 250 }));

    const list = await store.list();
    expect(list.map((m) => m.id)).toEqual(["newest", "newer", "mid"]);
    expect(await store.get("oldest")).toBeNull();
  });

  it("omits file data from list() metadata and clones stored records", async () => {
    const store = new ReplayStore({ forceMemory: true });
    const rec = makeRecord(7);
    await store.save(rec);
    rec.name = "mutated-outside";
    rec.data?.fill(0);

    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual({
      id: "replay-7",
      name: "Match 7",
      savedAtMs: rec.savedAtMs,
      mapId: "map-1",
      mode: "2v2",
      ticks: 140,
      seed: 7,
      bytes: list[0]?.bytes,
    });
    expect("data" in (list[0] as unknown as Record<string, unknown>)).toBe(false);

    const fetched = await store.get("replay-7");
    expect(fetched?.name).toBe("Match 7");
    expect(new TextDecoder().decode(fetched?.data)).toBe(JSON.stringify({ seed: 7, ticks: 140 }));
    if (fetched) {
      fetched.name = "mutated-after-get";
    }
    expect((await store.get("replay-7"))?.name).toBe("Match 7");
  });

  it("supports get, delete, overwrite, and clear", async () => {
    const store = new ReplayStore({ forceMemory: true });
    await store.save(makeRecord(1));
    await store.save(makeRecord(2));

    // Overwrite updates timestamp and payload without duplicating entry.
    await store.save(makeRecord(1, { name: "Updated 1", savedAtMs: 9_999_999 }));
    let list = await store.list();
    expect(list.map((m) => m.id)).toEqual(["replay-1", "replay-2"]);
    expect((await store.get("replay-1"))?.name).toBe("Updated 1");

    await store.delete("replay-1");
    expect(await store.get("replay-1")).toBeNull();
    list = await store.list();
    expect(list.map((m) => m.id)).toEqual(["replay-2"]);

    // Deleting missing id is a no-op.
    await store.delete("missing");
    expect(await store.list()).toHaveLength(1);

    await store.clear();
    expect(await store.list()).toEqual([]);
    expect(await store.get("replay-2")).toBeNull();
  });

  it("falls back seamlessly to memory when indexedDB throws or fails to open", async () => {
    Object.defineProperty(globalThis, "indexedDB", {
      value: {
        open: () => {
          throw new Error("SecurityError: IndexedDB disabled");
        },
      },
      configurable: true,
      writable: true,
    });

    const store = new ReplayStore();
    await store.save(makeRecord(10));
    expect((await store.list()).map((m) => m.id)).toEqual(["replay-10"]);
    expect((await store.get("replay-10"))?.seed).toBe(10);
  });

  it("uses IndexedDB db/store names with keyPath 'id' and enforces FIFO eviction", async () => {
    const rows = new Map<string, StoredReplayRecord>();
    let openedName = "";
    let createdStoreName = "";
    let createdKeyPath: unknown;

    const fakeStore = {
      put: (value: StoredReplayRecord) => {
        rows.set(value.id, value);
      },
      get: (id: string) => {
        const req: { result?: StoredReplayRecord; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
          result: rows.get(id),
          onsuccess: null,
          onerror: null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      getAll: () => {
        const req: { result: StoredReplayRecord[]; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
          result: Array.from(rows.values()),
          onsuccess: null,
          onerror: null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      delete: (id: string) => {
        rows.delete(id);
      },
      clear: () => {
        rows.clear();
      },
    };

    const fakeDb = {
      objectStoreNames: { contains: (name: string) => name === createdStoreName },
      createObjectStore: (name: string, opts?: { keyPath?: string }) => {
        createdStoreName = name;
        createdKeyPath = opts?.keyPath;
        return fakeStore;
      },
      transaction: () => {
        const tx: {
          objectStore: () => typeof fakeStore;
          oncomplete: (() => void) | null;
          onerror: (() => void) | null;
          onabort: (() => void) | null;
        } = {
          objectStore: () => fakeStore,
          oncomplete: null,
          onerror: null,
          onabort: null,
        };
        // Complete after queued request microtasks finish.
        setTimeout(() => tx.oncomplete?.(), 0);
        return tx;
      },
      close: () => {},
      onversionchange: null,
    };

    Object.defineProperty(globalThis, "indexedDB", {
      value: {
        open: (name: string) => {
          openedName = name;
          const req: {
            result: typeof fakeDb;
            onupgradeneeded: (() => void) | null;
            onsuccess: (() => void) | null;
            onerror: (() => void) | null;
            onblocked: (() => void) | null;
          } = {
            result: fakeDb,
            onupgradeneeded: null,
            onsuccess: null,
            onerror: null,
            onblocked: null,
          };
          queueMicrotask(() => {
            req.onupgradeneeded?.();
            req.onsuccess?.();
          });
          return req;
        },
      },
      configurable: true,
      writable: true,
    });

    const store = new ReplayStore();
    for (let i = 1; i <= 25; i++) {
      await store.save(makeRecord(i));
    }

    expect(openedName).toBe(REPLAY_DB_NAME);
    expect(createdStoreName).toBe(REPLAY_STORE_NAME);
    expect(createdKeyPath).toBe("id");

    const list = await store.list();
    expect(list).toHaveLength(20);
    expect(list[0]?.id).toBe("replay-25");
    expect(list[19]?.id).toBe("replay-6");
    expect("data" in (list[0] as unknown as Record<string, unknown>)).toBe(false);
    expect(new TextDecoder().decode((await store.get("replay-6"))?.data)).toContain('"seed":6');
    expect(await store.get("replay-5")).toBeNull();

    await store.delete("replay-25");
    expect(await store.get("replay-25")).toBeNull();
    await store.clear();
    expect(await store.list()).toEqual([]);
  });
});
