/**
 * BotView: the read-only observation a bot gets. With fog of war on (ADR-0033), enemies the
 * bot's team cannot see are hidden from it; terrain is always known. Bots must not mutate the
 * world and can only act by returning Commands, which travel the same path as player input.
 */
import {
  CELL_POS_SHIFT,
  type CompiledPower,
  EntityType,
  NO_ENTITY,
  Order,
  PROD_QUEUE_MAX,
  type Sim,
  SLOTS_PER_HUB,
  SOCKETS_PER_HUB,
  UnitFlag,
} from "@faultline/sim";

export interface CellPoint {
  x: number;
  y: number;
}

/** Ticks a fully explored map is searched from one point before moving to the next. */
const SCOUT_ROTATE_TICKS = 1200;

/**
 * Enemy hubs each bot has seen (hub id → cell). Bot memory, not sim state: it is kept here
 * because hosts may build a new BotView for every think.
 */
const hubMemory = new WeakMap<Sim, Map<number, Map<number, CellPoint>>>();

export class BotView {
  readonly sim: Sim;
  readonly player: number;

  constructor(sim: Sim, player: number) {
    this.sim = sim;
    this.player = player;
  }

  get tick(): number {
    return this.sim.tick;
  }
  get team(): number {
    return this.sim.players.team[this.player];
  }
  get faction(): number {
    return this.sim.players.faction[this.player];
  }
  /** Whole Supply. */
  get supply(): number {
    return Math.floor(this.sim.world.supply[this.player] / 65536);
  }
  get pop(): number {
    return this.sim.players.popUsed[this.player];
  }
  get popCap(): number {
    return this.sim.popCapOf(this.player);
  }
  get tier(): number {
    return this.sim.players.tier[this.player];
  }
  get upgrading(): boolean {
    return this.sim.players.upgradeLeft[this.player] > 0;
  }
  get power(): number {
    return this.sim.players.power[this.player];
  }
  get lp(): number {
    return this.sim.players.lp[this.player];
  }
  /** Whole Command Energy. */
  get ce(): number {
    return Math.floor(this.sim.players.ce[this.player] / 65536);
  }
  get width(): number {
    return this.sim.world.width;
  }
  get height(): number {
    return this.sim.world.height;
  }

  get fog(): boolean {
    return this.sim.vis.enabled;
  }

  /** My team currently sees entity `id` (always true with fog off). */
  canSee(id: number): boolean {
    return this.sim.canSeeEntity(this.team, id);
  }

  isCellVisible(x: number, y: number): boolean {
    return this.sim.vis.has(this.team, y * this.sim.world.width + x);
  }

  cellOf(id: number): CellPoint {
    const e = this.sim.world.entities;
    return { x: e.posX[id] >> CELL_POS_SHIFT, y: e.posY[id] >> CELL_POS_SHIFT };
  }

  heightAt(x: number, y: number): number {
    return this.sim.world.heights[y * this.sim.world.width + x];
  }

  private collect(pred: (id: number) => boolean): number[] {
    const e = this.sim.world.entities;
    const out: number[] = [];
    for (let id = 0; id < e.highWater; id++) if (e.alive[id] && pred(id)) out.push(id);
    return out;
  }

  myUnits(): number[] {
    const e = this.sim.world.entities;
    return this.collect((id) => e.owner[id] === this.player && e.isUnit(id));
  }

  /** Units that can fight (damage > 0). */
  myArmy(): number[] {
    const e = this.sim.world.entities;
    const c = this.sim.content;
    return this.collect((id) => e.owner[id] === this.player && e.isUnit(id) && c.uDamage[e.def[id]] > 0);
  }

  myDozers(): number[] {
    const e = this.sim.world.entities;
    return this.collect((id) => e.owner[id] === this.player && e.type[id] === EntityType.Dozer);
  }

  myHubs(complete = true): number[] {
    const e = this.sim.world.entities;
    return this.collect(
      (id) => e.owner[id] === this.player && e.type[id] === EntityType.Hub && (!complete || e.buildLeft[id] === 0),
    );
  }

  /** My buildings of a def id (or all), optionally only completed ones. */
  myBuildings(defId?: string, complete = false): number[] {
    const e = this.sim.world.entities;
    const b = defId === undefined ? -1 : (this.sim.content.buildingIndex.get(defId) ?? -2);
    return this.collect(
      (id) =>
        e.owner[id] === this.player &&
        e.type[id] === EntityType.Building &&
        (b === -1 || e.def[id] === b) &&
        (!complete || e.buildLeft[id] === 0),
    );
  }

  /** Enemy hubs in sight. */
  enemyHubs(): number[] {
    const e = this.sim.world.entities;
    return this.collect((id) => e.team[id] !== this.team && e.type[id] === EntityType.Hub && this.canSee(id));
  }

  enemyUnits(): number[] {
    const e = this.sim.world.entities;
    return this.collect((id) => e.team[id] !== this.team && e.isUnit(id) && this.canSee(id));
  }

  /**
   * Fog only: cells of enemy hubs seen earlier and not currently in sight. A hub is forgotten
   * once its cell is seen without it.
   */
  rememberedEnemyHubs(): CellPoint[] {
    let players = hubMemory.get(this.sim);
    if (!players) {
      players = new Map();
      hubMemory.set(this.sim, players);
    }
    let hubs = players.get(this.player);
    if (!hubs) {
      hubs = new Map();
      players.set(this.player, hubs);
    }
    for (const id of this.enemyHubs()) hubs.set(id, this.cellOf(id));
    const out: CellPoint[] = [];
    for (const [id, c] of hubs) {
      if (!this.isCellVisible(c.x, c.y)) out.push(c);
      else if (!this.sim.world.entities.isAlive(id)) hubs.delete(id);
    }
    return out;
  }

  /**
   * Fog only: where to look for an enemy when none is known. Uses public map knowledge
   * (mirrored start positions and expansion pads), unexplored places first.
   */
  scoutTarget(home: CellPoint): CellPoint {
    const mx = this.width - 1 - home.x;
    const my = this.height - 1 - home.y;
    const pads = this.pads()
      .map((p) => ({ x: p.x, y: p.y }))
      .sort(
        (a, b) => (a.x - mx) ** 2 + (a.y - my) ** 2 - ((b.x - mx) ** 2 + (b.y - my) ** 2) || a.y - b.y || a.x - b.x,
      );
    const spots = [{ x: mx, y: my }, { x: mx, y: home.y }, { x: home.x, y: my }, ...pads];
    const unexplored = spots.find((s) => !this.sim.vis.hasExplored(this.team, s.y * this.width + s.x));
    if (unexplored) return unexplored;
    const unseen = spots.filter((s) => !this.isCellVisible(s.x, s.y));
    const pool = unseen.length > 0 ? unseen : spots;
    return pool[Math.floor(this.tick / SCOUT_ROTATE_TICKS) % pool.length];
  }

  isIdle(id: number): boolean {
    const e = this.sim.world.entities;
    return e.order[id] === Order.Idle && !e.moving[id];
  }

  isFlying(id: number): boolean {
    return (this.sim.content.uFlags[this.sim.world.entities.def[id]] & UnitFlag.Flying) !== 0;
  }

  /** Total Supply cost of my alive army. */
  armyValue(): number {
    const e = this.sim.world.entities;
    const c = this.sim.content;
    let v = 0;
    for (const id of this.myArmy()) v += c.uCost[e.def[id]];
    return v;
  }

  /** First free slot of a hub: "socket" (0..4) or "turret" (5..8); -1 if none. */
  freeSlot(hub: number, kind: "socket" | "turret"): number {
    const from = kind === "socket" ? 0 : SOCKETS_PER_HUB;
    const to = kind === "socket" ? SOCKETS_PER_HUB : SLOTS_PER_HUB;
    for (let s = from; s < to; s++) if (this.sim.socketAt(hub, s) === NO_ENTITY) return s;
    return -1;
  }

  buildingIndex(id: string): number {
    const i = this.sim.content.buildingIndex.get(id);
    if (i === undefined) throw new Error(`unknown building ${id}`);
    return i;
  }

  buildingCost(id: string): number {
    return this.sim.content.bCost[this.buildingIndex(id)];
  }

  /** My faction's unit index for a role (e.g. "mainTank"), or -1. */
  unitForRole(role: string): number {
    return this.sim.content.unitForRole(this.faction, role);
  }

  unitIndex(idOrRole: string): number {
    const i = this.sim.content.unitIndex.get(idOrRole);
    return i ?? this.unitForRole(idOrRole);
  }

  unitCost(u: number): number {
    return this.sim.content.uCost[u];
  }

  canAffordUnit(u: number): boolean {
    const c = this.sim.content;
    return (
      u >= 0 &&
      this.supply >= c.uCost[u] &&
      c.uTier[u] <= this.tier &&
      this.pop + c.uPop[u] <= this.popCap &&
      c.uFaction[u] === this.faction
    );
  }

  /** Producer building def id for a unit index. */
  producerOf(u: number): string {
    return this.sim.content.source.buildings[this.sim.content.uProducer[u]].id;
  }

  queueLength(building: number): number {
    return this.sim.world.entities.prodLen[building];
  }

  queueFree(building: number): number {
    return PROD_QUEUE_MAX - this.sim.world.entities.prodLen[building];
  }

  hasFreeNode(hub: number): boolean {
    return this.sim.freeNodeNear(hub) >= 0;
  }

  /** Reactors required for the next tier, or -1 at max tier. */
  reactorsForNextTier(): number {
    const t = this.tier;
    if (t >= 3) return -1;
    return this.sim.content.reactorsForTier[t] ?? 0;
  }

  /**
   * Control points as cells. A point centred on the line between two cells (the middle of an
   * even-sized map) is given as the cell on this player's side of it, so both sides stand as near.
   */
  controlPoints(): { i: number; x: number; y: number; owner: number }[] {
    const s = this.sim;
    const hub = this.myHubs(false)[0];
    const home = hub === undefined ? null : this.cellOf(hub);
    const cell = (q: number, from: number | undefined) => {
      const c = q >> CELL_POS_SHIFT;
      return (q & ((1 << CELL_POS_SHIFT) - 1)) === 0 && from !== undefined && from < c ? c - 1 : c;
    };
    const out = [];
    for (let i = 0; i < s.cpX.length; i++)
      out.push({ i, x: cell(s.cpX[i], home?.x), y: cell(s.cpY[i], home?.y), owner: s.cpOwner[i] });
    return out;
  }

  pads(): { i: number; x: number; y: number; claimed: boolean }[] {
    const s = this.sim;
    const out = [];
    for (let i = 0; i < s.padX.length; i++)
      out.push({ i, x: s.padX[i], y: s.padY[i], claimed: s.padHub[i] !== NO_ENTITY && this.canSee(s.padHub[i]) });
    return out;
  }

  /** Power available in slot (unlocked, off cooldown, enough CE)? */
  powerReady(slot: number): boolean {
    const s = this.sim;
    const leader = s.players.leader[this.player];
    if (leader < 0) return false;
    const pi = s.content.lPowers[leader * 4 + slot];
    if (pi < 0) return false;
    const pw = s.content.powers[pi];
    return (
      this.lp >= pw.unlockLp &&
      s.tick >= s.players.cooldownUntil[this.player * 4 + slot] &&
      s.players.ce[this.player] >= pw.ceCost * 65536
    );
  }

  /** Compiled power in a slot, or null. */
  powerDef(slot: number): CompiledPower | null {
    const s = this.sim;
    const leader = s.players.leader[this.player];
    if (leader < 0) return null;
    const pi = s.content.lPowers[leader * 4 + slot];
    return pi < 0 ? null : s.content.powers[pi];
  }

  centroid(ids: readonly number[]): CellPoint | null {
    if (ids.length === 0) return null;
    const e = this.sim.world.entities;
    let sx = 0;
    let sy = 0;
    for (const id of ids) {
      sx += e.posX[id] >> CELL_POS_SHIFT;
      sy += e.posY[id] >> CELL_POS_SHIFT;
    }
    return { x: Math.floor(sx / ids.length), y: Math.floor(sy / ids.length) };
  }

  /** Nearest of `ids` to (x, y) in cells, or -1. Ties → lower id. */
  nearest(ids: readonly number[], x: number, y: number): number {
    let best = -1;
    let bd = Number.POSITIVE_INFINITY;
    for (const id of ids) {
      const c = this.cellOf(id);
      const d = (c.x - x) ** 2 + (c.y - y) ** 2;
      if (d < bd) {
        bd = d;
        best = id;
      }
    }
    return best;
  }
}
