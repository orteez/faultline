/**
 * MatchDescriptor → SimConfig (ADR-0026). `simConfigFromDescriptor` is the only way the client builds a simulation
 * for online play, spectating and local matches. Replays still carry their own config until ADR-0027 lands.
 */
import { CONTENT_VERSION } from "@faultline/content";
import { DESCRIPTOR_ID_PATTERN, type MatchDescriptor, type MatchMode, PROTOCOL_VERSION } from "@faultline/protocol";
import { SIM_VERSION, type SimConfig, type SimMap } from "@faultline/sim";

/** The map id of a seed-generated map (hash 0: there are no bytes). */
export const PROCEDURAL_MAP_ID = "procedural";
const PROCEDURAL_SIZE = 128;

export interface DescriptorMap {
  id: string;
  /** FNV-1a 32 of the FMAP bytes the map was decoded from. */
  hash: number;
  map: SimMap;
  /** Biome name for disaster filtering. */
  biome?: string;
}

export function simConfigFromDescriptor(descriptor: MatchDescriptor, map: DescriptorMap | null): SimConfig {
  if (descriptor.versions.sim !== SIM_VERSION || descriptor.versions.content !== CONTENT_VERSION) {
    throw new Error("This match was made with a different game version — refresh to update.");
  }
  const procedural = descriptor.map.id === PROCEDURAL_MAP_ID && descriptor.map.hash === 0;
  if (!procedural) {
    if (!map || map.id !== descriptor.map.id) throw new Error(`Map "${descriptor.map.id}" is not available.`);
    if (map.hash !== descriptor.map.hash) {
      throw new Error(`Map "${descriptor.map.id}" differs from the match's copy — refresh to update.`);
    }
  }
  const authored = procedural ? null : map;
  const config: SimConfig = {
    seed: descriptor.seed,
    width: authored?.map.width ?? PROCEDURAL_SIZE,
    height: authored?.map.height ?? PROCEDURAL_SIZE,
    players: descriptor.slots.map((s) => ({ leader: s.leader, team: s.team })),
    mode: descriptor.mode,
    startingSupply: descriptor.rules.startingSupply,
    allowUnitlessTerraform: descriptor.rules.allowUnitlessTerraform,
    disasters: descriptor.rules.disasters,
  };
  if (authored) {
    config.map = authored.map;
    if (authored.biome !== undefined) config.biome = authored.biome;
  }
  return config;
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
    rules: { disasters: opts.disasters, startingSupply: 600, allowUnitlessTerraform: true },
  };
}
