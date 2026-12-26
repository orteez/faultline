/**
 * Which way each entity looks, derived on the render side: the snapshot carries no heading. An engaged entity
 * faces its target, a moving one faces where it is going, and anything else keeps its last heading. Pure,
 * three-free. Yaw is radians about +Y; 0 looks along +Z, the models' forward.
 */
import { MAX_ENTITIES } from "@faultline/sim";

/** Movement (m) before the heading follows it: smaller shuffles (unit separation) leave it alone. */
export const MOVE_THRESHOLD = 0.3;
/** A jump this long (m) is a different entity, or one seen again after fog. */
const JUMP = 6;
/** Turn rate (rad/s). */
export const TURN_RATE = 9;

export function yawTowards(dx: number, dz: number): number {
  return Math.atan2(dx, dz);
}

/** `current` turned towards `target` the short way round, by at most `step` radians. */
export function turn(current: number, target: number, step: number): number {
  const d = Math.atan2(Math.sin(target - current), Math.cos(target - current));
  return Math.abs(d) <= step ? target : current + Math.sign(d) * step;
}

export class Facing {
  private readonly yaw = new Float32Array(MAX_ENTITIES);
  private readonly goal = new Float32Array(MAX_ENTITIES);
  private readonly x = new Float32Array(MAX_ENTITIES);
  private readonly z = new Float32Array(MAX_ENTITIES);
  private readonly kind = new Int32Array(MAX_ENTITIES).fill(-1);

  /** The last heading of entity `id`, also after it is gone. */
  last(id: number): number {
    return this.yaw[id] ?? 0;
  }

  /**
   * The heading of entity `id` this frame. `kind` identifies what the id holds (a recycled id starts over), `rest`
   * is the heading of a newcomer, and `aimX`/`aimZ` the position of its target (NaN when it has none).
   */
  update(
    id: number,
    kind: number,
    x: number,
    z: number,
    aimX: number,
    aimZ: number,
    rest: number,
    dt: number,
    rate = TURN_RATE,
  ): number {
    if (id < 0 || id >= MAX_ENTITIES) return rest;
    const dx = x - (this.x[id] as number);
    const dz = z - (this.z[id] as number);
    const moved = Math.hypot(dx, dz);
    const fresh = this.kind[id] !== kind || moved > JUMP;
    if (fresh) {
      this.kind[id] = kind;
      this.yaw[id] = this.goal[id] = rest;
      this.x[id] = x;
      this.z[id] = z;
    } else if (moved >= MOVE_THRESHOLD) {
      this.goal[id] = yawTowards(dx, dz);
      this.x[id] = x;
      this.z[id] = z;
    }
    const aimed = !Number.isNaN(aimX) && (aimX !== x || aimZ !== z);
    if (aimed) this.goal[id] = yawTowards(aimX - x, aimZ - z);
    const goal = this.goal[id] as number;
    const yaw = fresh && aimed ? goal : turn(this.yaw[id] as number, goal, rate * dt);
    this.yaw[id] = yaw;
    return yaw;
  }
}
