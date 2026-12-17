import {
  type FaultlineMap,
  MAP_CHUNK,
  MAP_FORMAT_VERSION,
  MAP_MAX_SIZE,
  MAP_MIN_SIZE,
  type MapMeta,
  type MapObject,
  TerrainType,
} from "./types.ts";

/** Height new maps start at: leaves room both to dig (down to 0) and to build (up to 7). */
export const DEFAULT_HEIGHT = 2;

/** True if `n` is a legal map edge length (multiple of MAP_CHUNK within [MAP_MIN_SIZE, MAP_MAX_SIZE]). */
export function isValidMapSize(n: number): boolean {
  return Number.isInteger(n) && n >= MAP_MIN_SIZE && n <= MAP_MAX_SIZE && n % MAP_CHUNK === 0;
}

/** Creates a flat grass map at DEFAULT_HEIGHT with no objects. Throws RangeError on an illegal size. */
export function createMap(meta: MapMeta, width: number, height: number): FaultlineMap {
  if (!isValidMapSize(width) || !isValidMapSize(height)) {
    throw new RangeError(
      `map size ${width}x${height} invalid: edges must be multiples of ${MAP_CHUNK} in [${MAP_MIN_SIZE}, ${MAP_MAX_SIZE}]`,
    );
  }
  const n = width * height;
  return {
    format: MAP_FORMAT_VERSION,
    meta: cloneMeta(meta),
    width,
    height,
    heights: new Uint8Array(n).fill(DEFAULT_HEIGHT),
    terrain: new Uint8Array(n).fill(TerrainType.Grass),
    flags: new Uint8Array(n),
    objects: [],
  };
}

export function cloneMeta(meta: MapMeta): MapMeta {
  return { ...meta, disasterPool: [...meta.disasterPool], tags: [...meta.tags] };
}

export function cloneObject(o: MapObject): MapObject {
  const c = { ...o, pos: { x: o.pos.x, y: o.pos.y } } as MapObject;
  if (c.kind === "disasterZone" && o.kind === "disasterZone") c.disasters = [...o.disasters];
  return c;
}

/** Deep copy (grids, meta and objects are all independent of the source). */
export function cloneMap(m: FaultlineMap): FaultlineMap {
  return {
    format: m.format,
    meta: cloneMeta(m.meta),
    width: m.width,
    height: m.height,
    heights: m.heights.slice(),
    terrain: m.terrain.slice(),
    flags: m.flags.slice(),
    objects: m.objects.map(cloneObject),
  };
}
