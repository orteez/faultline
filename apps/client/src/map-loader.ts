/**
 * Lazy-loaded starter map fetcher & decoder for `apps/client`.
 * Converts `@faultline/map` biome ids to `@faultline/art-tokens` `BiomeId`.
 */
import type { BiomeId } from "@faultline/art-tokens";
import { type Biome, decodeMap, type SimMapShape, toSimMap } from "@faultline/map";
import { fnv1aBytes } from "@faultline/sim";

export interface LoadedClientMap {
  id: string;
  name: string;
  biome: BiomeId;
  players: number;
  map: SimMapShape;
  /** The FMAP's `meta.biome` (`biome` above is the art-token id). */
  mapBiome: Biome;
  /** FNV-1a 32 of the FMAP bytes (MatchDescriptor `map.hash`). */
  hash: number;
}

export function mapBiomeToArtBiome(biome: Biome): BiomeId {
  switch (biome) {
    case "canyon":
      return "canyon";
    case "crystal-marsh":
      return "marsh";
    case "snow-ridge":
      return "snow";
    case "overgrown-city":
      return "ruins";
  }
}

export const STARTER_MAP_IDS = ["sunlit-canyon", "crystal-marsh", "snow-ridge", "overgrown-city"] as const;

/** Decodes FMAP bytes, shipped or embedded in a replay. */
export function decodeClientMap(bytes: Uint8Array): LoadedClientMap {
  const decoded = decodeMap(bytes);
  return {
    id: decoded.meta.id,
    name: decoded.meta.name,
    biome: mapBiomeToArtBiome(decoded.meta.biome),
    players: decoded.meta.players,
    map: toSimMap(decoded),
    mapBiome: decoded.meta.biome,
    hash: fnv1aBytes(bytes),
  };
}

export async function loadStarterMap(id: string): Promise<LoadedClientMap | null> {
  if (!STARTER_MAP_IDS.includes(id as (typeof STARTER_MAP_IDS)[number])) return null;
  try {
    const res = await fetch(`./maps/${id}.fmap`);
    if (!res.ok) return null;
    return decodeClientMap(new Uint8Array(await res.arrayBuffer()));
  } catch (err) {
    console.warn(`[map-loader] failed to load starter map "${id}"`, err);
    return null;
  }
}
