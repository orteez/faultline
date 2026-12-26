/**
 * What happened between two render snapshots that deserves an effect. Pure and three-free.
 *
 * The sim has no death event, and it needs none: an entity leaves the snapshot only when the sim destroys it (there
 * is no transport or garrison; fog hides entities after the snapshot, on this side). So deaths are read from the
 * unfiltered snapshot, and `sees` decides whether the player was watching.
 */
import { BUILDINGS, type DamageType, POWERS, UNITS } from "@faultline/content";
import { DEFAULT_TUNING, EntityType, MAX_ENTITIES, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField } from "@faultline/sim";
import { BlastSize } from "./combat-fx-sim.ts";
import type { EntityInterpolator } from "./interpolation.ts";

/** A longer gap between snapshots is a catch-up, seek or stall: what vanished in it is old news. */
export const MAX_GAP_TICKS = 20;
/** Metres a vehicle drives per dust puff. */
export const DUST_SPACING_M = 0.75;
/** A longer step between two frames is a jump, not driving. */
const MAX_STEP_M = 5;

/** Ticks a power-spawned structure lasts, by building index. */
const LIFETIME_BY_BUILDING: ReadonlyMap<number, number> = new Map(
  POWERS.flatMap((p) =>
    p.effects.flatMap((e) => {
      if (e.kind !== "spawn" || e.lifetimeTicks <= 0) return [];
      const i = BUILDINGS.findIndex((b) => b.id === e.what);
      return i < 0 ? [] : [[i, e.lifetimeTicks] as const];
    }),
  ),
);

export function blastSize(type: number, def: number): BlastSize {
  if (type === EntityType.Hub) return BlastSize.Hub;
  if (type === EntityType.Building) return BlastSize.Building;
  const unit = UNITS[def];
  if (!unit) return BlastSize.Infantry;
  if (unit.role === "super" || unit.armor === "air") return BlastSize.Heavy;
  return unit.armor === "infantry" ? BlastSize.Infantry : BlastSize.Vehicle;
}

export function damageTypeOf(type: number, def: number): DamageType {
  if (type === EntityType.Unit || type === EntityType.Dozer) return UNITS[def]?.damageType ?? "ballistic";
  const id = BUILDINGS[def]?.id;
  return (id === undefined ? undefined : DEFAULT_TUNING.structureWeapons[id]?.damageType) ?? "ballistic";
}

export interface Death {
  id: number;
  x: number;
  z: number;
  type: number;
  def: number;
  owner: number;
  /** A timed structure that ran out, not one that was destroyed. */
  expired: boolean;
}

export class DeathWatcher {
  private readonly type = new Uint8Array(MAX_ENTITIES);
  private readonly def = new Uint16Array(MAX_ENTITIES);
  private readonly owner = new Uint8Array(MAX_ENTITIES);
  private readonly x = new Float32Array(MAX_ENTITIES);
  private readonly z = new Float32Array(MAX_ENTITIES);
  /** Whether the player was watching it in the last snapshot. */
  private readonly seen = new Uint8Array(MAX_ENTITIES);
  /** Tick it first appeared, or -1 when it was already there. */
  private readonly born = new Int32Array(MAX_ENTITIES);
  /** The observation each id was last present in. */
  private readonly stamp = new Uint32Array(MAX_ENTITIES);
  private ids = new Uint16Array(MAX_ENTITIES);
  private before = new Uint16Array(MAX_ENTITIES);
  private count = 0;
  private serial = 0;
  private tick = -1;
  private readonly death: Death = { id: 0, x: 0, z: 0, type: 0, def: 0, owner: 0, expired: false };

  /** Forget everything: nothing missing from the next snapshot counts as a death. */
  reset(): void {
    this.count = 0;
    this.tick = -1;
    this.serial += 2;
  }

  /**
   * Takes the unfiltered snapshot being drawn. `onDeath` gets each watched entity that has been destroyed since the
   * last one; the object is reused.
   */
  observe(
    snapshot: Int32Array,
    sees: (owner: number, x: number, z: number) => boolean,
    onDeath: (death: Readonly<Death>) => void,
  ): void {
    const tick = snapshot[0] as number;
    if (tick === this.tick) return;
    const known = this.tick >= 0 && tick > this.tick && tick - this.tick <= MAX_GAP_TICKS;
    if (!known) this.reset();
    const last = this.serial;
    const now = ++this.serial;
    const previous = this.ids;
    const previousCount = this.count;
    this.ids = this.before;
    this.before = previous;

    const n = snapshot[1] as number;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      const id = snapshot[o + SnapField.Id] as number;
      const type = snapshot[o + SnapField.Type] as number;
      const def = snapshot[o + SnapField.Def] as number;
      const owner = snapshot[o + SnapField.Owner] as number;
      const x = (snapshot[o + SnapField.X] as number) / 65536;
      const z = (snapshot[o + SnapField.Y] as number) / 65536;
      const same =
        known && this.stamp[id] === last && this.type[id] === type && this.def[id] === def && this.owner[id] === owner;
      if (!same) {
        // The id was reused between two snapshots: its old holder is gone.
        if (known && this.stamp[id] === last) this.report(id, tick, onDeath);
        this.born[id] = known ? tick : -1;
        this.type[id] = type;
        this.def[id] = def;
        this.owner[id] = owner;
      }
      this.x[id] = x;
      this.z[id] = z;
      this.seen[id] = sees(owner, x, z) ? 1 : 0;
      this.stamp[id] = now;
      this.ids[count++] = id;
    }
    this.count = count;
    if (known) {
      for (let i = 0; i < previousCount; i++) {
        const id = previous[i] as number;
        if (this.stamp[id] !== now) this.report(id, tick, onDeath);
      }
    }
    this.tick = tick;
  }

  private report(id: number, tick: number, onDeath: (death: Readonly<Death>) => void): void {
    if (this.seen[id] === 0) return;
    const d = this.death;
    d.id = id;
    d.x = this.x[id] as number;
    d.z = this.z[id] as number;
    d.type = this.type[id] as number;
    d.def = this.def[id] as number;
    d.owner = this.owner[id] as number;
    const lifetime = d.type === EntityType.Building ? LIFETIME_BY_BUILDING.get(d.def) : undefined;
    const born = this.born[id] as number;
    d.expired = lifetime !== undefined && born >= 0 && tick - born >= lifetime - 2;
    onDeath(d);
  }
}

/** Calls for a dust puff behind each ground vehicle that drives, from the snapshot the player sees. */
export class DustTrails {
  private readonly x = new Float32Array(MAX_ENTITIES);
  private readonly z = new Float32Array(MAX_ENTITIES);
  private readonly driven = new Float32Array(MAX_ENTITIES);
  private readonly stamp = new Uint32Array(MAX_ENTITIES);
  private serial = 1;

  reset(): void {
    this.serial += 2;
  }

  observe(
    snapshot: Int32Array,
    interp: EntityInterpolator,
    onWater: (x: number, z: number) => boolean,
    onPuff: (x: number, z: number, dx: number, dz: number) => void,
  ): void {
    const last = this.serial;
    const now = ++this.serial;
    const n = snapshot[1] as number;
    for (let i = 0; i < n; i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      const type = snapshot[o + SnapField.Type] as number;
      if (type !== EntityType.Unit && type !== EntityType.Dozer) continue;
      if (UNITS[snapshot[o + SnapField.Def] as number]?.armor !== "vehicle") continue;
      const id = snapshot[o + SnapField.Id] as number;
      const x = interp.x[i] as number;
      const z = interp.z[i] as number;
      const dx = x - (this.x[id] as number);
      const dz = z - (this.z[id] as number);
      const step = Math.sqrt(dx * dx + dz * dz);
      const known = this.stamp[id] === last && step <= MAX_STEP_M;
      this.x[id] = x;
      this.z[id] = z;
      this.stamp[id] = now;
      if (!known) {
        // Ids spread the first puffs out, so a column does not puff in step.
        this.driven[id] = ((id * 7) % 10) * 0.1 * DUST_SPACING_M;
        continue;
      }
      const driven = (this.driven[id] as number) + step;
      if (driven < DUST_SPACING_M || step < 0.001) {
        this.driven[id] = driven;
        continue;
      }
      this.driven[id] = 0;
      if (!onWater(x, z)) onPuff(x - (dx / step) * 1.3, z - (dz / step) * 1.3, dx / step, dz / step);
    }
  }
}
