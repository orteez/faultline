/**
 * The one mapping from a MatchDescriptor to sim configuration (ADR-0026 §1), for online play,
 * spectating and replays. Structural types only: protocol does not import the sim or the map package.
 */
import { ProtocolError } from "./commands.ts";
import type { MatchDescriptor } from "./descriptor.ts";

/** `map.id` of the generated gray-box map; it has no FMAP bytes. */
export const PROCEDURAL_MAP_ID = "procedural";
export const PROCEDURAL_MAP_SIZE = 128;

export interface DescriptorMap<M> {
  /** `toSimMap(decodeMap(bytes))` from @faultline/map. */
  sim: M;
  /** The map's `meta.biome`; filters dynamic disasters. */
  biome: string;
}

/**
 * Pass `null` for the procedural map. The caller must already have checked that the FMAP bytes hash
 * to `descriptor.map.hash`. There is no fallback: a missing map throws.
 */
export function simConfigFromDescriptor<M extends object>(descriptor: MatchDescriptor, map: DescriptorMap<M> | null) {
  if ((descriptor.map.id === PROCEDURAL_MAP_ID) !== (map === null)) {
    throw new ProtocolError(`descriptor: map "${descriptor.map.id}" ${map ? "takes no FMAP" : "needs its FMAP"}`);
  }
  return {
    seed: descriptor.seed,
    mode: descriptor.mode as string,
    players: descriptor.slots.map((s) => ({ leader: s.leader, team: s.team })),
    startingSupply: descriptor.rules.startingSupply,
    allowUnitlessTerraform: descriptor.rules.allowUnitlessTerraform,
    disasters: descriptor.rules.disasters,
    fog: descriptor.rules.fog,
    ...(map ? { map: map.sim, biome: map.biome } : { width: PROCEDURAL_MAP_SIZE, height: PROCEDURAL_MAP_SIZE }),
  };
}
