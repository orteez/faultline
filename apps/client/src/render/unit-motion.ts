/**
 * Procedural unit motion: walk bob, tilt on slopes, recoil and hit flash. Derived from what is drawn (positions,
 * headings, hit points, shots) and never fed back. Pure, three-free, fixed-size, and allocation-free per frame.
 */
import { UNITS } from "@faultline/content";
import { EntityType, MAX_ENTITIES } from "@faultline/sim";
import type { GroundSampler } from "./units-renderer.ts";

export const MotionClass = { Static: 0, Infantry: 1, Vehicle: 2, Walker: 3, Air: 4 } as const;
export type MotionClass = (typeof MotionClass)[keyof typeof MotionClass];

export function motionClass(type: number, def: number): MotionClass {
  if (type === EntityType.Dozer) return MotionClass.Vehicle;
  if (type !== EntityType.Unit) return MotionClass.Static;
  const unit = UNITS[def];
  if (!unit || unit.armor === "infantry") return MotionClass.Infantry;
  if (unit.armor === "air") return MotionClass.Air;
  return unit.role === "antiAir" || unit.role === "super" ? MotionClass.Walker : MotionClass.Vehicle;
}

/** Turn rate (rad/s) by class: heavy things swing round, soldiers snap. */
export const TURN_BY_CLASS = [6, 12, 5, 4, 5] as const;
/** Metres driven per bob cycle, bob height (m) and side-to-side roll (rad). */
const STRIDE = [1, 1.1, 1.6, 3.2, 1] as const;
const BOB = [0, 0.16, 0.05, 0.22, 0] as const;
const SWAY = [0, 0.07, 0.015, 0.06, 0] as const;
/** How far a shot throws it back (m), and lifts its nose (rad). */
const KICK = [0.18, 0.12, 0.38, 0.24, 0.12] as const;
const KICK_PITCH = [0, 0, 0.09, 0.04, 0] as const;

const MAX_TILT = 0.4;
const JUMP = 6;
/** A hit flashes for this long, and one entity flashes no more than three times a second. */
export const FLASH_S = 0.14;
export const FLASH_GAP_S = 0.34;

export interface Pose {
  /** Drawn position: recoil and bob included; `y` is the eased ground height, without the model's own offset. */
  x: number;
  y: number;
  z: number;
  /** Positive pitch puts the nose down; positive roll lifts the model's +X side. */
  pitch: number;
  roll: number;
  /** 0..1. */
  flash: number;
}

const clamp = (v: number, limit: number): number => Math.min(limit, Math.max(-limit, v));

export class UnitMotion {
  reducedMotion = false;
  private readonly kind = new Int32Array(MAX_ENTITIES).fill(-1);
  private readonly x = new Float32Array(MAX_ENTITIES);
  private readonly z = new Float32Array(MAX_ENTITIES);
  private readonly y = new Float32Array(MAX_ENTITIES);
  private readonly pitch = new Float32Array(MAX_ENTITIES);
  private readonly roll = new Float32Array(MAX_ENTITIES);
  private readonly yaw = new Float32Array(MAX_ENTITIES);
  private readonly phase = new Float32Array(MAX_ENTITIES);
  private readonly gait = new Float32Array(MAX_ENTITIES);
  private readonly recoil = new Float32Array(MAX_ENTITIES);
  private readonly hp = new Int32Array(MAX_ENTITIES);
  private readonly flash = new Float32Array(MAX_ENTITIES);
  private readonly quiet = new Float32Array(MAX_ENTITIES);
  private readonly age = new Float32Array(MAX_ENTITIES);

  /** Forget everyone: the next frame eases nothing from what was before. */
  reset(): void {
    this.kind.fill(-1);
  }

  /** Entity `id` fired. */
  fire(id: number): void {
    if (id >= 0 && id < MAX_ENTITIES) this.recoil[id] = 1;
  }

  /** Writes how entity `id` stands this frame into `out`. `kind` tells a recycled id from its old holder. */
  pose(
    out: Pose,
    id: number,
    kind: number,
    cls: MotionClass,
    x: number,
    z: number,
    yaw: number,
    hp: number,
    ground: GroundSampler,
    dt: number,
  ): Pose {
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    let pitch = 0;
    let roll = 0;
    const tilts = cls === MotionClass.Vehicle || cls === MotionClass.Walker;
    if (tilts) {
      // Half the hull's length and width; a walker's legs take up most of a slope.
      const half = 1.2;
      const share = cls === MotionClass.Walker ? 0.4 : 1;
      const front = ground(x + fx * half, z + fz * half);
      const back = ground(x - fx * half, z - fz * half);
      const right = ground(x + fz * half, z - fx * half);
      const left = ground(x - fz * half, z + fx * half);
      pitch = clamp(-Math.atan2(front - back, half * 2), MAX_TILT) * share;
      roll = clamp(Math.atan2(right - left, half * 2), MAX_TILT) * share;
    }
    const height = ground(x, z);

    const step = Math.hypot(x - (this.x[id] as number), z - (this.z[id] as number));
    const fresh = this.kind[id] !== kind || step > JUMP;
    if (fresh) {
      this.kind[id] = kind;
      this.y[id] = height;
      this.pitch[id] = pitch;
      this.roll[id] = roll;
      this.yaw[id] = yaw;
      this.hp[id] = hp;
      this.phase[id] = 0;
      this.gait[id] = 0;
      this.recoil[id] = 0;
      this.flash[id] = 0;
      this.quiet[id] = 0;
      this.age[id] = 0;
    }
    const ease = 1 - Math.exp(-14 * dt);
    const y = (this.y[id] as number) + (height - (this.y[id] as number)) * ease;
    this.y[id] = y;
    pitch = (this.pitch[id] as number) + (pitch - (this.pitch[id] as number)) * ease;
    this.pitch[id] = pitch;
    roll = (this.roll[id] as number) + (roll - (this.roll[id] as number)) * ease;
    this.roll[id] = roll;

    // The gait fades in and out, so a unit that stops settles instead of freezing mid-hop.
    const moving = !fresh && dt > 0 && step / dt > 0.4;
    const gait = (this.gait[id] as number) + ((moving ? 1 : 0) - (this.gait[id] as number)) * (1 - Math.exp(-10 * dt));
    this.gait[id] = gait;
    const phase = (this.phase[id] as number) + (fresh ? 0 : (step / (STRIDE[cls] as number)) * Math.PI);
    this.phase[id] = phase % (Math.PI * 2);
    this.x[id] = x;
    this.z[id] = z;
    const age = (this.age[id] as number) + (fresh ? 0 : dt);
    this.age[id] = age;

    let lift = 0;
    let sway = 0;
    if (!this.reducedMotion) {
      lift = Math.abs(Math.sin(phase)) * (BOB[cls] as number) * gait;
      sway = Math.sin(phase) * (SWAY[cls] as number) * gait;
      if (cls === MotionClass.Air) {
        lift = Math.sin(age * 2.1) * 0.18;
        const turned =
          dt > 0
            ? Math.atan2(Math.sin(yaw - (this.yaw[id] as number)), Math.cos(yaw - (this.yaw[id] as number))) / dt
            : 0;
        sway = clamp(turned * 0.09, 0.35);
        pitch += 0.12 * gait;
      }
    }
    this.yaw[id] = yaw;

    const recoil = this.recoil[id] as number;
    this.recoil[id] = recoil * Math.exp(-11 * dt);
    const back = recoil * (KICK[cls] as number);

    let flash = Math.max(0, (this.flash[id] as number) - dt / FLASH_S);
    const quiet = Math.max(0, (this.quiet[id] as number) - dt);
    this.quiet[id] = quiet;
    if (hp < (this.hp[id] as number) && quiet === 0) {
      flash = 1;
      this.quiet[id] = FLASH_GAP_S;
    }
    this.flash[id] = flash;
    this.hp[id] = hp;

    out.x = x - fx * back;
    out.y = y + lift;
    out.z = z - fz * back;
    out.pitch = pitch - recoil * (KICK_PITCH[cls] as number);
    out.roll = roll + sway;
    out.flash = flash;
    return out;
  }
}
