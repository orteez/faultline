/**
 * Client side of match setup (ADR-0026). The mapping itself is `simConfigFromDescriptor` in @faultline/protocol;
 * this checks what that leaves to the caller, and proposes descriptors for local play and development relays.
 */
import { CONTENT_VERSION } from "@faultline/content";
import {
  DESCRIPTOR_ID_PATTERN,
  type MatchDescriptor,
  type MatchMode,
  PROCEDURAL_MAP_ID,
  PROTOCOL_VERSION,
  simConfigFromDescriptor,
} from "@faultline/protocol";
import { SIM_VERSION, type SimConfig, type SimMap } from "@faultline/sim";

export interface LoadedMap {
  id: string;
  /** FNV-1a 32 of the FMAP bytes the map was decoded from. */
  hash: number;
  map: SimMap;
  /** The FMAP's `meta.biome`. */
  mapBiome: string;
}

/** The config to build the sim from. Throws rather than start a match that would not match the others'. */
export function matchConfig(descriptor: MatchDescriptor, map: LoadedMap | null): SimConfig {
  if (descriptor.versions.sim !== SIM_VERSION || descriptor.versions.content !== CONTENT_VERSION) {
    throw new Error("This match was made with a different game version — refresh to update.");
  }
  if (descriptor.map.id === PROCEDURAL_MAP_ID) return simConfigFromDescriptor(descriptor, null) as SimConfig;
  if (!map || map.id !== descriptor.map.id) throw new Error(`Map "${descriptor.map.id}" is not available.`);
  if (map.hash !== descriptor.map.hash) {
    throw new Error(`Map "${descriptor.map.id}" differs from the match's copy — refresh to update.`);
  }
  return simConfigFromDescriptor(descriptor, { sim: map.map, biome: map.mapBiome }) as SimConfig;
}

/** Makes any string usable as a descriptor id. */
export function descriptorId(value: string): string {
  if (DESCRIPTOR_ID_PATTERN.test(value)) return value;
  return value.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 64) || "local";
}

export interface ProposedDescriptorOptions {
  matchId: string;
  seed: number;
  map: { id: string; hash: number };
  slots: readonly { leader: string; team: number }[];
  coop?: boolean;
  disasters: MatchDescriptor["rules"]["disasters"];
  /** Fog of war. Default off. */
  fog?: boolean;
  /** Bot name for every slot after the first. */
  bot?: string;
}

/**
 * The descriptor the client proposes itself: for a local match, and as `hello.descriptor` for an unverified
 * development relay. `teams` must be split evenly for 2, 4 and 6 slots.
 */
export function proposeDescriptor(opts: ProposedDescriptorOptions): MatchDescriptor {
  const sized: Partial<Record<number, MatchMode>> = { 2: "1v1", 4: "2v2", 6: "3v3" };
  const mode = (opts.coop ? undefined : sized[opts.slots.length]) ?? "coop";
  return {
    v: 1,
    matchId: descriptorId(opts.matchId),
    versions: { sim: SIM_VERSION, protocol: PROTOCOL_VERSION, content: CONTENT_VERSION },
    seed: opts.seed >>> 0,
    mode,
    map: { id: descriptorId(opts.map.id), hash: opts.map.hash >>> 0 },
    slots: opts.slots.map((s, i) => ({
      slot: i,
      team: s.team,
      leader: s.leader,
      ...(i > 0 && opts.bot
        ? { controller: "bot" as const, bot: descriptorId(opts.bot) }
        : { controller: "human" as const }),
    })),
    rules: { disasters: opts.disasters, startingSupply: 600, allowUnitlessTerraform: true, fog: opts.fog === true },
  };
}
