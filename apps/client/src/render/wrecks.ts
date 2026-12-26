/**
 * The last second of a destroyed unit or building: it topples, sinks and darkens while the blast covers it. Only
 * fed with deaths the player watched (`DeathWatcher`). Pure and three-free, a fixed pool.
 */
import { MotionClass } from "./unit-motion.ts";

export const MAX_WRECKS = 48;

export interface Wreck {
  active: boolean;
  age: number;
  life: number;
  cls: MotionClass;
  type: number;
  def: number;
  owner: number;
  x: number;
  z: number;
  yaw: number;
  /** Which way it falls: 1 or -1. */
  side: number;
  /** A timed structure that ran out sinks without toppling. */
  expired: boolean;
}

export interface WreckPose {
  /** Metres below (negative) where it stood. */
  drop: number;
  pitch: number;
  roll: number;
  /** Colour multiplier, 1 to about 0.3. */
  shade: number;
}

/** Seconds, by motion class. */
const LIFE = [1.4, 0.35, 0.7, 0.9, 0.8] as const;

export class Wrecks {
  reducedMotion = false;
  readonly list: Wreck[] = Array.from({ length: MAX_WRECKS }, () => ({
    active: false,
    age: 0,
    life: 1,
    cls: MotionClass.Static,
    type: 0,
    def: 0,
    owner: 0,
    x: 0,
    z: 0,
    yaw: 0,
    side: 1,
    expired: false,
  }));
  private next = 0;

  clear(): void {
    for (const w of this.list) w.active = false;
  }

  add(
    cls: MotionClass,
    type: number,
    def: number,
    owner: number,
    x: number,
    z: number,
    yaw: number,
    expired: boolean,
  ): void {
    const w = this.list[this.next] as Wreck;
    this.next = (this.next + 1) % MAX_WRECKS;
    Object.assign(w, { active: true, age: 0, life: LIFE[cls], cls, type, def, owner, x, z, yaw, expired });
    w.side = (Math.floor(x * 7 + z * 13) & 1) === 0 ? 1 : -1;
  }

  advance(dt: number): void {
    for (const w of this.list) {
      if (!w.active) continue;
      w.age += dt;
      if (w.age >= w.life) w.active = false;
    }
  }

  /** `height` is how far the model reaches above where it stands (m); `hover` how far it flies above ground. */
  pose(out: WreckPose, w: Wreck, height: number, hover: number): WreckPose {
    const t = Math.min(1, w.age / w.life);
    const fall = t * t;
    const calm = this.reducedMotion || w.expired;
    out.shade = 1 - 0.7 * Math.min(1, t * 2);
    out.pitch = 0;
    out.roll = 0;
    out.drop = -fall * height;
    if (w.cls === MotionClass.Static) {
      if (calm) return out;
      out.roll = w.side * fall * 0.28 + Math.sin(w.age * 47) * 0.025 * (1 - t);
      out.pitch = fall * 0.12;
    } else if (w.cls === MotionClass.Air) {
      out.drop = -fall * (hover + height * 0.3);
      if (!calm) out.roll = w.side * t * 2.4;
    } else {
      // Thrown up, then down on its side.
      if (!calm) {
        out.roll = w.side * Math.min(1, t * 2.2) * 0.9;
        out.drop = Math.sin(Math.min(1, t * 2) * Math.PI) * 0.5 - fall * height;
      }
    }
    return out;
  }
}
