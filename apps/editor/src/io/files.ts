/**
 * Open / save .fmap (binary) and .json (human-diffable) map files.
 * Uses the File System Access API when available (Save writes back to the same file), else
 * <input type=file> upload and <a download> fallbacks.
 */
import { decodeMap, encodeMap, type FaultlineMap, mapFromJSON, mapToJSON } from "@faultline/map";

/** Minimal typings for the File System Access API (not in lib.dom for all browsers). */
export interface FsFileHandle {
  name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: BlobPart): Promise<void>; close(): Promise<void> }>;
}
interface PickerType {
  description: string;
  accept: Record<string, string[]>;
}
interface FsWindow {
  showOpenFilePicker?: (o: { types?: PickerType[]; multiple?: boolean }) => Promise<FsFileHandle[]>;
  showSaveFilePicker?: (o: { suggestedName?: string; types?: PickerType[] }) => Promise<FsFileHandle>;
}

const TYPES: PickerType[] = [
  { description: "Faultline map", accept: { "application/octet-stream": [".fmap"] } },
  { description: "Faultline map (JSON)", accept: { "application/json": [".json"] } },
];

export type MapFormat = "fmap" | "json";

export function formatOf(name: string): MapFormat {
  return name.toLowerCase().endsWith(".json") ? "json" : "fmap";
}

export function hasFsAccess(): boolean {
  return typeof (window as unknown as FsWindow).showOpenFilePicker === "function";
}

/** Parses map bytes by extension, sniffing the "FMAP" magic / "{" as a fallback. */
export function parseMapBytes(name: string, bytes: Uint8Array): FaultlineMap {
  const isMagic = bytes[0] === 0x46 && bytes[1] === 0x4d && bytes[2] === 0x41 && bytes[3] === 0x50; // FMAP
  const looksJson = bytes[0] === 0x7b || (bytes[0] === 0xef && bytes[3] === 0x7b);
  if (isMagic || (!looksJson && formatOf(name) === "fmap")) return decodeMap(bytes);
  return mapFromJSON(new TextDecoder().decode(bytes));
}

export function serialize(m: FaultlineMap, fmt: MapFormat): Uint8Array {
  return fmt === "json" ? new TextEncoder().encode(mapToJSON(m)) : encodeMap(m);
}

export interface OpenedFile {
  name: string;
  bytes: Uint8Array;
  handle: FsFileHandle | null;
}

export async function openFile(): Promise<OpenedFile | null> {
  const w = window as unknown as FsWindow;
  if (w.showOpenFilePicker) {
    try {
      const [handle] = await w.showOpenFilePicker({ types: TYPES, multiple: false });
      const file = await handle.getFile();
      return { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), handle };
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return null;
      throw e;
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".fmap,.json,application/json";
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return resolve(null);
      resolve({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()), handle: null });
    };
    input.click();
  });
}

export async function readDroppedFile(f: File): Promise<OpenedFile> {
  return { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()), handle: null };
}

/**
 * Saves bytes. With a handle (and no forced picker) writes in place; else asks for a location (FS Access)
 * or downloads. Returns the handle used (null for downloads), or undefined when the user cancelled.
 */
export async function saveBytes(
  bytes: Uint8Array,
  suggestedName: string,
  handle: FsFileHandle | null,
  forcePicker: boolean,
): Promise<{ handle: FsFileHandle | null; name: string } | undefined> {
  const w = window as unknown as FsWindow;
  let h = forcePicker ? null : handle;
  if (!h && w.showSaveFilePicker) {
    try {
      const fmt = formatOf(suggestedName);
      h = await w.showSaveFilePicker({ suggestedName, types: fmt === "json" ? [TYPES[1], TYPES[0]] : TYPES });
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return undefined;
      throw e;
    }
  }
  if (h) {
    const ws = await h.createWritable();
    await ws.write(bytes as BlobPart);
    await ws.close();
    return { handle: h, name: h.name };
  }
  downloadBlob(new Blob([bytes as BlobPart]), suggestedName);
  return { handle: null, name: suggestedName };
}

export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Starter maps served at /maps (repo-root maps/). Accepts several index shapes. */
export interface StarterEntry {
  file: string;
  name: string;
}

export async function listStarterMaps(base = "maps/"): Promise<StarterEntry[]> {
  try {
    const r = await fetch(`${base}index.json`, { cache: "no-cache" });
    if (!r.ok) return [];
    const j: unknown = await r.json();
    const raw: unknown[] = Array.isArray(j)
      ? j
      : ((j as { maps?: unknown[]; files?: unknown[] }).maps ?? (j as { files?: unknown[] }).files ?? []);
    const out: StarterEntry[] = [];
    for (const e of raw) {
      if (typeof e === "string") out.push({ file: e, name: e.replace(/\.(fmap|json)$/, "") });
      else if (e && typeof e === "object") {
        const o = e as Record<string, unknown>;
        const file = String(o.file ?? o.path ?? (o.id ? `${o.id}.fmap` : ""));
        if (file) out.push({ file: file.replace(/^.*\//, ""), name: String(o.name ?? o.id ?? file) });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function fetchStarterMap(e: StarterEntry, base = "maps/"): Promise<FaultlineMap> {
  const r = await fetch(`${base}${encodeURIComponent(e.file)}`);
  if (!r.ok) throw new Error(`${e.file}: HTTP ${r.status}`);
  return parseMapBytes(e.file, new Uint8Array(await r.arrayBuffer()));
}
