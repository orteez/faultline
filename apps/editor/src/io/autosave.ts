/**
 * Crash-safe autosave to IndexedDB. The editor writes the encoded map every 10 s while there are
 * changes newer than the last autosave; a record with `dirty: true` at startup means the last session
 * ended with unsaved work → the editor offers to restore it.
 */
const DB = "faultline-editor";
const STORE = "autosave";
const KEY = "current";

export interface AutosaveRecord {
  savedAt: number;
  name: string;
  fileName: string | null;
  bytes: Uint8Array; // encodeMap output
  /** True when the autosave holds changes not written to a file. */
  dirty: boolean;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const r = f(t.objectStore(STORE));
      t.oncomplete = () => resolve(r.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

export function available(): boolean {
  return typeof indexedDB !== "undefined";
}

export async function writeAutosave(r: AutosaveRecord): Promise<void> {
  if (!available()) return;
  await tx("readwrite", (s) => s.put(r, KEY));
}

export async function readAutosave(): Promise<AutosaveRecord | null> {
  if (!available()) return null;
  try {
    return ((await tx("readonly", (s) => s.get(KEY))) as AutosaveRecord | undefined) ?? null;
  } catch {
    return null;
  }
}

/** Marks the autosave as clean (after an explicit save) without rewriting the bytes. */
export async function markClean(): Promise<void> {
  const r = await readAutosave();
  if (r?.dirty) await writeAutosave({ ...r, dirty: false });
}
