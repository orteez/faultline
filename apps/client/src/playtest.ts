/**
 * Reads a map handed over by the Map Builder's Playtest button (contract: apps/editor/src/io/playtest.ts).
 * Prefer storage (same origin); fall back to a postMessage handshake with window.opener (dev: editor :5174,
 * client :5173). Lazy-loaded only when the URL has ?map=playtest, so the boot shell stays small.
 */
import { type Biome, encodeMap, mapFromJSON, mapHash, type SimMapShape, toSimMap } from "@faultline/map";

export const PLAYTEST_KEY = "faultline:playtest-map";
const PLAYTEST_READY = "faultline:playtest-ready";
const HANDSHAKE_TIMEOUT_MS = 5000;

function fromStorage(): string | null {
  try {
    const s = sessionStorage.getItem(PLAYTEST_KEY) ?? localStorage.getItem(PLAYTEST_KEY);
    localStorage.removeItem(PLAYTEST_KEY);
    return s;
  } catch {
    return null;
  }
}

function fromOpener(): Promise<string | null> {
  const opener = window.opener as Window | null;
  if (!opener) return Promise.resolve(null);
  return new Promise((resolve) => {
    const done = (v: string | null): void => {
      window.removeEventListener("message", onMsg);
      clearTimeout(timer);
      resolve(v);
    };
    const onMsg = (e: MessageEvent): void => {
      const d = e.data as { type?: string; json?: string } | null;
      if (e.source === opener && d?.type === PLAYTEST_KEY && typeof d.json === "string") done(d.json);
    };
    const timer = setTimeout(() => done(null), HANDSHAKE_TIMEOUT_MS);
    window.addEventListener("message", onMsg);
    opener.postMessage({ type: PLAYTEST_READY }, "*");
  });
}

/** Returns the playtest map, or null when none was handed over. Throws if the JSON is not a valid map. */
export async function readPlaytestMap(): Promise<{
  id: string;
  players: number;
  map: SimMapShape;
  hash: number;
  mapBiome: Biome;
  /** FMAP bytes, for replays: this map does not ship with the game. */
  bytes: Uint8Array;
} | null> {
  const json = fromStorage() ?? (await fromOpener());
  if (!json) return null;
  const m = mapFromJSON(json);
  return {
    id: m.meta.id,
    players: m.meta.players,
    map: toSimMap(m),
    hash: mapHash(m),
    mapBiome: m.meta.biome,
    bytes: encodeMap(m),
  };
}
