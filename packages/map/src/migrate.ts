/**
 * Map format migrations.
 *
 * Both codecs (binary .fmap and JSON) first parse the file into a `RawMap` using the layout
 * of the version it declares, then run `migrateRaw`, which applies `MIGRATIONS[v]` for every
 * v from the file's version up to MAP_FORMAT_VERSION - 1. Each migration converts a raw map
 * of version v into version v + 1 and must be pure and deterministic (migrated maps are
 * hashed for replays).
 *
 * To make a breaking change to types.ts:
 *   1. bump MAP_FORMAT_VERSION;
 *   2. add `MIGRATIONS[old] = (raw) => ...` here (and, if the binary byte layout changed,
 *      teach codec.ts to parse the old layout into a RawMap);
 *   3. add a golden-file test that decodes an old map and checks the migrated result.
 */
import { MAP_FORMAT_VERSION } from "./types.ts";

/** Version-agnostic parsed map: grids decoded, meta/objects still untyped JSON. */
export interface RawMap {
  format: number;
  meta: Record<string, unknown>;
  width: number;
  height: number;
  heights: Uint8Array;
  terrain: Uint8Array;
  flags: Uint8Array;
  objects: unknown[];
}

export type Migration = (raw: RawMap) => RawMap;

/** MIGRATIONS[v] upgrades a version-v map to v + 1. Empty while only v1 exists. */
export const MIGRATIONS: Readonly<Record<number, Migration>> = {};

export class MapFormatError extends Error {
  override name = "MapFormatError";
}

export function migrateRaw(raw: RawMap): RawMap {
  if (!Number.isInteger(raw.format) || raw.format < 1) {
    throw new MapFormatError(`unknown map format version ${raw.format}`);
  }
  if (raw.format > MAP_FORMAT_VERSION) {
    throw new MapFormatError(
      `map format ${raw.format} is newer than this build supports (${MAP_FORMAT_VERSION}); update the game`,
    );
  }
  let cur = raw;
  while (cur.format < MAP_FORMAT_VERSION) {
    const step = MIGRATIONS[cur.format];
    if (!step) throw new MapFormatError(`no migration from map format ${cur.format}`);
    const next = step(cur);
    if (next.format !== cur.format + 1) {
      throw new MapFormatError(`migration from ${cur.format} produced format ${next.format}`);
    }
    cur = next;
  }
  return cur;
}
