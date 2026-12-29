/**
 * The deterministic simulation. One `step()` = one 50 ms tick.
 *
 * System order (fixed; part of the sim contract):
 *   1. commands    — apply this tick's commands in the order given (relay order)
 *   2. takeoverAi  — hold-and-defend AI for slots with players.aiControlled === 1
 *   3. disasters   — dynamic disaster warning/active/end lifecycle
 *   4. powers      — pending (telegraphed / delayed) power & disaster effects due this tick, terrain reverts
 *   5. structures  — expiry, construction, extractor income + depletion, production queues
 *   6. economy     — base income per surviving player, ascending player order
 *   7. combat      — spatial hash rebuild, target acquisition, firing, deaths
 *   8. movement    — pathing update (graph patch, queued re-routes, field builds within quota), then
 *                    flow-field steering + obstacle sliding, Dozer jobs, ascending id order
 *      then visibility (fog only): team bitsets rebuilt every FOG_UPDATE_TICKS
 *   9. objectives  — CE / LP, tier upgrades, control points, elimination, win / tick cap
 *  10. tick++
 *
 * Content is injected (`SimConfig.content`, default @faultline/content CONTENT) and compiled
 * into typed tables once; nothing reads globals, so arena runs can patch balance per match.
 */
import { Rng } from "@faultline/fixed";
import { type Command, CommandKind, NO_UNIT } from "@faultline/protocol";
import {
  CELL_POS_SHIFT,
  type DisasterMode,
  FLAG_ATTACK_MOVE,
  MAX_ENTITIES,
  MAX_HEIGHT,
  MAX_PENDING_EFFECTS,
  MAX_PLAYERS,
  NEUTRAL_PLAYER,
  PROD_QUEUE_MAX,
  SIM_VERSION,
  SLOTS_PER_HUB,
  SOCKET_UPGRADE,
  SOCKETS_PER_HUB,
  SUPPLY_CAP,
} from "./constants.ts";
import { DisasterState, disasterModeFromName, disastersSystem, hashDisasterState, initDisasters } from "./disasters.ts";
import { EntityType, NO_ENTITY, Order } from "./entities.ts";
import { CompiledContent, DEFAULT_CONTENT, type GameContent, UnitFlag } from "./game-content.ts";
import { fnv1aInt, fnv1aView } from "./hash.ts";
import { cellsInSquare, inBounds } from "./heightfield.ts";
import { generateTerrain, type MapLayout, proceduralLayout } from "./mapgen.ts";
import { loadMapIntoWorld, type SimMap } from "./mapload.ts";
import { Pathing } from "./pathing/pathing.ts";
import { PlayerTable } from "./players.ts";
import { ProjectilePool } from "./projectiles.ts";
import { SeparationGrid, SpatialGrid } from "./spatial.ts";
import { MatchStats } from "./stats.ts";
import {
  breakCrystals,
  combatSystem,
  completeStructure,
  economySystem,
  movementSystem,
  objectivesSystem,
  powersSystem,
  structuresSystem,
} from "./systems.ts";
import { takeoverAiSystem } from "./takeover-ai.ts";
import { applyTerraform, type TerraformReason } from "./terraform.ts";
import { Visibility, visibilitySystem } from "./visibility.ts";
import { World } from "./world.ts";

export interface PlayerSetup {
  /** Leader id from content (decides faction and powers). Default alternates factions. */
  leader?: string;
  /** Team id (0..7). Default: 1v1 → 0/1, even counts → p % 2, otherwise FFA. */
  team?: number;
}

export interface SimConfig {
  seed: number;
  /** Procedural map width in cells; multiple of 16. Default 128. Ignored with `map`. */
  width?: number;
  /** Procedural map height in cells; multiple of 16. Default 128. Ignored with `map`. */
  height?: number;
  /** Player count (default 2) or per-player setup. */
  players?: number | PlayerSetup[];
  /** Starting supply per player (whole units). Default content rules.startingSupply. */
  startingSupply?: number;
  /** Charge supply for terraform commands. Default true. */
  chargeTerraform?: boolean;
  /** Content to simulate (dependency injection). Default @faultline/content CONTENT. */
  content?: GameContent;
  /** Authored map; omitted ⇒ procedural map from the seed. */
  map?: SimMap;
  /** Pop-cap mode key into rules.popCap. Default by player count (2 → 1v1, 4 → 2v2, 6 → 3v3). */
  mode?: string;
  /** Hard tick cap: the match ends as a draw at this tick. 0 = none (default). */
  maxTicks?: number;
  /**
   * Accept Terraform commands with unit = NO_UNIT (instant, prototype/debug path).
   * Default true for compatibility; headless matches set false so edits need a Dozer.
   */
  allowUnitlessTerraform?: boolean;
  /** Dynamic disaster mode ("off" default keeps existing replays/goldens unchanged). */
  disasters?: "off" | "light" | "chaos";
  /** Team fog of war as a game rule (ADR-0033). Default off. */
  fog?: boolean;
  /** Biome name used to filter dynamic disasters (e.g. "canyon", "marsh", "ridge", "city"). */
  biome?: string;
}

export interface ResolvedSimConfig {
  readonly seed: number;
  readonly width: number;
  readonly height: number;
  readonly players: number;
  readonly startingSupply: number;
  readonly chargeTerraform: boolean;
  readonly mode: string;
  readonly maxTicks: number;
  readonly allowUnitlessTerraform: boolean;
  readonly disasters: DisasterMode;
  readonly biome: string;
  readonly fog: boolean;
}

export type SimEvent =
  | {
      type: "terraform";
      player: number;
      cx: number;
      cy: number;
      radius: number;
      delta: number;
      ok: boolean;
      reason: TerraformReason;
      cost: number;
    }
  /** Crystal broken open: `player` got `amount` Supply for what stood at (cx, cy). */
  | { type: "bounty"; player: number; amount: number; cx: number; cy: number }
  | { type: "power"; player: number; power: string; cx: number; cy: number }
  /**
   * A weapon fired: the shot lands `flightTicks` ticks from now. `attackerType`/`def` say which weapon. Positions
   * are Q16.16 m. A lobbed shell lands at (toX, toY); a direct shot follows `target`.
   */
  | {
      type: "shot";
      attacker: number;
      attackerType: number;
      def: number;
      player: number;
      x: number;
      y: number;
      toX: number;
      toY: number;
      target: number;
      lobbed: boolean;
      flightTicks: number;
    }
  /** A shot arrived at (x, y): what it damages is damaged on this tick. */
  | {
      type: "impact";
      attackerType: number;
      def: number;
      player: number;
      x: number;
      y: number;
      air: boolean;
      lobbed: boolean;
    }
  /** One slice of a sweeping terrain effect: the cells whose height it just changed. `source` is a power or disaster id. */
  | { type: "earthworks"; player: number; source: string; delta: number; cells: number[] }
  /** An idle Vanguard Dozer repaired a nearby damaged friendly vehicle or structure. Positions are Q16.16 m. */
  | { type: "repair"; dozer: number; target: number; player: number; amount: number; x: number; y: number }
  | { type: "matchEnd"; winnerTeam: number; reason: MatchEndReason }
  | { type: "playerControl"; slot: number; mode: "human" | "ai" }
  | {
      type: "disaster";
      phase: "warning" | "active" | "ended";
      disasterId: string;
      name: string;
      cx: number;
      cy: number;
      radiusM: number;
      warningTicks: number;
      durationTicks: number;
    };

export type MatchEndReason = "elimination" | "control" | "timeout";

export interface MatchOutcome {
  /** Winning team, or -1 for a draw. */
  winnerTeam: number;
  reason: MatchEndReason;
  tick: number;
}

/** Largest terraform brush accepted from a command (Chebyshev radius). */
export const MAX_COMMAND_RADIUS = 8;
/** Base income: 8 Supply/s (GDD) at 20 Hz, Q16.16 per tick (default content). */
export const INCOME_PER_TICK = Math.trunc((8 * 65536) / 20);
const EMPTY: readonly Command[] = [];

/** Socket offsets from the hub centre, whole metres (sockets 0..4, then turret slots 5..8). */
const SLOT_OFFSETS: readonly (readonly [number, number])[] = [
  [-10, -8],
  [10, -8],
  [-12, 5],
  [12, 5],
  [0, 12],
  [-18, -18],
  [18, -18],
  [-18, 18],
  [18, 18],
];

export class Sim {
  readonly world: World;
  readonly config: ResolvedSimConfig;
  readonly content: CompiledContent;
  readonly version = SIM_VERSION;
  tick = 0;
  /** Events produced by the most recent step(). */
  events: SimEvent[] = [];
  private readonly rng: Rng;
  /** Per-system PRNG streams (fork ids are part of the sim contract). */
  readonly rngs: { readonly map: Rng; readonly disasters: Rng; readonly combat: Rng };
  /** Pending commands keyed by tick (lookup only — never iterated). */
  private readonly queue = new Map<number, Command[]>();

  readonly players: PlayerTable;
  readonly stats: MatchStats;
  readonly grid: SpatialGrid;
  readonly sepGrid: SeparationGrid;
  /** Hierarchical pathfinding: portal graphs, destinations, flow-field cache (ADR-0009). */
  readonly pathing: Pathing;
  readonly modeCap: number;
  /** Hub id → occupant per slot (SLOTS_PER_HUB per hub), NO_ENTITY when free. */
  readonly sockets: Uint16Array;

  // Expansion pads (cells) and the hub that claimed them.
  readonly padX: Int16Array;
  readonly padY: Int16Array;
  readonly padHub: Uint16Array;
  // Resource nodes: cell, Supply remaining (Q16.16), bound extractor.
  readonly nodeX: Int16Array;
  readonly nodeY: Int16Array;
  readonly nodeLeft: Int32Array;
  readonly nodeUser: Uint16Array;
  // Control points: centre (Q16.16 m), radius (Q16.16 m), owning team (255 none), capture.
  readonly cpX: Int32Array;
  readonly cpY: Int32Array;
  readonly cpR: Int32Array;
  readonly cpOwner: Uint8Array;
  readonly cpCapTeam: Uint8Array;
  readonly cpProgress: Int32Array;
  /** Per team: tick since which it holds ≥ controlPointsToHold, -1 when not. */
  readonly holdSince: Int32Array;

  // Pending power effects (ring of fixed capacity, executed in insertion order).
  readonly peTick: Int32Array;
  readonly pePlayer: Uint8Array;
  readonly pePower: Int16Array;
  readonly peEffect: Int16Array;
  readonly peCoords: Int16Array;
  /** Slices already applied of an effect with `overTicks`: what is left of it is state. */
  readonly peStep: Uint16Array;
  /** Per-effect scratch that lives as long as the entry (see `executeEffect`). */
  readonly peData: Int32Array;
  peCount = 0;
  /** Timed setTerrain reverts (rare; allocated per cast). */
  readonly reverts: { tick: number; cells: Int32Array; old: Uint8Array }[] = [];
  /** Per-cell stamp for shape membership queries. */
  readonly cellStamp: Uint32Array;
  stamp = 0;

  /** Shots in flight. */
  readonly shots = new ProjectilePool();

  readonly disasters: DisasterState;
  /** Team fog of war; `vis.enabled` is false unless `config.fog`. */
  readonly vis: Visibility;
  outcome: MatchOutcome | null = null;

  constructor(config: SimConfig) {
    const content = new CompiledContent(config.content ?? DEFAULT_CONTENT);
    this.content = content;
    const setups: PlayerSetup[] =
      typeof config.players === "object" ? config.players : Array.from({ length: config.players ?? 2 }, () => ({}));
    const n = setups.length;
    const map = config.map;
    const disastersMode = disasterModeFromName(config.disasters);
    const biome = config.biome ?? "";
    this.config = {
      seed: config.seed >>> 0,
      width: map ? map.width : (config.width ?? 128),
      height: map ? map.height : (config.height ?? 128),
      players: n,
      startingSupply: config.startingSupply ?? content.startingSupply,
      chargeTerraform: config.chargeTerraform ?? true,
      mode: config.mode ?? (n === 4 ? "2v2" : n === 6 ? "3v3" : "1v1"),
      maxTicks: config.maxTicks ?? 0,
      allowUnitlessTerraform: config.allowUnitlessTerraform ?? true,
      disasters: disastersMode,
      biome,
      fog: config.fog ?? false,
    };
    this.disasters = new DisasterState(disastersMode, biome);
    this.modeCap = content.popCaps[this.config.mode] ?? 80;
    this.rng = new Rng(this.config.seed);
    this.rngs = { map: this.rng.fork(1), disasters: this.rng.fork(2), combat: this.rng.fork(3) };
    this.world = new World({ width: this.config.width, height: this.config.height, players: n });
    this.players = new PlayerTable();
    this.stats = new MatchStats(n, content.units.length, content.source.buildings.length, content.powers.length);
    this.grid = new SpatialGrid(this.config.width, this.config.height);
    this.sepGrid = new SeparationGrid(this.config.width, this.config.height);
    this.sockets = new Uint16Array(MAX_ENTITIES * SLOTS_PER_HUB).fill(NO_ENTITY);
    this.cellStamp = new Uint32Array(this.world.cellCount);
    this.peTick = new Int32Array(MAX_PENDING_EFFECTS);
    this.pePlayer = new Uint8Array(MAX_PENDING_EFFECTS);
    this.pePower = new Int16Array(MAX_PENDING_EFFECTS);
    this.peEffect = new Int16Array(MAX_PENDING_EFFECTS);
    this.peCoords = new Int16Array(MAX_PENDING_EFFECTS * 4);
    this.peStep = new Uint16Array(MAX_PENDING_EFFECTS);
    this.peData = new Int32Array(MAX_PENDING_EFFECTS);

    const playerTeams = setups.map((s, p) => s.team ?? (n === 2 ? p : n % 2 === 0 ? p % 2 : p));
    let layout: MapLayout;
    if (map) layout = loadMapIntoWorld(this.world, map, playerTeams);
    else {
      generateTerrain(this.world, this.rngs.map);
      layout = proceduralLayout(this.world, content.tuning.nodesPerPad);
    }

    this.pathing = new Pathing(this.world, content.waterSlowPct, content.mudSlowPct);

    const np = layout.pads.length;
    this.padX = Int16Array.from(layout.pads.map((p) => p.x));
    this.padY = Int16Array.from(layout.pads.map((p) => p.y));
    this.padHub = new Uint16Array(np).fill(NO_ENTITY);
    const nn = layout.nodes.length;
    this.nodeX = Int16Array.from(layout.nodes.map((p) => p.x));
    this.nodeY = Int16Array.from(layout.nodes.map((p) => p.y));
    this.nodeLeft = Int32Array.from(
      layout.nodes.map((p) => Math.min(30000, p.supply > 0 ? p.supply : content.tuning.nodeSupply) * 65536),
    );
    this.nodeUser = new Uint16Array(nn).fill(NO_ENTITY);
    const nc = layout.controlPoints.length;
    const cell = (v: number) => v * 2 * 65536 + 65536;
    this.cpX = Int32Array.from(layout.controlPoints.map((c) => cell(c.x)));
    this.cpY = Int32Array.from(layout.controlPoints.map((c) => cell(c.y)));
    this.cpR = Int32Array.from(
      layout.controlPoints.map((c) => (c.radius > 0 ? c.radius * 2 : content.tuning.controlRadiusM) * 65536),
    );
    this.cpOwner = new Uint8Array(nc).fill(255);
    this.cpCapTeam = new Uint8Array(nc).fill(255);
    this.cpProgress = new Int32Array(nc);
    this.holdSince = new Int32Array(MAX_PLAYERS).fill(-1);

    // Players: leader, faction, team, economy.
    const P = this.players;
    const firstOfFaction = (f: number) => {
      for (let i = 0; i < content.leaders.length; i++) if (content.lFaction[i] === f) return i;
      return content.leaders.length > 0 ? 0 : -1;
    };
    for (let p = 0; p < n; p++) {
      const s = setups[p];
      let leader = s.leader !== undefined ? (content.leaderIndex.get(s.leader) ?? -2) : firstOfFaction(p % 2);
      if (leader === -2) throw new Error(`unknown leader "${s.leader}"`);
      if (leader < 0) leader = -1;
      P.leader[p] = leader;
      P.faction[p] = leader >= 0 ? content.lFaction[leader] : p % 2;
      P.team[p] = playerTeams[p];
      P.tier[p] = 1;
      P.popCap[p] = content.tuning.basePopCap;
      this.world.supply[p] = Math.min(SUPPLY_CAP, this.config.startingSupply * 65536) | 0;
      this.stats.tierTick[p * 3] = 0;
    }

    // Start hubs and squads.
    for (let p = 0; p < n; p++) {
      const { x, y } = layout.starts[p];
      const hub = this.spawnStructure(content.hubDef, p, cell(x), cell(y), 0);
      completeStructure(this, hub);
      this.spawnSquad(p, hub);
    }

    initDisasters(this);

    let teams = 0;
    for (let q = 0; q < n; q++) teams = Math.max(teams, P.team[q] + 1);
    this.vis = new Visibility(this.config.fog, teams, this.world.cellCount);
    // Tick-0 commands and bots already need something to see.
    this.vis.update(this);
  }

  // ------------------------------------------------------------------ public API

  /** Queue commands to run at `tick` (appended after anything already queued for it). */
  enqueue(tick: number, commands: readonly Command[]): void {
    if (tick < this.tick) throw new RangeError(`cannot enqueue for past tick ${tick} (now ${this.tick})`);
    if (commands.length === 0) return;
    const list = this.queue.get(tick);
    if (list) list.push(...commands);
    else this.queue.set(tick, [...commands]);
  }

  /**
   * Advances one tick. If `commands` is given it is used verbatim (lockstep turn);
   * otherwise the queue entry for the current tick is used.
   */
  step(commands?: readonly Command[]): void {
    const cmds = commands ?? this.queue.get(this.tick) ?? EMPTY;
    this.queue.delete(this.tick);
    if (this.events.length > 0) this.events = [];
    if (this.outcome) {
      this.tick++;
      return;
    }
    for (let i = 0; i < cmds.length; i++) this.applyCommand(cmds[i]);
    takeoverAiSystem(this);
    disastersSystem(this);
    powersSystem(this);
    structuresSystem(this);
    economySystem(this);
    combatSystem(this);
    movementSystem(this);
    visibilitySystem(this);
    objectivesSystem(this);
    this.tick++;
  }

  run(ticks: number): void {
    for (let i = 0; i < ticks; i++) this.step();
  }

  get isOver(): boolean {
    return this.outcome !== null;
  }

  /** Ends the match (used by objectives; arena uses it for external caps). */
  end(winnerTeam: number, reason: MatchEndReason): void {
    if (this.outcome) return;
    this.outcome = { winnerTeam, reason, tick: this.tick };
    this.events.push({ type: "matchEnd", winnerTeam, reason });
  }

  /** True when `team` sees entity `id` (own entities always; everything with fog off). */
  canSeeEntity(team: number, id: number): boolean {
    const e = this.world.entities;
    if (!this.vis.enabled || e.team[id] === team) return true;
    return this.vis.has(team, (e.posY[id] >> CELL_POS_SHIFT) * this.world.width + (e.posX[id] >> CELL_POS_SHIFT));
  }

  /** Hub occupant of socket `slot` (0..8), or NO_ENTITY. */
  socketAt(hub: number, slot: number): number {
    return this.sockets[hub * SLOTS_PER_HUB + slot];
  }

  /** Effective pop cap for player p (reactors, capped by the mode). */
  popCapOf(p: number): number {
    return Math.min(this.modeCap, this.players.popCap[p]);
  }

  /** Free resource node near hub `hub`, or -1. */
  freeNodeNear(hub: number): number {
    const e = this.world.entities;
    const hx = e.posX[hub] >> CELL_POS_SHIFT;
    const hy = e.posY[hub] >> CELL_POS_SHIFT;
    const r = Math.ceil(this.content.tuning.nodeRadiusM / 2);
    for (let i = 0; i < this.nodeX.length; i++) {
      if (this.nodeUser[i] !== NO_ENTITY || this.nodeLeft[i] <= 0) continue;
      const dx = this.nodeX[i] - hx;
      const dy = this.nodeY[i] - hy;
      if (dx * dx + dy * dy <= r * r) return i;
    }
    return -1;
  }

  /** FNV-1a 32 over every piece of deterministic state. */
  stateHash(): number {
    const w = this.world;
    const e = w.entities;
    let h = fnv1aInt(SIM_VERSION);
    h = fnv1aInt(this.tick, h);
    h = fnv1aView(w.heights, h);
    h = fnv1aView(w.terrain, h);
    h = fnv1aView(w.flags, h);
    h = fnv1aView(w.anchor, h);
    h = fnv1aView(w.supply, h);
    h = fnv1aView(e.allocatorState(), h);
    h = fnv1aView(e.freeList(), h);
    for (const col of e.hashColumns()) h = fnv1aView(col, h);
    for (const col of this.players.hashColumns()) h = fnv1aView(col, h);
    h = fnv1aView(this.sockets.subarray(0, e.highWater * SLOTS_PER_HUB), h);
    for (const a of [this.padHub, this.nodeLeft, this.nodeUser, this.cpOwner, this.cpCapTeam, this.cpProgress])
      h = fnv1aView(a, h);
    h = fnv1aView(this.holdSince, h);
    h = fnv1aInt(this.peCount, h);
    h = fnv1aView(this.peTick.subarray(0, this.peCount), h);
    h = fnv1aView(this.pePlayer.subarray(0, this.peCount), h);
    h = fnv1aView(this.pePower.subarray(0, this.peCount), h);
    h = fnv1aView(this.peEffect.subarray(0, this.peCount), h);
    h = fnv1aView(this.peCoords.subarray(0, this.peCount * 4), h);
    h = fnv1aView(this.peStep.subarray(0, this.peCount), h);
    h = fnv1aView(this.peData.subarray(0, this.peCount), h);
    for (const r of this.reverts) {
      h = fnv1aInt(r.tick, h);
      h = fnv1aView(r.cells, h);
    }
    h = fnv1aInt(this.shots.count, h);
    for (const { data } of this.shots.columns()) h = fnv1aView(data.subarray(0, this.shots.count), h);
    h = this.pathing.hashInto(h, e.highWater);
    h = fnv1aInt(this.outcome ? this.outcome.winnerTeam + 1 : 0, h);
    h = hashDisasterState(this.disasters, h);
    h = this.vis.hashInto(h);
    for (const r of [this.rng, this.rngs.map, this.rngs.disasters, this.rngs.combat])
      for (const s of r.getState()) h = fnv1aInt(s, h);
    return h >>> 0;
  }

  /** Snapshots the internal states of all 4 deterministic PRNG streams (for full-state snapshots). */
  getRngStates(): [
    readonly [number, number, number, number],
    readonly [number, number, number, number],
    readonly [number, number, number, number],
    readonly [number, number, number, number],
  ] {
    return [this.rng.getState(), this.rngs.map.getState(), this.rngs.disasters.getState(), this.rngs.combat.getState()];
  }

  /** Restores the internal states of all 4 deterministic PRNG streams (for full-state snapshots). */
  restoreRngStates(states: readonly (readonly [number, number, number, number])[]): void {
    this.rng.setState(states[0]);
    this.rngs.map.setState(states[1]);
    this.rngs.disasters.setState(states[2]);
    this.rngs.combat.setState(states[3]);
  }

  // ------------------------------------------------------------------ spawning

  /** Creates a unit of def `u` for player p at (x, y) Q16.16 m. Counts pop. */
  spawnUnit(u: number, p: number, x: number, y: number): number {
    const c = this.content;
    const e = this.world.entities;
    const maxX = this.world.width * 2 * 65536 - 1;
    const maxY = this.world.height * 2 * 65536 - 1;
    const px = x < 0 ? 0 : Math.min(x, maxX);
    const py = y < 0 ? 0 : Math.min(y, maxY);
    const type = c.uFlags[u] & UnitFlag.CanTerraform ? EntityType.Dozer : EntityType.Unit;
    const id = e.create(type, p, px, py, c.uHp[u]);
    if (id === NO_ENTITY) return id;
    e.def[id] = u;
    e.team[id] = this.players.team[p];
    e.speed[id] = c.uSpeed[u];
    return id;
  }

  /** Creates a structure (hub or building def `b`) under construction for `buildTicks`. */
  spawnStructure(b: number, p: number, x: number, y: number, buildTicks: number): number {
    const c = this.content;
    const e = this.world.entities;
    const type = b === c.hubDef ? EntityType.Hub : EntityType.Building;
    const id = e.create(type, p, x, y, c.bHp[b]);
    if (id === NO_ENTITY) return id;
    e.def[id] = b;
    e.team[id] = p < this.config.players ? this.players.team[p] : NEUTRAL_PLAYER;
    e.buildLeft[id] = buildTicks;
    if (p < this.config.players) {
      this.players.structures[p]++;
      if (type === EntityType.Hub) {
        this.players.hubs[p]++;
        this.sockets.fill(NO_ENTITY, id * SLOTS_PER_HUB, (id + 1) * SLOTS_PER_HUB);
      }
    }
    return id;
  }

  private spawnSquad(p: number, hub: number): void {
    const c = this.content;
    const e = this.world.entities;
    const hx = e.posX[hub];
    const hy = e.posY[hub];
    const midX = this.world.width * 65536;
    const midY = this.world.height * 65536;
    const ddx = midX - hx;
    const ddy = midY - hy;
    const alongX = Math.abs(ddx) >= Math.abs(ddy);
    const sgn = alongX ? (ddx >= 0 ? 1 : -1) : ddy >= 0 ? 1 : -1;
    let i = 0;
    for (const { role, count } of c.tuning.startingSquad) {
      const u = c.unitForRole(this.players.faction[p], role);
      if (u < 0) continue;
      for (let k = 0; k < count; k++, i++) {
        const lateral = ((i % 4) - 1) * 3 * 65536 - 98304;
        const depth = (14 + ((i / 4) | 0) * 3) * 65536 * sgn;
        const x = alongX ? hx + depth : hx + lateral;
        const y = alongX ? hy + lateral : hy + depth;
        if (this.spawnUnit(u, p, x, y) !== NO_ENTITY) this.players.popUsed[p] += c.uPop[u];
      }
    }
  }

  /** Q16.16 metres of hub slot `slot`, clamped to the map. */
  slotPosition(hub: number, slot: number): [number, number] {
    const e = this.world.entities;
    // Offsets are mirrored for hubs right of / below the map centre, so every start
    // position gets the same socket layout relative to the front (no slot bias).
    const [sx, sy] = SLOT_OFFSETS[slot];
    const ox = e.posX[hub] > this.world.width * 65536 ? -sx : sx;
    const oy = e.posY[hub] > this.world.height * 65536 ? -sy : sy;
    const maxX = this.world.width * 2 * 65536 - 65536;
    const maxY = this.world.height * 2 * 65536 - 65536;
    const x = Math.max(65536, Math.min(maxX, e.posX[hub] + ox * 65536));
    const y = Math.max(65536, Math.min(maxY, e.posY[hub] + oy * 65536));
    return [x, y];
  }

  /** Subtract `whole` Supply from p if affordable. */
  spend(p: number, whole: number): boolean {
    const cost = whole * 65536;
    if (this.world.supply[p] < cost) return false;
    this.world.supply[p] = (this.world.supply[p] - cost) | 0;
    this.stats.supplySpent[p] += whole;
    return true;
  }

  // ------------------------------------------------------------------ commands

  private ownsUnit(player: number, id: number): boolean {
    const e = this.world.entities;
    return e.isAlive(id) && e.owner[id] === player && e.isUnit(id);
  }

  applyCommand(cmd: Command): void {
    if (cmd.kind === CommandKind.PlayerControl) {
      if (cmd.slot < this.config.players && cmd.mode <= 1) {
        this.players.aiControlled[cmd.slot] = cmd.mode;
        this.events.push({ type: "playerControl", slot: cmd.slot, mode: cmd.mode === 1 ? "ai" : "human" });
      }
      return;
    }
    if (cmd.player >= this.config.players || cmd.player >= MAX_PLAYERS) return;
    const p = cmd.player;
    const e = this.world.entities;
    switch (cmd.kind) {
      case CommandKind.Move: {
        const maxX = this.world.width * 2 * 65536 - 1;
        const maxY = this.world.height * 2 * 65536 - 1;
        const tx = cmd.x < 0 ? 0 : Math.min(cmd.x, maxX);
        const ty = cmd.y < 0 ? 0 : Math.min(cmd.y, maxY);
        const order = cmd.flags & FLAG_ATTACK_MOVE ? Order.AttackMove : Order.Move;
        for (const id of cmd.units) {
          if (!this.ownsUnit(p, id)) continue;
          e.targetX[id] = tx;
          e.targetY[id] = ty;
          e.jobX[id] = 0;
          e.moving[id] = 1;
          e.stillTicks[id] = 0;
          e.order[id] = order;
          e.target[id] = NO_ENTITY;
          e.engaged[id] = 0;
          e.stuck[id] = 0;
          // Attack-move remembers its destination in the job columns (cells) to resume after chasing.
          if (order === Order.AttackMove) {
            e.jobX[id] = tx >> CELL_POS_SHIFT;
            e.jobY[id] = ty >> CELL_POS_SHIFT;
          }
        }
        return;
      }
      case CommandKind.Attack: {
        const t = cmd.target;
        if (!e.isAlive(t) || e.team[t] === this.players.team[p]) return;
        if (!this.canSeeEntity(this.players.team[p], t)) {
          this.stats.hiddenTargetRejects[p]++;
          return;
        }
        for (const id of cmd.units) {
          if (!this.ownsUnit(p, id) || this.content.uDamage[e.def[id]] <= 0) continue;
          e.order[id] = Order.Attack;
          e.target[id] = t;
          e.targetGen[id] = e.gen[t];
          e.targetX[id] = e.posX[t];
          e.targetY[id] = e.posY[t];
          if (this.vis.enabled) {
            e.seenX[id] = e.posX[t] >> CELL_POS_SHIFT;
            e.seenY[id] = e.posY[t] >> CELL_POS_SHIFT;
          }
          e.stuck[id] = 0;
        }
        return;
      }
      case CommandKind.Stop:
        for (const id of cmd.units)
          if (this.ownsUnit(p, id)) {
            e.moving[id] = 0;
            e.order[id] = Order.Idle;
            e.target[id] = NO_ENTITY;
          }
        return;
      case CommandKind.Build:
        this.build(p, cmd.hub, cmd.socket, cmd.buildingType);
        return;
      case CommandKind.Train:
        for (let k = 0; k < Math.min(cmd.count, PROD_QUEUE_MAX); k++)
          if (!this.train(p, cmd.building, cmd.unitType)) break;
        return;
      case CommandKind.Terraform:
        this.terraformCommand(p, cmd.unit, cmd.cx, cmd.cy, cmd.radius, cmd.delta);
        return;
      case CommandKind.CastPower:
        this.castPower(p, cmd.slot, cmd.cx, cmd.cy, cmd.cx2, cmd.cy2);
        return;
    }
  }

  /**
   * Build into a hub socket; upgrade the tech tier (socket = SOCKET_UPGRADE, type ignored); or claim an
   * expansion pad (type = the hub building, `hub` = pad index).
   */
  build(p: number, hub: number, slot: number, b: number): boolean {
    const c = this.content;
    const e = this.world.entities;
    const P = this.players;
    if (slot !== SOCKET_UPGRADE && b === c.hubDef) return this.claimPad(p, hub);
    if (!e.isAlive(hub) || e.type[hub] !== EntityType.Hub || e.owner[hub] !== p || e.buildLeft[hub] > 0) return false;
    if (slot === SOCKET_UPGRADE) {
      const tier = P.tier[p];
      if (tier >= 3 || P.upgradeLeft[p] > 0) return false;
      if (P.power[p] < (c.reactorsForTier[tier] ?? 0)) return false;
      if (!this.spend(p, c.tuning.tierUpgradeCostSupply[tier - 1] ?? 0)) return false;
      P.upgradeLeft[p] = Math.max(1, c.tierUpgradeTicks[tier - 1]);
      return true;
    }
    if (b >= c.bCost.length || !c.bBuildable[b] || slot >= SLOTS_PER_HUB) return false;
    const kind = c.bSlot[b];
    if (kind === 1 && slot >= SOCKETS_PER_HUB) return false; // socket building in a turret slot
    if (kind === 2 && slot < SOCKETS_PER_HUB) return false; // turret in a socket
    if (kind !== 1 && kind !== 2) return false;
    if (this.sockets[hub * SLOTS_PER_HUB + slot] !== NO_ENTITY) return false;
    if (c.bMaxPerPlayer[b] > 0) {
      let have = 0;
      for (let id = 0; id < e.highWater; id++)
        if (e.alive[id] && e.type[id] === EntityType.Building && e.owner[id] === p && e.def[id] === b) have++;
      if (have >= c.bMaxPerPlayer[b]) return false;
    }
    let node = -1;
    if (c.bRequiresNode[b]) {
      node = this.freeNodeNear(hub);
      if (node < 0) return false;
    }
    if (this.world.supply[p] < c.bCost[b] * 65536) return false;
    const [x, y] = this.slotPosition(hub, slot);
    const id = this.spawnStructure(b, p, x, y, c.bBuildTicks[b]);
    if (id === NO_ENTITY) return false;
    this.spend(p, c.bCost[b]);
    e.parent[id] = hub;
    e.slot[id] = slot;
    this.sockets[hub * SLOTS_PER_HUB + slot] = id;
    if (node >= 0) {
      e.node[id] = node;
      this.nodeUser[node] = id;
    }
    return true;
  }

  private claimPad(p: number, pad: number): boolean {
    const c = this.content;
    const e = this.world.entities;
    if (pad >= this.padX.length || this.padHub[pad] !== NO_ENTITY) return false;
    const x = this.padX[pad] * 2 * 65536 + 65536;
    const y = this.padY[pad] * 2 * 65536 + 65536;
    const r = c.tuning.claimRangeM * 65536;
    let near = false;
    for (let id = 0; id < e.highWater && !near; id++) {
      if (!e.alive[id] || e.owner[id] !== p || !e.isUnit(id)) continue;
      const dx = e.posX[id] - x;
      const dy = e.posY[id] - y;
      near = dx * dx + dy * dy <= r * r;
    }
    if (!near || this.world.supply[p] < c.bCost[c.hubDef] * 65536) return false;
    const id = this.spawnStructure(c.hubDef, p, x, y, c.bBuildTicks[c.hubDef]);
    if (id === NO_ENTITY) return false;
    this.spend(p, c.bCost[c.hubDef]);
    this.padHub[pad] = id;
    return true;
  }

  train(p: number, building: number, u: number): boolean {
    const c = this.content;
    const e = this.world.entities;
    const P = this.players;
    if (!e.isAlive(building) || e.owner[building] !== p || e.buildLeft[building] > 0) return false;
    if (e.type[building] !== EntityType.Building || u >= c.uCost.length) return false;
    if (!c.produces(e.def[building], u) || c.uFaction[u] !== P.faction[p] || c.uTier[u] > P.tier[p]) return false;
    const len = e.prodLen[building];
    if (len >= PROD_QUEUE_MAX) return false;
    if (P.popUsed[p] + c.uPop[u] > this.popCapOf(p)) return false;
    if (c.uMaxAlive[u] > 0) {
      let have = 0;
      for (let id = 0; id < e.highWater; id++)
        if (e.alive[id] && e.owner[id] === p && e.isUnit(id) && e.def[id] === u) have++;
      for (let id = 0; id < e.highWater; id++)
        if (e.alive[id] && e.owner[id] === p && e.prodLen[id] > 0)
          for (let k = 0; k < e.prodLen[id]; k++) if (e.prodQueue[id * PROD_QUEUE_MAX + k] === u) have++;
      if (have >= c.uMaxAlive[u]) return false;
    }
    if (!this.spend(p, c.uCost[u])) return false;
    e.prodQueue[building * PROD_QUEUE_MAX + len] = u;
    e.prodLen[building] = len + 1;
    P.popUsed[p] += c.uPop[u];
    return true;
  }

  private terraformCommand(p: number, unit: number, cx: number, cy: number, radius: number, delta: number): void {
    const e = this.world.entities;
    if (unit === NO_UNIT) {
      const r = Math.min(radius, MAX_COMMAND_RADIUS);
      const d = Math.max(-MAX_HEIGHT, Math.min(MAX_HEIGHT, delta));
      const ev: SimEvent = {
        type: "terraform",
        player: p,
        cx,
        cy,
        radius: r,
        delta: d,
        ok: false,
        reason: "out_of_bounds",
        cost: 0,
      };
      if (!this.config.allowUnitlessTerraform) ev.reason = "empty";
      else if (inBounds(this.world, cx, cy)) {
        const cells = cellsInSquare(this.world, cx, cy, r);
        if (this.vis.enabled && !cells.every((cell) => this.vis.has(this.players.team[p], cell))) {
          ev.reason = "not_visible";
          this.events.push(ev);
          return;
        }
        const res = applyTerraform(this.world, cells, d, {
          player: p,
          charge: this.config.chargeTerraform,
          baseCost: this.content.dozerCost,
          teams: this.players.team,
        });
        ev.ok = res.ok;
        ev.reason = res.reason;
        ev.cost = res.cost;
        if (res.ok) {
          breakCrystals(this, cells, p);
          this.stats.terraformEdits[p]++;
          this.stats.terraformCells[p] += res.changed;
          this.stats.supplySpent[p] += res.cost;
        }
      }
      this.events.push(ev);
      return;
    }
    if (!this.ownsUnit(p, unit) || !(this.content.uFlags[e.def[unit]] & UnitFlag.CanTerraform)) {
      this.events.push({
        type: "terraform",
        player: p,
        cx,
        cy,
        radius,
        delta,
        ok: false,
        reason: "empty",
        cost: 0,
      });
      return;
    }
    if (!inBounds(this.world, cx, cy)) return;
    // Dozer job: walk to the cell, work dozerActionTicks, then edit 3x3 by ±1 or place ramp when delta = 0 (FL-021).
    e.order[unit] = Order.Terraform;
    e.jobX[unit] = cx;
    e.jobY[unit] = cy;
    e.jobDelta[unit] = delta > 0 ? 1 : delta < 0 ? -1 : 0;
    e.jobRadius[unit] = Math.min(1, radius);
    e.jobProgress[unit] = 0;
    e.targetX[unit] = cx * 2 * 65536 + 65536;
    e.targetY[unit] = cy * 2 * 65536 + 65536;
    e.moving[unit] = 1;
    e.stillTicks[unit] = 0;
    e.stuck[unit] = 0;
    e.target[unit] = NO_ENTITY;
  }

  /** Validates and starts a leader power; effects resolve in powersSystem after the telegraph. */
  castPower(p: number, slot: number, cx: number, cy: number, cx2: number, cy2: number): boolean {
    const c = this.content;
    const P = this.players;
    const e = this.world.entities;
    const leader = P.leader[p];
    if (leader < 0 || slot > 3) return false;
    const pi = c.lPowers[leader * 4 + slot];
    if (pi < 0) return false;
    const pw = c.powers[pi];
    if (P.lp[p] < pw.unlockLp || this.tick < P.cooldownUntil[p * 4 + slot]) return false;
    if (P.ce[p] < pw.ceCost * 65536) return false;
    if (this.peCount + pw.effects.length > MAX_PENDING_EFFECTS) return false;
    let tx = cx;
    let ty = cy;
    if (pw.targeting === "self" || pw.targeting === "enemyBase") {
      let best = -1;
      let bestD = Number.POSITIVE_INFINITY;
      const myTeam = P.team[p];
      const px = cx * 2 * 65536;
      const py = cy * 2 * 65536;
      for (let id = 0; id < e.highWater; id++) {
        if (!e.alive[id] || e.type[id] !== EntityType.Hub) continue;
        const mine = e.owner[id] === p;
        if (pw.targeting === "self" ? !mine : e.team[id] === myTeam) continue;
        const dx = e.posX[id] - px;
        const dy = e.posY[id] - py;
        const d = dx * dx + dy * dy;
        if (d < bestD) {
          bestD = d;
          best = id;
        }
      }
      if (best < 0) return false;
      tx = e.posX[best] >> CELL_POS_SHIFT;
      ty = e.posY[best] >> CELL_POS_SHIFT;
    } else if (pw.targeting !== "global") {
      if (!inBounds(this.world, cx, cy)) return false;
      if (pw.targeting === "pointWithVision" && !this.vis.has(P.team[p], cy * this.world.width + cx)) return false;
      if (pw.range > 0) {
        const px = cx * 2 * 65536 + 65536;
        const py = cy * 2 * 65536 + 65536;
        const r2 = pw.range * pw.range;
        let ok = false;
        for (let id = 0; id < e.highWater && !ok; id++) {
          if (!e.alive[id] || e.owner[id] !== p) continue;
          const dx = e.posX[id] - px;
          const dy = e.posY[id] - py;
          ok = dx * dx + dy * dy <= r2;
        }
        if (!ok) return false;
      }
    }
    P.ce[p] = (P.ce[p] - pw.ceCost * 65536) | 0;
    P.cooldownUntil[p * 4 + slot] = this.tick + pw.cooldown;
    this.stats.powersCast[p * c.powers.length + pi]++;
    if (this.stats.firstPowerTick[p] < 0) this.stats.firstPowerTick[p] = this.tick;
    for (let k = 0; k < pw.effects.length; k++) {
      const i = this.peCount++;
      this.peTick[i] = this.tick + pw.telegraph + (pw.effects[k].delayTicks ?? 0);
      this.pePlayer[i] = p;
      this.pePower[i] = pi;
      this.peEffect[i] = k;
      this.peCoords[i * 4] = tx;
      this.peCoords[i * 4 + 1] = ty;
      this.peCoords[i * 4 + 2] = cx2;
      this.peCoords[i * 4 + 3] = cy2;
      this.peStep[i] = 0;
      this.peData[i] = 0;
    }
    this.events.push({ type: "power", player: p, power: pw.def.id, cx: tx, cy: ty });
    return true;
  }
}

/** A recorded command log: the turns that contained commands. */
export interface ReplayTurn {
  tick: number;
  commands: Command[];
}

/**
 * Headless replay: build a Sim from `seed`, feed the logged turns and run `ticks` ticks.
 * Returns the final state hash. Used by tests, CI cross-browser checks and (later)
 * ranked server-side validation in Node.
 */
export function runReplay(
  seed: number,
  turns: readonly ReplayTurn[],
  ticks: number,
  config: Omit<SimConfig, "seed"> = {},
): number {
  const sim = new Sim({ ...config, seed });
  for (const t of turns) sim.enqueue(t.tick, t.commands);
  sim.run(ticks);
  return sim.stateHash();
}
