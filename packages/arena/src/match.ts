/**
 * runMatch: one deterministic headless match, as fast as the sim allows.
 *
 * Loop per tick: (every `botInterval` ticks, staggered per slot) each bot observes the
 * world and returns Commands; the arena stamps the slot (as the relay would) and enqueues
 * them at tick + inputDelay — the same path as player input. Then sim.step(). No logging,
 * no state hashing unless asked (`hashEvery`), timeline sampled every 20 s.
 */
import { CONTENT_VERSION } from "@faultline/content";
import { mix32, Rng } from "@faultline/fixed";
import type { Command } from "@faultline/protocol";
import {
  DAMAGE_TYPE_NAMES,
  DEFAULT_CONTENT,
  type GameContent,
  type MatchEndReason,
  SIM_VERSION,
  Sim,
  type SimMap,
  TICK_HZ,
} from "@faultline/sim";
import { type BotContext, type BotParams, getBot } from "./bots/index.ts";
import { cachedMap } from "./maps.ts";
import { applyOverrides, type ContentPatch, contentVersionOf } from "./overrides.ts";
import { BotView } from "./view.ts";

export interface PlayerSpec {
  /** Leader id from content (e.g. "terra"). */
  leader: string;
  /** Bot name (see BOTS). */
  bot: string;
  botParams?: BotParams;
  /** Team; default 1v1 → 0/1, even counts → slot % 2. */
  team?: number;
}

export const DISASTER_MODES = ["off", "light", "chaos"] as const;
export type DisasterSetting = (typeof DISASTER_MODES)[number];

/** Rejects unknown modes: the sim would silently read them as "off". */
export function parseDisasters(value: string): DisasterSetting {
  const mode = DISASTER_MODES.find((m) => m === value);
  if (!mode) throw new Error(`unknown disasters mode "${value}" (have ${DISASTER_MODES.join(", ")})`);
  return mode;
}

export interface MatchSpec {
  seed: number;
  /** "procedural" (default) or a path to a .fmap / .json map (load with loadMap first). */
  map?: string;
  players: PlayerSpec[];
  /** Team fog of war (ADR-0033). Default off. */
  fog?: boolean;
  /** Dynamic disasters. Default "off"; the client's local matches default to "light". */
  disasters?: DisasterSetting;
  /** Hard cap; the match is a draw at this tick. Default 18 000 (15 min). */
  maxTicks?: number;
  /** Deep-partial content patch, e.g. { units: { vg_hammer_tank: { hp: 300 } } }. */
  contentOverrides?: ContentPatch;
  /** Include the full command log in the result. */
  recordReplay?: boolean;
  /** Record the state hash every N ticks (0 = only the final hash). */
  hashEvery?: number;
  /** Bots think every N ticks (default 10 = 0.5 s). */
  botInterval?: number;
  /** Command scheduling delay in ticks (default 3, like lockstep). */
  inputDelay?: number;
  /** Procedural map size in cells (default 128). */
  width?: number;
  height?: number;
  /** Timeline sampling period in ticks (default 400 = 20 s). */
  timelineEvery?: number;
  /** Free-form tags echoed into the result (sweeps put parameter values here). */
  tags?: Record<string, unknown>;
}

export interface PlayerResult {
  slot: number;
  team: number;
  leader: string;
  bot: string;
  eliminated: boolean;
  supplyEarned: number;
  supplySpent: number;
  finalSupply: number;
  finalPop: number;
  kills: number;
  unitsBuilt: Record<string, number>;
  unitsLost: Record<string, number>;
  buildingsBuilt: Record<string, number>;
  buildingsLost: Record<string, number>;
  damageByType: Record<string, number>;
  damageByUnit: Record<string, number>;
  damageByPowers: number;
  terraformEdits: number;
  terraformCells: number;
  powersCast: Record<string, number>;
  /** Seconds at which tier 2 / tier 3 were reached (null = never). */
  tierTimes: { t2: number | null; t3: number | null };
  firstPowerSec: number | null;
  controlCaptures: number;
  leaderPoints: number;
}

export interface TimelineSample {
  /** Seconds since match start. */
  t: number;
  players: { supply: number; armyValue: number; pop: number; territory: number }[];
}

export interface Replay {
  simVersion: number;
  contentVersion: number;
  seed: number;
  map: string;
  players: PlayerSpec[];
  contentOverrides?: ContentPatch;
  maxTicks: number;
  width?: number;
  height?: number;
  fog?: boolean;
  /** Absent in replays recorded without disasters. */
  disasters?: DisasterSetting;
  endTick: number;
  turns: { tick: number; commands: Command[] }[];
}

export interface MatchResult {
  seed: number;
  map: string;
  disasters: DisasterSetting;
  players: PlayerSpec[];
  tags?: Record<string, unknown>;
  /** Echo of the spec's content patch (aggregate uses it for patched unit costs). */
  contentOverrides?: ContentPatch;
  /** Position in the batch (set by runBatch). */
  index?: number;
  /** Winning team, or null for a draw. */
  winner: number | null;
  /** Slots on the winning team. */
  winners: number[];
  /** Leaders of the winning slots (convenience for aggregation). */
  winnerLeaders: string[];
  reason: MatchEndReason;
  endTick: number;
  simSeconds: number;
  wallMs: number;
  ticksPerSec: number;
  finalHash: number;
  hashes?: { tick: number; hash: number }[];
  /** First damage between players, seconds (null = no fight). */
  firstFightSec: number | null;
  stats: PlayerResult[];
  timeline: TimelineSample[];
  contentVersion: number;
  simVersion: number;
  replay?: Replay;
}

export const DEFAULT_MAX_TICKS = 18_000;

const contentCache = new Map<string, { content: GameContent; version: number }>();

/** Patched content for a spec (memoised per distinct patch within a process/worker). */
export function contentFor(patch: ContentPatch | undefined): { content: GameContent; version: number } {
  if (!patch || Object.keys(patch).length === 0) return { content: DEFAULT_CONTENT, version: CONTENT_VERSION };
  const key = JSON.stringify(patch);
  let hit = contentCache.get(key);
  if (!hit) {
    const content = applyOverrides(DEFAULT_CONTENT, patch);
    hit = { content, version: contentVersionOf(content) };
    if (contentCache.size > 256) contentCache.clear();
    contentCache.set(key, hit);
  }
  return hit;
}

function resolveMap(spec: MatchSpec): { map?: SimMap; biome?: string } {
  if (!spec.map || spec.map === "procedural") return {};
  const loaded = cachedMap(spec.map);
  // The biome picks which disasters can strike, as it does in the client.
  return { map: loaded.sim, biome: loaded.biome };
}

/** Builds the Sim exactly as runMatch does (used by replays and tests). */
export function createMatchSim(spec: MatchSpec): { sim: Sim; contentVersion: number } {
  const { content, version } = contentFor(spec.contentOverrides);
  const sim = new Sim({
    seed: spec.seed,
    content,
    ...resolveMap(spec),
    disasters: parseDisasters(spec.disasters ?? "off"),
    width: spec.width,
    height: spec.height,
    players: spec.players.map((p) => ({ leader: p.leader, team: p.team })),
    maxTicks: spec.maxTicks ?? DEFAULT_MAX_TICKS,
    allowUnitlessTerraform: false,
    fog: spec.fog,
  });
  return { sim, contentVersion: version };
}

/** Per-slot bot RNG seed: independent of the sim's own streams. */
export function botSeed(seed: number, slot: number): number {
  return mix32((seed ^ Math.imul(slot + 1, 0x9e3779b9)) | 0);
}

function sample(sim: Sim): TimelineSample {
  const e = sim.world.entities;
  const c = sim.content;
  const n = sim.config.players;
  const army = new Array<number>(n).fill(0);
  for (let id = 0; id < e.highWater; id++)
    if (e.alive[id] && e.isUnit(id) && e.owner[id] < n && c.uDamage[e.def[id]] > 0)
      army[e.owner[id]] += c.uCost[e.def[id]];
  const players = [];
  for (let p = 0; p < n; p++) {
    let cps = 0;
    for (let i = 0; i < sim.cpOwner.length; i++) if (sim.cpOwner[i] === sim.players.team[p]) cps++;
    players.push({
      supply: Math.floor(sim.world.supply[p] / 65536),
      armyValue: army[p],
      pop: sim.players.popUsed[p],
      territory: sim.players.hubs[p] + cps,
    });
  }
  return { t: sim.tick / TICK_HZ, players };
}

function record(names: readonly string[], arr: ArrayLike<number>, offset: number, scale = 1): Record<string, number> {
  const out: Record<string, number> = {};
  for (let i = 0; i < names.length; i++) {
    const v = arr[offset + i];
    if (v !== 0) out[names[i]] = scale === 1 ? v : Math.round((v / scale) * 100) / 100;
  }
  return out;
}

function playerResults(sim: Sim, spec: MatchSpec): PlayerResult[] {
  const S = sim.stats;
  const c = sim.content;
  const unitIds = c.units.map((u) => u.id);
  const buildingIds = c.source.buildings.map((b) => b.id);
  const powerIds = c.powers.map((p) => p.def.id);
  const sec = (t: number) => (t < 0 ? null : t / TICK_HZ);
  return spec.players.map((ps, p) => ({
    slot: p,
    team: sim.players.team[p],
    leader: ps.leader,
    bot: ps.bot,
    eliminated: sim.players.eliminated[p] === 1,
    supplyEarned: Math.round(S.supplyEarned[p] / 65536),
    supplySpent: S.supplySpent[p],
    finalSupply: Math.floor(sim.world.supply[p] / 65536),
    finalPop: sim.players.popUsed[p],
    kills: S.kills[p],
    unitsBuilt: record(unitIds, S.unitsBuilt, p * S.nUnits),
    unitsLost: record(unitIds, S.unitsLost, p * S.nUnits),
    buildingsBuilt: record(buildingIds, S.buildingsBuilt, p * S.nBuildings),
    buildingsLost: record(buildingIds, S.buildingsLost, p * S.nBuildings),
    damageByType: record(DAMAGE_TYPE_NAMES, S.damageByType, p * 4),
    damageByUnit: record(unitIds, S.damageByUnit, p * S.nUnits),
    damageByPowers: S.damageByPowers[p],
    terraformEdits: S.terraformEdits[p],
    terraformCells: S.terraformCells[p],
    powersCast: record(powerIds, S.powersCast, p * S.nPowers),
    tierTimes: { t2: sec(S.tierTick[p * 3 + 1]), t3: sec(S.tierTick[p * 3 + 2]) },
    firstPowerSec: sec(S.firstPowerTick[p]),
    controlCaptures: S.controlCaptures[p],
    leaderPoints: sim.players.lp[p],
  }));
}

export function runMatch(spec: MatchSpec): MatchResult {
  const t0 = performance.now();
  if (spec.players.length < 2) throw new Error("a match needs at least 2 players");
  const { sim, contentVersion } = createMatchSim(spec);
  const interval = Math.max(1, spec.botInterval ?? 10);
  const delay = Math.max(0, spec.inputDelay ?? 3);
  const every = Math.max(1, spec.timelineEvery ?? 400);
  const hashEvery = spec.hashEvery ?? 0;
  const n = spec.players.length;
  const bots = spec.players.map((ps, p) => {
    const rng = new Rng(botSeed(spec.seed, p));
    // Seeded think phase: no slot always reacts a fixed number of ticks after another.
    const phase = rng.nextRange(0, interval);
    return {
      fn: getBot(ps.bot),
      view: new BotView(sim, p),
      phase,
      ctx: { rng, params: ps.botParams ?? {}, mem: {} } as BotContext,
    };
  });
  const turns: { tick: number; commands: Command[] }[] = [];
  const hashes: { tick: number; hash: number }[] = [];
  const timeline: TimelineSample[] = [sample(sim)];

  while (!sim.isOver) {
    const tick = sim.tick;
    for (let p = 0; p < n; p++) {
      const b = bots[p];
      if ((tick + b.phase) % interval !== 0 || sim.players.eliminated[p]) continue;
      const cmds = b.fn(b.view, b.ctx);
      if (cmds.length === 0) continue;
      for (const c of cmds) c.player = p; // the relay stamps the authenticated slot
      sim.enqueue(tick + delay, cmds);
      if (spec.recordReplay) turns.push({ tick: tick + delay, commands: cmds });
    }
    sim.step();
    if (hashEvery > 0 && sim.tick % hashEvery === 0) hashes.push({ tick: sim.tick, hash: sim.stateHash() });
    if (sim.tick % every === 0) timeline.push(sample(sim));
  }
  if (sim.tick % every !== 0) timeline.push(sample(sim));
  const finalHash = sim.stateHash();
  const wallMs = performance.now() - t0;
  const outcome = sim.outcome as NonNullable<Sim["outcome"]>;
  const winner = outcome.winnerTeam >= 0 ? outcome.winnerTeam : null;
  const winners = winner === null ? [] : spec.players.map((_, p) => p).filter((p) => sim.players.team[p] === winner);
  const result: MatchResult = {
    seed: spec.seed,
    map: spec.map ?? "procedural",
    disasters: spec.disasters ?? "off",
    players: spec.players,
    tags: spec.tags,
    winner,
    winners,
    winnerLeaders: winners.map((p) => spec.players[p].leader),
    reason: outcome.reason,
    endTick: sim.tick,
    simSeconds: sim.tick / TICK_HZ,
    wallMs: Math.round(wallMs * 100) / 100,
    ticksPerSec: Math.round(sim.tick / (wallMs / 1000)),
    finalHash,
    firstFightSec: sim.stats.firstFightTick < 0 ? null : sim.stats.firstFightTick / TICK_HZ,
    stats: playerResults(sim, spec),
    timeline,
    contentVersion,
    simVersion: SIM_VERSION,
  };
  if (spec.contentOverrides && Object.keys(spec.contentOverrides).length > 0)
    result.contentOverrides = spec.contentOverrides;
  if (hashEvery > 0) result.hashes = hashes;
  if (!result.tags) delete result.tags;
  if (spec.recordReplay) {
    result.replay = {
      simVersion: SIM_VERSION,
      contentVersion,
      seed: spec.seed,
      map: spec.map ?? "procedural",
      players: spec.players,
      contentOverrides: spec.contentOverrides,
      maxTicks: spec.maxTicks ?? DEFAULT_MAX_TICKS,
      width: spec.width,
      height: spec.height,
      fog: spec.fog,
      disasters: spec.disasters,
      endTick: sim.tick,
      turns,
    };
  }
  return result;
}

/** Re-simulates a recorded replay (no bots) and returns its final hash and outcome. */
export function replayMatch(replay: Replay): { finalHash: number; endTick: number; winner: number | null } {
  if (replay.simVersion !== SIM_VERSION)
    throw new Error(`replay is SIM_VERSION ${replay.simVersion}, this build is ${SIM_VERSION}`);
  const { sim, contentVersion } = createMatchSim({
    seed: replay.seed,
    map: replay.map,
    players: replay.players,
    maxTicks: replay.maxTicks,
    contentOverrides: replay.contentOverrides,
    width: replay.width,
    height: replay.height,
    fog: replay.fog,
    disasters: replay.disasters,
  });
  if (contentVersion !== replay.contentVersion) throw new Error("replay content version mismatch");
  for (const t of replay.turns) sim.enqueue(t.tick, t.commands);
  while (!sim.isOver && sim.tick < replay.endTick) sim.step();
  const w = sim.outcome?.winnerTeam ?? -1;
  return { finalHash: sim.stateHash(), endTick: sim.tick, winner: w >= 0 ? w : null };
}
