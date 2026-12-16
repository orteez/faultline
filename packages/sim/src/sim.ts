/**
 * The deterministic simulation. One `step()` = one 50 ms tick.
 *
 * System order (fixed; part of the sim contract):
 *   1. commands   — apply this tick's commands in the order given (relay order)
 *   2. movement   — entities in ascending id order
 *   3. economy    — per-player income in ascending player order
 *   4. tick++
 */
import { div, fromRatio, length, mul, Rng } from "@faultline/fixed";
import { type Command, CommandKind, NO_UNIT } from "@faultline/protocol";
import { MAX_HEIGHT, MAX_PLAYERS, SIM_VERSION } from "./constants.ts";
import { EntityType } from "./entities.ts";
import { fnv1aInt, fnv1aView } from "./hash.ts";
import { cellsInSquare, inBounds } from "./heightfield.ts";
import { generateTerrain, spawnStartingEntities } from "./mapgen.ts";
import { applyTerraform, type TerraformReason } from "./terraform.ts";
import { World } from "./world.ts";

export interface SimConfig {
  seed: number;
  /** Cells; multiple of 16. Default 128. */
  width?: number;
  /** Cells; multiple of 16. Default 128. */
  height?: number;
  /** Default 2. */
  players?: number;
  /** Starting supply per player (whole units). Default 400. */
  startingSupply?: number;
  /** Charge supply for terraform commands. Default true. */
  chargeTerraform?: boolean;
}

export type SimEvent = {
  type: "terraform";
  player: number;
  cx: number;
  cy: number;
  radius: number;
  delta: number;
  ok: boolean;
  reason: TerraformReason;
  cost: number;
};

/** Largest terraform brush accepted from a command (Chebyshev radius). */
export const MAX_COMMAND_RADIUS = 8;
/** Base income: 8 Supply/s (GDD) at 20 Hz, Q16.16 per tick. */
export const INCOME_PER_TICK = fromRatio(8, 20);

export class Sim {
  readonly world: World;
  readonly config: Readonly<Required<SimConfig>>;
  readonly version = SIM_VERSION;
  tick = 0;
  /** Events produced by the most recent step(). */
  events: SimEvent[] = [];
  private readonly rng: Rng;
  /** Per-system PRNG streams (fork ids are part of the sim contract). */
  readonly rngs: { readonly map: Rng; readonly disasters: Rng; readonly combat: Rng };
  /** Pending commands keyed by tick (lookup only — never iterated). */
  private readonly queue = new Map<number, Command[]>();

  constructor(config: SimConfig) {
    this.config = {
      seed: config.seed >>> 0,
      width: config.width ?? 128,
      height: config.height ?? 128,
      players: config.players ?? 2,
      startingSupply: config.startingSupply ?? 400,
      chargeTerraform: config.chargeTerraform ?? true,
    };
    this.rng = new Rng(this.config.seed);
    this.rngs = { map: this.rng.fork(1), disasters: this.rng.fork(2), combat: this.rng.fork(3) };
    this.world = new World({ width: this.config.width, height: this.config.height, players: this.config.players });
    const info = generateTerrain(this.world, this.rngs.map);
    spawnStartingEntities(this.world, info);
    for (let p = 0; p < this.config.players; p++) this.world.supply[p] = (this.config.startingSupply << 16) | 0;
  }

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
    const cmds = commands ?? this.queue.get(this.tick) ?? [];
    this.queue.delete(this.tick);
    this.events = [];
    for (const c of cmds) this.applyCommand(c);
    this.movementSystem();
    this.economySystem();
    this.tick++;
  }

  run(ticks: number): void {
    for (let i = 0; i < ticks; i++) this.step();
  }

  /** FNV-1a 32 over every piece of deterministic state. */
  stateHash(): number {
    const w = this.world;
    const e = w.entities;
    const n = e.highWater;
    let h = fnv1aInt(SIM_VERSION);
    h = fnv1aInt(this.tick, h);
    h = fnv1aView(w.heights, h);
    h = fnv1aView(w.terrain, h);
    h = fnv1aView(w.flags, h);
    h = fnv1aView(w.anchor, h);
    h = fnv1aView(w.supply, h);
    h = fnv1aView(e.allocatorState(), h);
    h = fnv1aView(e.freeList(), h);
    h = fnv1aView(e.alive.subarray(0, n), h);
    h = fnv1aView(e.gen.subarray(0, n), h);
    h = fnv1aView(e.type.subarray(0, n), h);
    h = fnv1aView(e.owner.subarray(0, n), h);
    h = fnv1aView(e.hp.subarray(0, n), h);
    h = fnv1aView(e.posX.subarray(0, n), h);
    h = fnv1aView(e.posY.subarray(0, n), h);
    h = fnv1aView(e.targetX.subarray(0, n), h);
    h = fnv1aView(e.targetY.subarray(0, n), h);
    h = fnv1aView(e.moving.subarray(0, n), h);
    h = fnv1aView(e.speed.subarray(0, n), h);
    for (const r of [this.rng, this.rngs.map, this.rngs.disasters, this.rngs.combat])
      for (const s of r.getState()) h = fnv1aInt(s, h);
    return h >>> 0;
  }

  // ------------------------------------------------------------------ commands

  private ownsUnit(player: number, id: number): boolean {
    const e = this.world.entities;
    return e.isAlive(id) && e.owner[id] === player && e.type[id] !== EntityType.Hub;
  }

  private applyCommand(cmd: Command): void {
    if (cmd.player >= this.config.players || cmd.player >= MAX_PLAYERS) return;
    const e = this.world.entities;
    switch (cmd.kind) {
      case CommandKind.Move: {
        const maxX = this.world.width * 2 * 65536 - 1;
        const maxY = this.world.height * 2 * 65536 - 1;
        const tx = cmd.x < 0 ? 0 : Math.min(cmd.x, maxX);
        const ty = cmd.y < 0 ? 0 : Math.min(cmd.y, maxY);
        for (const id of cmd.units) {
          if (!this.ownsUnit(cmd.player, id)) continue;
          e.targetX[id] = tx;
          e.targetY[id] = ty;
          e.moving[id] = 1;
        }
        return;
      }
      case CommandKind.Stop:
        for (const id of cmd.units) if (this.ownsUnit(cmd.player, id)) e.moving[id] = 0;
        return;
      case CommandKind.Terraform: {
        const radius = Math.min(cmd.radius, MAX_COMMAND_RADIUS);
        const delta = Math.max(-MAX_HEIGHT, Math.min(MAX_HEIGHT, cmd.delta));
        const ev: SimEvent = {
          type: "terraform",
          player: cmd.player,
          cx: cmd.cx,
          cy: cmd.cy,
          radius,
          delta,
          ok: false,
          reason: "out_of_bounds",
          cost: 0,
        };
        if (cmd.unit !== NO_UNIT && !(this.ownsUnit(cmd.player, cmd.unit) && e.type[cmd.unit] === EntityType.Dozer)) {
          ev.reason = "empty";
        } else if (inBounds(this.world, cmd.cx, cmd.cy)) {
          const res = applyTerraform(this.world, cellsInSquare(this.world, cmd.cx, cmd.cy, radius), delta, {
            player: cmd.player,
            charge: this.config.chargeTerraform,
          });
          ev.ok = res.ok;
          ev.reason = res.reason;
          ev.cost = res.cost;
        }
        this.events.push(ev);
        return;
      }
      case CommandKind.Attack:
      case CommandKind.Build:
      case CommandKind.Train:
      case CommandKind.CastPower:
        // v0.2+: combat, base sockets, production and leader powers.
        return;
    }
  }

  // ------------------------------------------------------------------ systems

  private movementSystem(): void {
    const e = this.world.entities;
    for (let id = 0; id < e.highWater; id++) {
      if (!e.alive[id] || !e.moving[id]) continue;
      const dx = (e.targetX[id] - e.posX[id]) | 0;
      const dy = (e.targetY[id] - e.posY[id]) | 0;
      const dist = length(dx, dy);
      const sp = e.speed[id];
      if (dist <= sp || dist === 0) {
        e.posX[id] = e.targetX[id];
        e.posY[id] = e.targetY[id];
        e.moving[id] = 0;
        continue;
      }
      e.posX[id] = (e.posX[id] + div(mul(dx, sp), dist)) | 0;
      e.posY[id] = (e.posY[id] + div(mul(dy, sp), dist)) | 0;
    }
  }

  private economySystem(): void {
    for (let p = 0; p < this.config.players; p++) this.world.supply[p] = (this.world.supply[p] + INCOME_PER_TICK) | 0;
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
