/**
 * Pooled 3D Disaster Atmosphere & Active Weather VFX (`apps/client/src/render/disaster-vfx.ts`).
 *
 * Pure Three/DOM-free `DisasterVfxSim` + profile lookup (`disasterVfxProfile`) paired with a
 * fixed-capacity four-layer `InstancedMesh` renderer (`DisasterVfx`).
 *
 * - Zero cost when idle: 0 visible instances / 0 draw calls when no disaster is active or warning,
 *   and zero per-frame allocations inside `update()`.
 * - Covers every disaster in `DISASTERS` (`earthquake`, `sandstorm`, `meteor_shower`, `flash_flood`,
 *   `volcano`) plus a safe fallback, using `@faultline/art-tokens` palettes and capping alpha at
 *   `VFX.maxAlphaOverUnits` so unit silhouettes and health bars stay crisp and readable.
 * - Complements `DisasterOverlay` (ADR-0041) without altering its static bone/ink zone border.
 */
import { BIOMES, FACTIONS, hexToRgb, LEADERS, LIGHT_RIG, type Rgb, toLinear, UI, VFX } from "@faultline/art-tokens";
import { DISASTERS } from "@faultline/content";
import { attribute, dot, float, max, normalWorld, oneMinus, step, uv, vec3 } from "three/tsl";
import {
  AdditiveBlending,
  type BufferGeometry,
  type Camera,
  DodecahedronGeometry,
  DoubleSide,
  DynamicDrawUsage,
  IcosahedronGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshBasicNodeMaterial,
  type Object3D,
  PlaneGeometry,
  Quaternion,
  RingGeometry,
  Vector3,
} from "three/webgpu";
import { CELL_SIZE } from "../terrain-mesh.ts";
import type { DisasterPlace, DisasterScene, DisasterStage, DisasterZone } from "./disaster-zone.ts";
import type { GroundSampler } from "./units-renderer.ts";

export const DISASTER_VFX_CAPACITY = {
  rings: 48,
  streaks: 192,
  plumes: 128,
  shimmers: 128,
} as const;

/** Largest float32 strictly <= `VFX.maxAlphaOverUnits` so Float32Array rounding never exceeds the cap. */
export const SAFE_MAX_ALPHA: number =
  Math.fround(VFX.maxAlphaOverUnits) > VFX.maxAlphaOverUnits
    ? Math.fround(VFX.maxAlphaOverUnits - 1e-6)
    : Math.fround(VFX.maxAlphaOverUnits);

export const DISASTER_RUMBLE_MAX = 0.65;
export const DISASTER_RUMBLE_RANGE_M = 130;

export type DisasterRumbleCallback = (intensity: number, x: number, z: number) => void;

/** Clamped, distance-attenuated camera micro-rumble amplitude (0 when `reducedMotion` is true). */
export function attenuateDisasterRumble(
  intensity: number,
  x: number,
  z: number,
  focusX: number,
  focusZ: number,
  viewDistance = 95,
  reducedMotion = false,
): number {
  if (reducedMotion || intensity <= 0) return 0;
  const range = Math.max(DISASTER_RUMBLE_RANGE_M, viewDistance * 1.35);
  const dist = Math.hypot(x - focusX, z - focusZ);
  if (dist >= range) return 0;
  return Math.min(DISASTER_RUMBLE_MAX, intensity * (1 - dist / range));
}

// ------------------------------------------------------------------ palettes & profiles (Three-free)

const linear = (hex: string): Rgb => toLinear(hexToRgb(hex));
const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
const clampAlpha = (a: number): number => Math.min(SAFE_MAX_ALPHA, Math.max(0, a));
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

const QUAKE_TERRACOTTA = linear(BIOMES.canyon.strata[2]);
const QUAKE_OCHRE = linear(BIOMES.canyon.strata[4]);
const QUAKE_EARTH = linear(BIOMES.canyon.dugEarth);
const QUAKE_SPARK = linear(LEADERS.terra.signature);

const SAND_AMBER = linear(BIOMES.canyon.strata[4]);
const SAND_GOLD = linear(BIOMES.canyon.strata[5]);
const SAND_HAZE = mixRgb(linear(BIOMES.canyon.strata[3]), linear(LEADERS.terra.core), 0.35);
const SAND_GLINT = linear(LEADERS.terra.core);

const METEOR_BOLT = mixRgb(linear(FACTIONS.vanguard.primary), linear(LEADERS.rook.core), 0.55);
const METEOR_FLAME = linear(LEADERS.rook.signature);
const METEOR_CRYSTAL = linear(BIOMES.canyon.terrain.crystal);
const METEOR_GOLD = linear(LEADERS.kade.signature);
const METEOR_SMOKE = mixRgb(linear(LEADERS.rook.residue), linear(BIOMES.canyon.dugEarth), 0.5);

const FLOOD_TURQUOISE = linear(BIOMES.canyon.terrain.water);
const FLOOD_AQUA = mixRgb(linear(LEADERS.mara.signature), linear(LEADERS.mara.core), 0.45);
const FLOOD_FOAM = mixRgb(linear(BIOMES.snow.terrain.water), linear(LEADERS.mara.core), 0.5);
const FLOOD_MIST = mixRgb(linear(BIOMES.marsh.terrain.water), linear(LEADERS.mara.core), 0.35);

const VOLCANO_MAGMA = linear(LEADERS.rook.signature);
const VOLCANO_EMBER = linear(FACTIONS.vanguard.primary);
const VOLCANO_GLOW = linear(LEADERS.terra.signature);
const VOLCANO_ASH = mixRgb(linear(BIOMES.marsh.dugEarth), linear(FACTIONS.vanguard.joint), 0.55);

const FALLBACK_PRIMARY = linear(UI.accent);
const FALLBACK_SECONDARY = linear(UI.power);
const FALLBACK_PLUME = linear(BIOMES.ruins.dugEarth);

export interface DisasterVfxProfile {
  readonly id: string;
  readonly primary: Rgb;
  readonly secondary: Rgb;
  readonly accent: Rgb;
  readonly plume: Rgb;
  /** Maximum particle/ring alpha; strictly <= `VFX.maxAlphaOverUnits` so units/bars stay crisp. */
  readonly maxAlpha: number;
  /** Base emission rate (events/s) during late warning countdown anticipation. */
  readonly warningRate: number;
  /** Base emission rate (events/s) during active disaster weather. */
  readonly activeRate: number;
  /** Base camera rumble amplitude in metres (0 for non-seismic disasters). */
  readonly rumbleIntensity: number;
  /** Seconds between periodic micro-rumbles while active (0 if none). */
  readonly rumbleIntervalS: number;
  /** Horizontal wind velocity (m/s) for sweeping atmospheric weather. */
  readonly windX: number;
  readonly windZ: number;
}

function makeProfile(spec: DisasterVfxProfile): DisasterVfxProfile {
  return {
    ...spec,
    maxAlpha: clampAlpha(spec.maxAlpha),
  };
}

const BUILTIN_PROFILES: readonly DisasterVfxProfile[] = [
  makeProfile({
    id: "earthquake",
    primary: QUAKE_TERRACOTTA,
    secondary: QUAKE_OCHRE,
    accent: QUAKE_SPARK,
    plume: mixRgb(QUAKE_EARTH, QUAKE_OCHRE, 0.42),
    maxAlpha: 0.48,
    warningRate: 6,
    activeRate: 36,
    rumbleIntensity: VFX.shake.disaster,
    rumbleIntervalS: 0.42,
    windX: 1.2,
    windZ: -0.8,
  }),
  makeProfile({
    id: "sandstorm",
    primary: SAND_AMBER,
    secondary: SAND_GOLD,
    accent: SAND_GLINT,
    plume: SAND_HAZE,
    maxAlpha: 0.42,
    warningRate: 8,
    activeRate: 54,
    rumbleIntensity: 0,
    rumbleIntervalS: 0,
    windX: 30,
    windZ: -11,
  }),
  makeProfile({
    id: "meteor_shower",
    primary: METEOR_BOLT,
    secondary: METEOR_FLAME,
    accent: METEOR_CRYSTAL,
    plume: METEOR_SMOKE,
    maxAlpha: 0.52,
    warningRate: 4.5,
    activeRate: 24,
    rumbleIntensity: VFX.shake.disaster * 0.85,
    rumbleIntervalS: 0,
    windX: 2.0,
    windZ: 1.0,
  }),
  makeProfile({
    id: "flash_flood",
    primary: FLOOD_TURQUOISE,
    secondary: FLOOD_FOAM,
    accent: FLOOD_AQUA,
    plume: FLOOD_MIST,
    maxAlpha: 0.44,
    warningRate: 5.5,
    activeRate: 34,
    rumbleIntensity: 0,
    rumbleIntervalS: 0,
    windX: 3.6,
    windZ: 2.2,
  }),
  makeProfile({
    id: "volcano",
    primary: VOLCANO_MAGMA,
    secondary: VOLCANO_EMBER,
    accent: VOLCANO_GLOW,
    plume: VOLCANO_ASH,
    maxAlpha: 0.48,
    warningRate: 6.5,
    activeRate: 38,
    rumbleIntensity: VFX.shake.disaster * 0.55,
    rumbleIntervalS: 0.85,
    windX: 2.4,
    windZ: -1.6,
  }),
];

const PROFILE_BY_ID: ReadonlyMap<string, DisasterVfxProfile> = new Map(
  DISASTERS.map((d) => {
    const found = BUILTIN_PROFILES.find((p) => p.id === d.id);
    if (found) return [d.id, found] as const;
    return [
      d.id,
      makeProfile({
        id: d.id,
        primary: FALLBACK_PRIMARY,
        secondary: FALLBACK_SECONDARY,
        accent: SAND_GLINT,
        plume: FALLBACK_PLUME,
        maxAlpha: 0.42,
        warningRate: 5,
        activeRate: 26,
        rumbleIntensity: 0,
        rumbleIntervalS: 0,
        windX: 4,
        windZ: -2,
      }),
    ] as const;
  }),
);

// Include any built-in profiles even if content were trimmed in a future scenario.
for (const p of BUILTIN_PROFILES) {
  if (!PROFILE_BY_ID.has(p.id)) {
    (PROFILE_BY_ID as Map<string, DisasterVfxProfile>).set(p.id, p);
  }
}

const FALLBACK_PROFILE: DisasterVfxProfile = makeProfile({
  id: "fallback",
  primary: FALLBACK_PRIMARY,
  secondary: FALLBACK_SECONDARY,
  accent: SAND_GLINT,
  plume: FALLBACK_PLUME,
  maxAlpha: 0.42,
  warningRate: 5,
  activeRate: 26,
  rumbleIntensity: 0,
  rumbleIntervalS: 0,
  windX: 4,
  windZ: -2,
});

/** Resolves the 3D atmosphere VFX profile for any disaster ID in `DISASTERS` (with a safe fallback). */
export function disasterVfxProfile(disasterId: string): DisasterVfxProfile {
  const exact = PROFILE_BY_ID.get(disasterId);
  if (exact) return exact;
  return {
    ...FALLBACK_PROFILE,
    id: disasterId,
  };
}

// ------------------------------------------------------------------ fixed-capacity pools (Three-free)

export class DisasterRingPool {
  count = 0;
  readonly capacity: number;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly z: Float32Array;
  readonly r0: Float32Array;
  readonly r1: Float32Array;
  readonly age: Float32Array;
  readonly life: Float32Array;
  readonly alpha: Float32Array;
  readonly r: Float32Array;
  readonly g: Float32Array;
  readonly b: Float32Array;
  private readonly columns: Float32Array[];

  constructor(capacity: number) {
    this.capacity = Math.max(1, capacity);
    const col = () => new Float32Array(this.capacity);
    this.x = col();
    this.y = col();
    this.z = col();
    this.r0 = col();
    this.r1 = col();
    this.age = col();
    this.life = col();
    this.alpha = col();
    this.r = col();
    this.g = col();
    this.b = col();
    this.columns = [this.x, this.y, this.z, this.r0, this.r1, this.age, this.life, this.alpha, this.r, this.g, this.b];
  }

  /** Spawns an expanding ground ripple/heat/flash ring; overwrites oldest slot at capacity. Zero allocations. */
  spawn(
    x: number,
    y: number,
    z: number,
    r0: number,
    r1: number,
    life: number,
    alpha: number,
    color: Rgb,
    delay = 0,
  ): number {
    let i = this.count;
    if (i === this.capacity) {
      i = 0;
      let maxRatio = -Number.POSITIVE_INFINITY;
      for (let k = 0; k < this.capacity; k++) {
        const ratio = (this.age[k] as number) / Math.max(0.01, this.life[k] as number);
        if (ratio > maxRatio) {
          maxRatio = ratio;
          i = k;
        }
      }
    } else {
      this.count++;
    }
    this.x[i] = x;
    this.y[i] = y;
    this.z[i] = z;
    this.r0[i] = r0;
    this.r1[i] = r1;
    this.age[i] = -delay;
    this.life[i] = Math.max(0.05, life);
    this.alpha[i] = clampAlpha(alpha);
    this.r[i] = color[0];
    this.g[i] = color[1];
    this.b[i] = color[2];
    return i;
  }

  update(dt: number): void {
    for (let i = this.count - 1; i >= 0; i--) {
      const nextAge = (this.age[i] as number) + dt;
      this.age[i] = nextAge;
      if (nextAge >= (this.life[i] as number)) {
        this.remove(i);
      }
    }
  }

  radiusAt(i: number): number {
    const age = this.age[i] as number;
    if (age < 0) return 0;
    const t = Math.min(1, age / (this.life[i] as number));
    const ease = 1 - (1 - t) ** 3;
    const a = this.r0[i] as number;
    const b = this.r1[i] as number;
    return Math.max(0.05, a + (b - a) * ease);
  }

  alphaAt(i: number): number {
    const age = this.age[i] as number;
    if (age < 0) return 0;
    const t = Math.min(1, age / (this.life[i] as number));
    const fadeIn = Math.min(1, t * 5);
    return clampAlpha((this.alpha[i] as number) * fadeIn * (1 - t * t));
  }

  clear(): void {
    this.count = 0;
  }

  private remove(i: number): void {
    const last = --this.count;
    if (i !== last) {
      for (const c of this.columns) c[i] = c[last] as number;
    }
  }
}

export const DisasterCurve = { Streak: 0, Plume: 1, Shimmer: 2 } as const;
export type DisasterCurve = (typeof DisasterCurve)[keyof typeof DisasterCurve];

export const StreakKind = { Normal: 0, MeteorBolt: 1 } as const;
export type StreakKind = (typeof StreakKind)[keyof typeof StreakKind];

export type MeteorImpactHandler = (x: number, y: number, z: number) => void;

export class DisasterParticlePool {
  count = 0;
  readonly capacity: number;
  readonly curve: DisasterCurve;
  readonly x: Float32Array;
  readonly y: Float32Array;
  readonly z: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly vz: Float32Array;
  readonly size: Float32Array;
  readonly age: Float32Array;
  readonly life: Float32Array;
  readonly gravity: Float32Array;
  readonly drag: Float32Array;
  readonly alpha: Float32Array;
  readonly r: Float32Array;
  readonly g: Float32Array;
  readonly b: Float32Array;
  readonly stretch: Float32Array;
  readonly swirl: Float32Array;
  readonly spin: Float32Array;
  readonly kind: Uint8Array;
  private readonly floatColumns: Float32Array[];

  constructor(capacity: number, curve: DisasterCurve) {
    this.capacity = Math.max(1, capacity);
    this.curve = curve;
    const col = () => new Float32Array(this.capacity);
    this.x = col();
    this.y = col();
    this.z = col();
    this.vx = col();
    this.vy = col();
    this.vz = col();
    this.size = col();
    this.age = col();
    this.life = col();
    this.gravity = col();
    this.drag = col();
    this.alpha = col();
    this.r = col();
    this.g = col();
    this.b = col();
    this.stretch = col();
    this.swirl = col();
    this.spin = col();
    this.kind = new Uint8Array(this.capacity);
    this.floatColumns = [
      this.x,
      this.y,
      this.z,
      this.vx,
      this.vy,
      this.vz,
      this.size,
      this.age,
      this.life,
      this.gravity,
      this.drag,
      this.alpha,
      this.r,
      this.g,
      this.b,
      this.stretch,
      this.swirl,
      this.spin,
    ];
  }

  /** Spawns a particle without allocating objects; overwrites oldest slot when full. */
  spawn(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    size: number,
    life: number,
    gravity: number,
    drag: number,
    alpha: number,
    color: Rgb,
    stretch: number,
    swirl: number,
    spin: number,
    kind: StreakKind = StreakKind.Normal,
    delay = 0,
  ): number {
    let i = this.count;
    if (i === this.capacity) {
      i = 0;
      let maxRatio = -Number.POSITIVE_INFINITY;
      for (let k = 0; k < this.capacity; k++) {
        // Prefer overwriting normal particles rather than active falling meteor bolts.
        const penalty = this.kind[k] === StreakKind.MeteorBolt ? -10 : 0;
        const ratio = (this.age[k] as number) / Math.max(0.01, this.life[k] as number) + penalty;
        if (ratio > maxRatio) {
          maxRatio = ratio;
          i = k;
        }
      }
    } else {
      this.count++;
    }
    this.x[i] = x;
    this.y[i] = y;
    this.z[i] = z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.size[i] = size;
    this.age[i] = -delay;
    this.life[i] = Math.max(0.05, life);
    this.gravity[i] = gravity;
    this.drag[i] = drag;
    this.alpha[i] = clampAlpha(alpha);
    this.r[i] = color[0];
    this.g[i] = color[1];
    this.b[i] = color[2];
    this.stretch[i] = stretch;
    this.swirl[i] = swirl;
    this.spin[i] = spin;
    this.kind[i] = kind;
    return i;
  }

  update(dt: number, groundAt?: GroundSampler, onMeteorImpact?: MeteorImpactHandler): void {
    for (let i = this.count - 1; i >= 0; i--) {
      const age = (this.age[i] as number) + dt;
      this.age[i] = age;
      const isMeteor = this.kind[i] === StreakKind.MeteorBolt;
      if (!isMeteor && age >= (this.life[i] as number)) {
        this.remove(i);
        continue;
      }
      if (age < 0) continue;

      const dragVal = this.drag[i] as number;
      const keep = dragVal > 0 ? Math.exp(-dragVal * dt) : 1;
      let vx = (this.vx[i] as number) * keep;
      let vy = (this.vy[i] as number) * keep - (this.gravity[i] as number) * dt;
      let vz = (this.vz[i] as number) * keep;
      const sw = this.swirl[i] as number;
      if (sw !== 0) {
        const c = Math.cos(sw * dt);
        const s = Math.sin(sw * dt);
        const nvx = vx * c - vz * s;
        const nvz = vx * s + vz * c;
        vx = nvx;
        vz = nvz;
      }
      const nx = (this.x[i] as number) + vx * dt;
      let ny = (this.y[i] as number) + vy * dt;
      const nz = (this.z[i] as number) + vz * dt;

      if (isMeteor) {
        const floor = groundAt ? groundAt(nx, nz) : 0;
        if (ny <= floor + 0.35 || age >= (this.life[i] as number)) {
          this.remove(i);
          onMeteorImpact?.(nx, floor, nz);
          continue;
        }
      } else if (groundAt && (this.gravity[i] as number) > 0) {
        const floor = groundAt(nx, nz) + (this.size[i] as number) * 0.35;
        if (ny < floor) {
          ny = floor;
          vy = -vy * 0.3;
          vx *= 0.68;
          vz *= 0.68;
        }
      }

      this.x[i] = nx;
      this.y[i] = ny;
      this.z[i] = nz;
      this.vx[i] = vx;
      this.vy[i] = vy;
      this.vz[i] = vz;
      this.spin[i] = (this.spin[i] as number) + dt * 2.2;
    }
  }

  sizeAt(i: number): number {
    const age = this.age[i] as number;
    if (age < 0) return 0;
    if (this.kind[i] === StreakKind.MeteorBolt) return this.size[i] as number;
    const t = Math.min(1, age / (this.life[i] as number));
    const s = this.size[i] as number;
    switch (this.curve) {
      case DisasterCurve.Plume:
        return s * (t < 0.25 ? 0.45 + t * 2.4 : Math.max(0.05, 1.05 + (t - 0.25) * 0.45));
      case DisasterCurve.Shimmer:
        return s * (0.5 + 0.6 * Math.sin(t * Math.PI));
      default:
        return s * (t < 0.65 ? 1 : Math.max(0.05, (1 - t) / 0.35));
    }
  }

  alphaAt(i: number): number {
    const age = this.age[i] as number;
    if (age < 0) return 0;
    const a = this.alpha[i] as number;
    if (this.kind[i] === StreakKind.MeteorBolt) return clampAlpha(a);
    const t = Math.min(1, age / (this.life[i] as number));
    switch (this.curve) {
      case DisasterCurve.Plume: {
        const fadeIn = Math.min(1, t * 4.5);
        return clampAlpha(a * fadeIn * (t < 0.5 ? 1 : (1 - t) / 0.5));
      }
      case DisasterCurve.Shimmer:
        return clampAlpha(a * Math.sin(t * Math.PI));
      default: {
        const fadeIn = Math.min(1, t * 6);
        return clampAlpha(a * fadeIn * (t < 0.7 ? 1 : (1 - t) / 0.3));
      }
    }
  }

  clear(): void {
    this.count = 0;
  }

  private remove(i: number): void {
    const last = --this.count;
    if (i !== last) {
      for (const c of this.floatColumns) c[i] = c[last] as number;
      this.kind[i] = this.kind[last] as number;
    }
  }
}

// ------------------------------------------------------------------ pure simulation layer (Three-free)

export type DisasterVfxPhase = "none" | "warning" | "active";

/** Accepts `DisasterScene` from `DisasterTracker` as well as minimal unit-test scene fixtures. */
export interface DisasterVfxScene {
  readonly id: string;
  readonly zone: DisasterZone;
  readonly stage?: DisasterStage;
  /** Optional direct phase (`"warning" | "active"`), derived from `stage` when omitted. */
  readonly phase?: "warning" | "active";
  /** 0..100 progress from `DisasterScene`. */
  readonly progressPct?: number;
  /** Optional 0..1 normalized progress (derived from `progressPct / 100` when omitted). */
  readonly progress?: number;
  readonly seconds?: number;
  readonly key?: string;
  readonly moving?: boolean;
  readonly at?: DisasterPlace;
}

export function resolveDisasterVfxPhase(scene: DisasterVfxScene | null): DisasterVfxPhase {
  if (!scene) return "none";
  if (scene.phase === "warning" || scene.phase === "active") return scene.phase;
  switch (scene.stage) {
    case "warning":
      return "warning";
    case "struck":
    case "lasting":
      return "active";
    case "over":
      // Non-LASTING disasters (like meteor_shower) stay active while their duration countdown > 0.
      return (scene.seconds ?? 0) > 0 ? "active" : "none";
    default:
      return "none";
  }
}

export function resolveDisasterProgress(scene: DisasterVfxScene): number {
  if (typeof scene.progress === "number") return clamp01(scene.progress);
  if (typeof scene.progressPct === "number") return clamp01(scene.progressPct / 100);
  return resolveDisasterVfxPhase(scene) === "warning" ? 0.8 : 0.5;
}

export interface DisasterVfxSimOptions {
  width?: number;
  height?: number;
  rand?: () => number;
}

export interface DisasterVfxStepOptions {
  focusX: number;
  focusZ: number;
  reducedMotion?: boolean;
  onRumble?: DisasterRumbleCallback;
}

function defaultLcg(): () => number {
  let s = 0x6d2b79f5;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

export class DisasterVfxSim {
  readonly rings = new DisasterRingPool(DISASTER_VFX_CAPACITY.rings);
  readonly streaks = new DisasterParticlePool(DISASTER_VFX_CAPACITY.streaks, DisasterCurve.Streak);
  readonly plumes = new DisasterParticlePool(DISASTER_VFX_CAPACITY.plumes, DisasterCurve.Plume);
  readonly shimmers = new DisasterParticlePool(DISASTER_VFX_CAPACITY.shimmers, DisasterCurve.Shimmer);

  gridWidth: number;
  gridHeight: number;
  /** Number of meteor ground impacts detonated since construction or last `reset()`. */
  impactCount = 0;
  /** Number of camera micro-rumbles emitted since construction or last `reset()`. */
  rumbleCount = 0;

  private readonly rand: () => number;
  private activeKey = "";
  private struckKey = "";
  private emitAccum = 0;
  private secondaryAccum = 0;
  private rumbleAccum = 0;
  private impactRumbleCooldown = 0;

  // Scratch frame context for zero-allocation callbacks.
  private stepReducedMotion = false;
  private stepOnRumble: DisasterRumbleCallback | undefined;
  private stepProfile: DisasterVfxProfile = FALLBACK_PROFILE;

  // Scratch world point written by `pickZonePoint` (zero tuple allocations).
  private pickX = 0;
  private pickZ = 0;

  constructor(opts: DisasterVfxSimOptions = {}) {
    this.gridWidth = Math.max(1, opts.width ?? 128);
    this.gridHeight = Math.max(1, opts.height ?? 128);
    this.rand = opts.rand ?? defaultLcg();
  }

  get liveCount(): number {
    return this.rings.count + this.streaks.count + this.plumes.count + this.shimmers.count;
  }

  get isIdle(): boolean {
    return this.liveCount === 0;
  }

  /** Spawns a falling fiery meteor bolt aimed at world `(targetX, targetZ)` that bursts on ground contact. */
  spawnMeteorBolt(targetX: number, targetZ: number, groundAt: GroundSampler, reducedMotion = false): void {
    const profile = disasterVfxProfile("meteor_shower");
    const groundY = groundAt(targetX, targetZ);
    const altitude = 28 + this.rand() * 12;
    const offsetX = -(8 + this.rand() * 6);
    const offsetZ = -4 + this.rand() * 8;
    const fallTime = (reducedMotion ? 0.56 : 0.34) + this.rand() * 0.12;
    const vx = -offsetX / fallTime;
    const vy = -altitude / fallTime;
    const vz = -offsetZ / fallTime;
    const startX = targetX + offsetX;
    const startY = groundY + altitude;
    const startZ = targetZ + offsetZ;

    this.streaks.spawn(
      startX,
      startY,
      startZ,
      vx,
      vy,
      vz,
      0.34 + this.rand() * 0.14,
      fallTime + 0.35,
      0,
      0,
      profile.maxAlpha,
      this.rand() < 0.5 ? profile.primary : METEOR_GOLD,
      reducedMotion ? 5.2 : 8.2,
      0,
      this.rand() * Math.PI * 2,
      StreakKind.MeteorBolt,
    );

    // High-altitude entry glint at the top of the meteor streak.
    this.shimmers.spawn(
      startX,
      startY,
      startZ,
      vx * 0.25,
      vy * 0.25,
      vz * 0.25,
      1.1 + this.rand() * 0.4,
      0.24,
      0,
      1.5,
      profile.maxAlpha * 0.85,
      METEOR_GOLD,
      1,
      0,
      0,
    );
  }

  update(
    scene: DisasterVfxScene | DisasterScene | null,
    groundAt: GroundSampler,
    dt: number,
    opts: DisasterVfxStepOptions,
  ): void {
    const stepDt = Math.min(0.1, Math.max(0, dt));
    if (stepDt <= 0 || scene?.moving === false) return;

    const reducedMotion = opts.reducedMotion === true;
    this.stepReducedMotion = reducedMotion;
    this.stepOnRumble = opts.onRumble;
    if (this.impactRumbleCooldown > 0) {
      this.impactRumbleCooldown = Math.max(0, this.impactRumbleCooldown - stepDt);
    }

    const phase = resolveDisasterVfxPhase(scene);
    const profile = scene ? disasterVfxProfile(scene.id) : FALLBACK_PROFILE;
    this.stepProfile = profile;

    // Step existing pools first so residual particles decay cleanly to 0 when a disaster ends.
    this.rings.update(stepDt);
    this.streaks.update(stepDt, groundAt, this.handleMeteorImpact);
    this.plumes.update(stepDt, groundAt);
    this.shimmers.update(stepDt);

    if (!scene || phase === "none") {
      this.activeKey = "";
      this.emitAccum = 0;
      this.secondaryAccum = 0;
      this.rumbleAccum = 0;
      return;
    }

    const zone = scene.zone;
    if (!zone.global && zone.hit.length === 0) return;

    const key = scene.key ?? scene.id;
    if (key !== this.activeKey) {
      this.activeKey = key;
      this.emitAccum = 0;
      this.secondaryAccum = 0;
      this.rumbleAccum = 0;
    }

    const densityScale = reducedMotion ? 0.35 : 1;
    const speedScale = reducedMotion ? 0.55 : 1;

    if (phase === "warning") {
      const progress = resolveDisasterProgress(scene);
      const lateUrgency =
        (scene.seconds !== undefined && scene.seconds <= 5) || progress >= 0.65
          ? 0.55 + 0.45 * clamp01((progress - 0.5) * 2)
          : 0.25 + 0.3 * progress;
      this.emitAccum += profile.warningRate * lateUrgency * densityScale * stepDt;
      while (this.emitAccum >= 1) {
        this.emitAccum -= 1;
        this.emitWarningCue(scene, profile, groundAt, opts.focusX, opts.focusZ, speedScale);
      }
      return;
    }

    // Active phase: fire an immediate onset burst once per disaster key so the strike reads instantly.
    if (this.struckKey !== key) {
      this.struckKey = key;
      this.emitActiveOnset(scene, profile, groundAt, opts.focusX, opts.focusZ, reducedMotion, speedScale);
    }

    // Continuous active atmosphere emission.
    this.emitAccum += profile.activeRate * densityScale * stepDt;
    while (this.emitAccum >= 1) {
      this.emitAccum -= 1;
      this.emitActiveParticle(scene, profile, groundAt, opts.focusX, opts.focusZ, reducedMotion, speedScale);
    }

    // Secondary cadence: flood ripples, volcano heat rings, earthquake fault rings, meteor bolts & core shimmer.
    const secondaryRate =
      profile.id === "meteor_shower"
        ? reducedMotion
          ? 1.8
          : 4.2
        : profile.id === "flash_flood"
          ? reducedMotion
            ? 3.2
            : 8.5
          : profile.id === "volcano"
            ? reducedMotion
              ? 2.2
              : 5.5
            : profile.id === "earthquake"
              ? reducedMotion
                ? 2.5
                : 6.0
              : 0;
    if (secondaryRate > 0) {
      this.secondaryAccum += secondaryRate * stepDt;
      while (this.secondaryAccum >= 1) {
        this.secondaryAccum -= 1;
        this.emitSecondaryActive(scene, profile, groundAt, opts.focusX, opts.focusZ, reducedMotion, speedScale);
      }
    }

    // Periodic seismic camera micro-rumble (earthquake & volcano), strictly disabled under reducedMotion.
    if (!reducedMotion && profile.rumbleIntensity > 0 && profile.rumbleIntervalS > 0) {
      this.rumbleAccum += stepDt;
      if (this.rumbleAccum >= profile.rumbleIntervalS) {
        this.rumbleAccum %= profile.rumbleIntervalS;
        this.pickZoneCenter(scene, opts.focusX, opts.focusZ);
        const amp = profile.rumbleIntensity * (0.72 + this.rand() * 0.28);
        this.fireRumble(amp, this.pickX, this.pickZ);
      }
    }
  }

  reset(): void {
    this.rings.clear();
    this.streaks.clear();
    this.plumes.clear();
    this.shimmers.clear();
    this.activeKey = "";
    this.struckKey = "";
    this.emitAccum = 0;
    this.secondaryAccum = 0;
    this.rumbleAccum = 0;
    this.impactRumbleCooldown = 0;
    this.impactCount = 0;
    this.rumbleCount = 0;
  }

  private fireRumble(intensity: number, x: number, z: number): void {
    if (this.stepReducedMotion || intensity <= 0) return;
    this.rumbleCount++;
    this.stepOnRumble?.(intensity, x, z);
  }

  private readonly handleMeteorImpact: MeteorImpactHandler = (ix, iy, iz) => {
    this.impactCount++;
    const p = this.stepProfile.id === "meteor_shower" ? this.stepProfile : disasterVfxProfile("meteor_shower");
    const reduced = this.stepReducedMotion;
    const speedScale = reduced ? 0.55 : 1;

    // Ground flash rings.
    this.rings.spawn(ix, iy + 0.16, iz, 0.35, 3.4, 0.36, p.maxAlpha, METEOR_GOLD);
    if (!reduced) {
      this.rings.spawn(ix, iy + 0.18, iz, 0.7, 6.6, 0.54, p.maxAlpha * 0.85, p.secondary, 0.03);
    }

    // Impact core flash shimmer.
    this.shimmers.spawn(ix, iy + 0.7, iz, 0, 1.4 * speedScale, 0, 1.8, 0.34, 0, 1.8, p.maxAlpha, METEOR_GOLD, 1, 0, 0);

    // Crater debris burst bouncing off surrounding terrain.
    const shardCount = reduced ? 3 : 6;
    for (let k = 0; k < shardCount; k++) {
      const ang = (k / shardCount) * Math.PI * 2 + (this.rand() - 0.5) * 0.6;
      const horiz = (3.6 + this.rand() * 4.4) * speedScale;
      const up = (5.5 + this.rand() * 5.0) * speedScale;
      this.streaks.spawn(
        ix,
        iy + 0.3,
        iz,
        Math.cos(ang) * horiz,
        up,
        Math.sin(ang) * horiz,
        0.22 + this.rand() * 0.18,
        0.55 + this.rand() * 0.3,
        22,
        1.1,
        p.maxAlpha * 0.92,
        k % 2 === 0 ? p.primary : QUAKE_TERRACOTTA,
        1,
        0,
        this.rand() * Math.PI * 2,
      );
    }

    // Scorched crater dust plumes.
    const plumeCount = reduced ? 1 : 3;
    for (let k = 0; k < plumeCount; k++) {
      const ang = this.rand() * Math.PI * 2;
      const spd = (1.6 + this.rand() * 2.0) * speedScale;
      this.plumes.spawn(
        ix + Math.cos(ang) * 0.5,
        iy + 0.35,
        iz + Math.sin(ang) * 0.5,
        Math.cos(ang) * spd,
        (2.4 + this.rand() * 1.8) * speedScale,
        Math.sin(ang) * spd,
        0.85 + this.rand() * 0.55,
        0.65 + this.rand() * 0.35,
        0,
        2.4,
        p.maxAlpha * 0.72,
        p.plume,
        1,
        0,
        this.rand() * Math.PI * 2,
      );
    }

    if (!reduced && this.impactRumbleCooldown <= 0) {
      this.impactRumbleCooldown = 0.28;
      this.fireRumble(p.rumbleIntensity, ix, iz);
    }
  };

  /** Writes a sampled world `(x, z)` into `this.pickX, this.pickZ` with zero allocations. */
  private pickZonePoint(
    zone: DisasterZone,
    useLowCells: boolean,
    focusX: number,
    focusZ: number,
    upwindX = 0,
    upwindZ = 0,
  ): void {
    const cells = useLowCells && zone.low.length > 0 ? zone.low : zone.hit;
    if (zone.global || cells.length === 0) {
      // Viewport-anchored weather window around camera focus, shifted slightly upwind so streaks cross the view.
      this.pickX = focusX + (this.rand() - 0.5) * 76 - upwindX * 0.38;
      this.pickZ = focusZ + (this.rand() - 0.5) * 68 - upwindZ * 0.38;
      return;
    }
    // Sample interior of the cell [0.2, 0.8] so warning cues never sit on the outer 1 m bone border.
    const c = cells[(this.rand() * cells.length) | 0] as number;
    const cx = c % this.gridWidth;
    const cy = (c - cx) / this.gridWidth;
    this.pickX = (cx + 0.2 + this.rand() * 0.6) * CELL_SIZE;
    this.pickZ = (cy + 0.2 + this.rand() * 0.6) * CELL_SIZE;
  }

  /** Writes the disaster's impact/epicenter world `(x, z)` into `this.pickX, this.pickZ`. */
  private pickZoneCenter(scene: DisasterVfxScene, focusX: number, focusZ: number): void {
    if (scene.at) {
      const cx2 = scene.at.cx2 ?? scene.at.cx;
      const cy2 = scene.at.cy2 ?? scene.at.cy;
      this.pickX = ((scene.at.cx + cx2) * 0.5 + 0.5) * CELL_SIZE;
      this.pickZ = ((scene.at.cy + cy2) * 0.5 + 0.5) * CELL_SIZE;
      return;
    }
    const bounds = scene.zone.bounds;
    if (bounds) {
      this.pickX = ((bounds.x0 + bounds.x1) * 0.5 + 0.5) * CELL_SIZE;
      this.pickZ = ((bounds.y0 + bounds.y1) * 0.5 + 0.5) * CELL_SIZE;
      return;
    }
    if (scene.zone.hit.length > 0) {
      const mid = scene.zone.hit[scene.zone.hit.length >> 1] as number;
      const cx = mid % this.gridWidth;
      const cy = (mid - cx) / this.gridWidth;
      this.pickX = (cx + 0.5) * CELL_SIZE;
      this.pickZ = (cy + 0.5) * CELL_SIZE;
      return;
    }
    this.pickX = focusX;
    this.pickZ = focusZ;
  }

  /** Writes the primary `(at.cx, at.cy)` impact core world `(x, z)` (used by meteor crystal core aura). */
  private pickImpactCore(scene: DisasterVfxScene, focusX: number, focusZ: number): void {
    if (scene.at) {
      this.pickX = (scene.at.cx + 0.5) * CELL_SIZE;
      this.pickZ = (scene.at.cy + 0.5) * CELL_SIZE;
      return;
    }
    this.pickZoneCenter(scene, focusX, focusZ);
  }

  private emitWarningCue(
    scene: DisasterVfxScene,
    profile: DisasterVfxProfile,
    groundAt: GroundSampler,
    focusX: number,
    focusZ: number,
    speedScale: number,
  ): void {
    const zone = scene.zone;
    const warnAlpha = profile.maxAlpha * 0.42;

    switch (profile.id) {
      case "earthquake": {
        // Light tremor dust & tiny skittering pebbles inside the fault zone.
        this.pickZonePoint(zone, false, focusX, focusZ);
        const y = groundAt(this.pickX, this.pickZ);
        this.plumes.spawn(
          this.pickX,
          y + 0.25,
          this.pickZ,
          (this.rand() - 0.5) * 1.1 * speedScale,
          (1.2 + this.rand() * 1.1) * speedScale,
          (this.rand() - 0.5) * 1.1 * speedScale,
          0.45 + this.rand() * 0.35,
          0.55 + this.rand() * 0.3,
          0,
          2.2,
          warnAlpha,
          profile.plume,
          1,
          0,
          this.rand() * Math.PI * 2,
        );
        break;
      }

      case "sandstorm": {
        // Faint pre-storm wind gusts sweeping low across the field.
        this.pickZonePoint(zone, false, focusX, focusZ, profile.windX, profile.windZ);
        const y = groundAt(this.pickX, this.pickZ) + 1.0 + this.rand() * 4.0;
        const gust = 0.52 * speedScale;
        this.streaks.spawn(
          this.pickX,
          y,
          this.pickZ,
          profile.windX * gust,
          (this.rand() - 0.5) * 0.5,
          profile.windZ * gust,
          0.16 + this.rand() * 0.1,
          0.65 + this.rand() * 0.3,
          0,
          0.15,
          warnAlpha * 0.85,
          profile.secondary,
          4.5,
          0,
          0,
        );
        break;
      }

      case "meteor_shower": {
        // Distant high-altitude meteor glints twinkling overhead before arrival.
        this.pickZonePoint(zone, false, focusX, focusZ);
        const y = groundAt(this.pickX, this.pickZ) + 22 + this.rand() * 10;
        this.shimmers.spawn(
          this.pickX,
          y,
          this.pickZ,
          -2.5 * speedScale,
          -5.5 * speedScale,
          1.2 * speedScale,
          0.95 + this.rand() * 0.55,
          0.48 + this.rand() * 0.25,
          0,
          0.6,
          warnAlpha * 1.1,
          METEOR_GOLD,
          1,
          0,
          0,
        );
        break;
      }

      case "flash_flood": {
        // Gentle damp turquoise mist rising from low ground before the surge.
        this.pickZonePoint(zone, true, focusX, focusZ);
        const y = groundAt(this.pickX, this.pickZ);
        this.plumes.spawn(
          this.pickX,
          y + 0.22,
          this.pickZ,
          profile.windX * 0.2 * speedScale,
          (0.9 + this.rand() * 0.8) * speedScale,
          profile.windZ * 0.2 * speedScale,
          0.55 + this.rand() * 0.35,
          0.7 + this.rand() * 0.35,
          0,
          1.8,
          warnAlpha * 0.85,
          profile.plume,
          1,
          0,
          this.rand() * Math.PI * 2,
        );
        break;
      }

      case "volcano": {
        // Faint high-altitude embers and light fumarole wisps rising above the rift.
        this.pickZonePoint(zone, false, focusX, focusZ);
        const y = groundAt(this.pickX, this.pickZ);
        this.shimmers.spawn(
          this.pickX,
          y + 1.4 + this.rand() * 3.5,
          this.pickZ,
          (this.rand() - 0.5) * 1.0 * speedScale,
          (2.4 + this.rand() * 1.8) * speedScale,
          (this.rand() - 0.5) * 1.0 * speedScale,
          0.5 + this.rand() * 0.35,
          0.75 + this.rand() * 0.35,
          0,
          0.9,
          warnAlpha * 1.05,
          profile.secondary,
          1,
          1.4 * speedScale,
          0,
        );
        break;
      }

      default: {
        this.pickZonePoint(zone, false, focusX, focusZ);
        const y = groundAt(this.pickX, this.pickZ);
        this.shimmers.spawn(
          this.pickX,
          y + 0.8,
          this.pickZ,
          0,
          1.4 * speedScale,
          0,
          0.6,
          0.6,
          0,
          1.2,
          warnAlpha,
          profile.primary,
          1,
          0,
          0,
        );
        break;
      }
    }
  }

  private emitActiveOnset(
    scene: DisasterVfxScene,
    profile: DisasterVfxProfile,
    groundAt: GroundSampler,
    focusX: number,
    focusZ: number,
    reducedMotion: boolean,
    speedScale: number,
  ): void {
    const burstCount = reducedMotion ? 4 : 10;
    for (let i = 0; i < burstCount; i++) {
      this.emitActiveParticle(scene, profile, groundAt, focusX, focusZ, reducedMotion, speedScale);
    }

    if (profile.id === "meteor_shower") {
      // Launch immediate staggered meteor bolts so the first impact lands swiftly on strike.
      const bolts = reducedMotion ? 1 : 3;
      for (let i = 0; i < bolts; i++) {
        if (i === 0) this.pickImpactCore(scene, focusX, focusZ);
        else this.pickZonePoint(scene.zone, false, focusX, focusZ);
        this.spawnMeteorBolt(this.pickX, this.pickZ, groundAt, reducedMotion);
      }
      this.emitSecondaryActive(scene, profile, groundAt, focusX, focusZ, reducedMotion, speedScale);
      return;
    }

    const secBursts = reducedMotion ? 1 : 3;
    for (let i = 0; i < secBursts; i++) {
      this.emitSecondaryActive(scene, profile, groundAt, focusX, focusZ, reducedMotion, speedScale);
    }

    if (!reducedMotion && profile.rumbleIntensity > 0) {
      this.pickZoneCenter(scene, focusX, focusZ);
      this.fireRumble(profile.rumbleIntensity, this.pickX, this.pickZ);
    }
  }

  private emitActiveParticle(
    scene: DisasterVfxScene,
    profile: DisasterVfxProfile,
    groundAt: GroundSampler,
    focusX: number,
    focusZ: number,
    reducedMotion: boolean,
    speedScale: number,
  ): void {
    const zone = scene.zone;

    switch (profile.id) {
      case "earthquake": {
        this.pickZonePoint(zone, false, focusX, focusZ);
        const x = this.pickX;
        const z = this.pickZ;
        const y = groundAt(x, z);

        // Erupting ochre/terracotta fissure dust plume.
        this.plumes.spawn(
          x,
          y + 0.35,
          z,
          (this.rand() - 0.5) * 2.6 * speedScale,
          (2.8 + this.rand() * 2.8) * speedScale,
          (this.rand() - 0.5) * 2.6 * speedScale,
          0.95 + this.rand() * 0.85,
          0.7 + this.rand() * 0.4,
          0,
          2.1,
          profile.maxAlpha * (0.72 + this.rand() * 0.25),
          this.rand() < 0.5 ? profile.plume : profile.secondary,
          1,
          0,
          this.rand() * Math.PI * 2,
        );

        // Popping strata rock shard that bounces on groundAt.
        if (!reducedMotion || this.rand() < 0.6) {
          const ang = this.rand() * Math.PI * 2;
          const horiz = (1.8 + this.rand() * 3.0) * speedScale;
          this.streaks.spawn(
            x,
            y + 0.3,
            z,
            Math.cos(ang) * horiz,
            (5.5 + this.rand() * 4.8) * speedScale,
            Math.sin(ang) * horiz,
            0.22 + this.rand() * 0.2,
            0.65 + this.rand() * 0.3,
            24,
            0.9,
            profile.maxAlpha * 0.95,
            this.rand() < 0.6 ? profile.primary : QUAKE_EARTH,
            1,
            0,
            this.rand() * Math.PI * 2,
          );
        }
        break;
      }

      case "sandstorm": {
        this.pickZonePoint(zone, false, focusX, focusZ, profile.windX, profile.windZ);
        const x = this.pickX;
        const z = this.pickZ;
        const groundY = groundAt(x, z);
        const y = groundY + 0.7 + this.rand() * 7.8;
        const gust = (0.85 + this.rand() * 0.35) * speedScale;
        const vx = profile.windX * gust + (this.rand() - 0.5) * 3.0;
        const vz = profile.windZ * gust + (this.rand() - 0.5) * 3.0;

        // Fast horizontal wind-blown amber/sand grit streak.
        this.streaks.spawn(
          x,
          y,
          z,
          vx,
          (this.rand() - 0.45) * 1.2 * speedScale,
          vz,
          0.18 + this.rand() * 0.14,
          0.75 + this.rand() * 0.35,
          0,
          0.1,
          profile.maxAlpha * (0.62 + this.rand() * 0.32),
          this.rand() < 0.55 ? profile.primary : profile.secondary,
          reducedMotion ? 4.8 : 7.4 + this.rand() * 2.2,
          0,
          0,
        );

        // Low-opacity rolling warm dust haze puff (strictly well below maxAlphaOverUnits).
        if (this.rand() < 0.32) {
          this.plumes.spawn(
            x,
            groundY + 0.9 + this.rand() * 3.2,
            z,
            vx * 0.62,
            (0.3 + this.rand() * 0.6) * speedScale,
            vz * 0.62,
            1.5 + this.rand() * 1.1,
            0.85 + this.rand() * 0.35,
            0,
            0.4,
            profile.maxAlpha * 0.48,
            profile.plume,
            1,
            0,
            this.rand() * Math.PI * 2,
          );
        } else if (this.rand() < 0.25) {
          this.shimmers.spawn(
            x,
            y,
            z,
            vx * 0.8,
            0,
            vz * 0.8,
            0.55 + this.rand() * 0.35,
            0.55 + this.rand() * 0.25,
            0,
            0.2,
            profile.maxAlpha * 0.55,
            profile.accent,
            1,
            0,
            0,
          );
        }
        break;
      }

      case "meteor_shower": {
        // Rising cyan-gold crystal shimmer motes swirling around the impact core (`at.cx, at.cy`).
        this.pickImpactCore(scene, focusX, focusZ);
        const rad = this.rand() * 3.4;
        const ang = this.rand() * Math.PI * 2;
        const x = this.pickX + Math.cos(ang) * rad;
        const z = this.pickZ + Math.sin(ang) * rad;
        const y = groundAt(x, z) + 0.35 + this.rand() * 1.4;
        const isCrystal = this.rand() < 0.68;

        this.shimmers.spawn(
          x,
          y,
          z,
          (this.rand() - 0.5) * 1.2 * speedScale,
          (1.6 + this.rand() * 1.8) * speedScale,
          (this.rand() - 0.5) * 1.2 * speedScale,
          0.55 + this.rand() * 0.5,
          0.75 + this.rand() * 0.45,
          0,
          0.8,
          profile.maxAlpha * (0.68 + this.rand() * 0.28),
          isCrystal ? METEOR_CRYSTAL : METEOR_GOLD,
          1,
          (isCrystal ? 2.2 : -2.2) * speedScale,
          0,
        );
        break;
      }

      case "flash_flood": {
        // Turquoise spray mist & arcing foam droplets across `zone.low` (fallback `zone.hit`).
        this.pickZonePoint(zone, true, focusX, focusZ);
        const x = this.pickX;
        const z = this.pickZ;
        const y = groundAt(x, z);

        this.plumes.spawn(
          x,
          y + 0.28,
          z,
          (profile.windX * 0.45 + (this.rand() - 0.5) * 1.8) * speedScale,
          (1.6 + this.rand() * 1.9) * speedScale,
          (profile.windZ * 0.45 + (this.rand() - 0.5) * 1.8) * speedScale,
          0.8 + this.rand() * 0.7,
          0.75 + this.rand() * 0.4,
          0,
          1.9,
          profile.maxAlpha * (0.62 + this.rand() * 0.28),
          this.rand() < 0.6 ? profile.plume : profile.primary,
          1,
          0.9 * speedScale,
          this.rand() * Math.PI * 2,
        );

        if (this.rand() < 0.55) {
          const ang = this.rand() * Math.PI * 2;
          const spd = (1.4 + this.rand() * 2.4) * speedScale;
          this.streaks.spawn(
            x,
            y + 0.25,
            z,
            Math.cos(ang) * spd,
            (3.4 + this.rand() * 3.0) * speedScale,
            Math.sin(ang) * spd,
            0.16 + this.rand() * 0.12,
            0.5 + this.rand() * 0.25,
            16,
            0.8,
            profile.maxAlpha * 0.85,
            profile.accent,
            1.6,
            0,
            this.rand() * Math.PI * 2,
          );
        }
        break;
      }

      case "volcano": {
        this.pickZonePoint(zone, false, focusX, focusZ);
        const x = this.pickX;
        const z = this.pickZ;
        const y = groundAt(x, z);

        // Dark ascending volcanic ash plume.
        if (this.rand() < 0.55) {
          this.plumes.spawn(
            x,
            y + 0.45,
            z,
            (profile.windX * 0.4 + (this.rand() - 0.5) * 2.0) * speedScale,
            (3.2 + this.rand() * 2.8) * speedScale,
            (profile.windZ * 0.4 + (this.rand() - 0.5) * 2.0) * speedScale,
            1.05 + this.rand() * 1.0,
            0.95 + this.rand() * 0.5,
            0,
            1.3,
            profile.maxAlpha * (0.68 + this.rand() * 0.26),
            profile.plume,
            1,
            0.7 * speedScale,
            this.rand() * Math.PI * 2,
          );
        }

        // Glowing magma-orange / crimson rising ember spark.
        const emberColor =
          this.rand() < 0.45 ? profile.primary : this.rand() < 0.75 ? profile.secondary : profile.accent;
        this.shimmers.spawn(
          x,
          y + 0.4 + this.rand() * 1.2,
          z,
          (profile.windX * 0.3 + (this.rand() - 0.5) * 2.2) * speedScale,
          (4.6 + this.rand() * 4.2) * speedScale,
          (profile.windZ * 0.3 + (this.rand() - 0.5) * 2.2) * speedScale,
          0.55 + this.rand() * 0.45,
          0.85 + this.rand() * 0.45,
          0,
          0.7,
          profile.maxAlpha * 0.95,
          emberColor,
          1,
          (this.rand() < 0.5 ? 2.1 : -2.1) * speedScale,
          0,
        );

        if (!reducedMotion && this.rand() < 0.35) {
          this.streaks.spawn(
            x,
            y + 0.35,
            z,
            (this.rand() - 0.5) * 3.2 * speedScale,
            (6.0 + this.rand() * 4.5) * speedScale,
            (this.rand() - 0.5) * 3.2 * speedScale,
            0.18 + this.rand() * 0.14,
            0.7 + this.rand() * 0.3,
            12,
            0.6,
            profile.maxAlpha * 0.9,
            emberColor,
            2.4,
            0,
            this.rand() * Math.PI * 2,
          );
        }
        break;
      }

      default: {
        this.pickZonePoint(zone, false, focusX, focusZ);
        const y = groundAt(this.pickX, this.pickZ);
        this.plumes.spawn(
          this.pickX,
          y + 0.35,
          this.pickZ,
          (this.rand() - 0.5) * 2 * speedScale,
          2.2 * speedScale,
          (this.rand() - 0.5) * 2 * speedScale,
          0.85,
          0.75,
          0,
          1.8,
          profile.maxAlpha * 0.75,
          profile.plume,
          1,
          0,
          this.rand() * Math.PI * 2,
        );
        break;
      }
    }
  }

  private emitSecondaryActive(
    scene: DisasterVfxScene,
    profile: DisasterVfxProfile,
    groundAt: GroundSampler,
    focusX: number,
    focusZ: number,
    reducedMotion: boolean,
    _speedScale: number,
  ): void {
    const zone = scene.zone;
    switch (profile.id) {
      case "meteor_shower": {
        this.pickZonePoint(zone, false, focusX, focusZ);
        this.spawnMeteorBolt(this.pickX, this.pickZ, groundAt, reducedMotion);
        // Subtle cyan crystal pulse ring at the impact core (`at.cx, at.cy`).
        if (this.rand() < 0.45) {
          this.pickImpactCore(scene, focusX, focusZ);
          const cy = groundAt(this.pickX, this.pickZ);
          this.rings.spawn(this.pickX, cy + 0.15, this.pickZ, 0.4, 2.6, 0.75, profile.maxAlpha * 0.65, METEOR_CRYSTAL);
        }
        break;
      }

      case "flash_flood": {
        // Expanding pale-aqua foam water surge ripple across `zone.low` (fallback `zone.hit`).
        this.pickZonePoint(zone, true, focusX, focusZ);
        const y = groundAt(this.pickX, this.pickZ);
        this.rings.spawn(
          this.pickX,
          y + 0.15,
          this.pickZ,
          0.35,
          2.6 + this.rand() * 1.8,
          0.85 + this.rand() * 0.45,
          profile.maxAlpha * 0.78,
          this.rand() < 0.6 ? profile.secondary : profile.accent,
        );
        break;
      }

      case "volcano": {
        // Pulsing molten crimson/amber crater heat ring over `zone.hit`.
        this.pickZonePoint(zone, false, focusX, focusZ);
        const y = groundAt(this.pickX, this.pickZ);
        this.rings.spawn(
          this.pickX,
          y + 0.16,
          this.pickZ,
          0.5,
          3.2 + this.rand() * 1.6,
          0.7 + this.rand() * 0.35,
          profile.maxAlpha * 0.82,
          this.rand() < 0.5 ? profile.primary : profile.accent,
        );
        break;
      }

      case "earthquake": {
        // Seismic fault shock ring along `zone.hit`.
        this.pickZonePoint(zone, false, focusX, focusZ);
        const y = groundAt(this.pickX, this.pickZ);
        this.rings.spawn(
          this.pickX,
          y + 0.15,
          this.pickZ,
          0.4,
          2.8 + this.rand() * 1.4,
          0.5 + this.rand() * 0.25,
          profile.maxAlpha * 0.72,
          profile.accent,
        );
        break;
      }
    }
  }
}

// ------------------------------------------------------------------ pooled Three.js renderer

function markAttr(attr: InstancedBufferAttribute, floats: number): void {
  attr.clearUpdateRanges();
  attr.addUpdateRange(0, floats);
  attr.needsUpdate = true;
}

function sunFacets(shadow: number, mid: number, light: number) {
  const azimuth = (LIGHT_RIG.sunAzimuthDeg * Math.PI) / 180;
  const elevation = (LIGHT_RIG.sunElevationDeg * Math.PI) / 180;
  const sun = vec3(
    Math.sin(azimuth) * Math.cos(elevation),
    Math.sin(elevation),
    -Math.cos(azimuth) * Math.cos(elevation),
  );
  const d = dot(normalWorld, sun);
  return vec3(
    float(shadow)
      .add(step(float(-0.1), d).mul(mid - shadow))
      .add(step(float(0.5), d).mul(light - mid)),
  );
}

class DisasterParticleLayer {
  readonly mesh: InstancedMesh;
  readonly geometry: BufferGeometry;
  readonly material: MeshBasicNodeMaterial;
  private readonly colors: InstancedBufferAttribute;
  private readonly alphas: InstancedBufferAttribute;
  private readonly pool: DisasterParticlePool;
  private readonly matrix = new Matrix4();
  private readonly pos = new Vector3();
  private readonly scale = new Vector3();
  private readonly quat = new Quaternion();
  private readonly turn = new Quaternion();
  private readonly vel = new Vector3();
  private readonly up = new Vector3(0, 1, 0);
  private readonly side = new Vector3(1, 0, 0);

  constructor(
    name: string,
    geometry: BufferGeometry,
    material: MeshBasicNodeMaterial,
    pool: DisasterParticlePool,
    renderOrder: number,
    parent: Object3D,
  ) {
    this.geometry = geometry;
    this.material = material;
    this.pool = pool;
    const cap = pool.capacity;
    this.colors = new InstancedBufferAttribute(new Float32Array(cap * 3), 3).setUsage(DynamicDrawUsage);
    this.alphas = new InstancedBufferAttribute(new Float32Array(cap), 1).setUsage(DynamicDrawUsage);
    geometry.setAttribute("dvfxAlpha", this.alphas);
    this.mesh = new InstancedMesh(geometry, material, cap);
    this.mesh.instanceColor = this.colors;
    this.mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    this.mesh.name = name;
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = renderOrder;
    parent.add(this.mesh);
  }

  upload(billboardQuat: Quaternion | null): void {
    const pool = this.pool;
    if (pool.count === 0) {
      this.mesh.count = 0;
      this.mesh.visible = false;
      return;
    }
    const colArr = this.colors.array as Float32Array;
    const alpArr = this.alphas.array as Float32Array;
    let drawn = 0;
    for (let i = 0; i < pool.count; i++) {
      const size = pool.sizeAt(i);
      const alpha = pool.alphaAt(i);
      if (size <= 0 || alpha <= 1e-3) continue;
      const stretch = pool.stretch[i] as number;
      this.pos.set(pool.x[i] as number, pool.y[i] as number, pool.z[i] as number);
      if (billboardQuat) {
        this.quat.copy(billboardQuat);
        this.scale.set(size, size, size);
      } else if (stretch > 1.05) {
        this.vel.set(pool.vx[i] as number, pool.vy[i] as number, pool.vz[i] as number);
        if (this.vel.lengthSq() < 1e-5) this.quat.identity();
        else this.quat.setFromUnitVectors(this.up, this.vel.normalize());
        this.scale.set(size, size * stretch, size);
      } else {
        const sp = pool.spin[i] as number;
        this.quat.setFromAxisAngle(this.up, sp);
        this.quat.multiply(this.turn.setFromAxisAngle(this.side, sp * 0.7));
        this.scale.set(size, size, size);
      }
      this.matrix.compose(this.pos, this.quat, this.scale);
      this.mesh.setMatrixAt(drawn, this.matrix);
      colArr[drawn * 3] = pool.r[i] as number;
      colArr[drawn * 3 + 1] = pool.g[i] as number;
      colArr[drawn * 3 + 2] = pool.b[i] as number;
      alpArr[drawn] = alpha;
      drawn++;
    }
    this.mesh.count = drawn;
    this.mesh.visible = drawn > 0;
    if (drawn > 0) {
      markAttr(this.mesh.instanceMatrix, drawn * 16);
      markAttr(this.colors, drawn * 3);
      markAttr(this.alphas, drawn);
    }
  }

  hide(): void {
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}

export interface DisasterVfxOptions {
  width?: number;
  height?: number;
  camera?: Camera;
  rand?: () => number;
  onRumble?: DisasterRumbleCallback;
}

export interface DisasterVfxUpdateOptions {
  focusX: number;
  focusZ: number;
  reducedMotion?: boolean;
  camera?: Camera;
}

export class DisasterVfx {
  readonly sim: DisasterVfxSim;
  readonly ringMesh: InstancedMesh;

  private readonly ringGeom: RingGeometry;
  private readonly ringMat: MeshBasicNodeMaterial;
  private readonly ringColors: InstancedBufferAttribute;
  private readonly ringAlphas: InstancedBufferAttribute;

  private readonly streakLayer: DisasterParticleLayer;
  private readonly plumeLayer: DisasterParticleLayer;
  private readonly shimmerLayer: DisasterParticleLayer;

  private readonly matrix = new Matrix4();
  private readonly pos = new Vector3();
  private readonly scale = new Vector3();
  private readonly identityQuat = new Quaternion();
  private readonly defaultBillboardQuat = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -0.95);
  private readonly camera: Camera | undefined;
  private readonly onRumble: DisasterRumbleCallback | undefined;
  private readonly stepOpts: DisasterVfxStepOptions;
  private disposed = false;

  constructor(parent: Object3D, opts: DisasterVfxOptions = {}) {
    this.sim = new DisasterVfxSim({ width: opts.width, height: opts.height, rand: opts.rand });
    this.camera = opts.camera;
    this.onRumble = opts.onRumble;
    this.stepOpts = {
      focusX: 0,
      focusZ: 0,
      reducedMotion: false,
      onRumble: opts.onRumble,
    };

    // 1. Ground ripples, crater heat rings & meteor impact flash rings.
    this.ringGeom = new RingGeometry(0.82, 1.0, 28);
    this.ringGeom.rotateX(-Math.PI / 2);
    this.ringMat = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      blending: AdditiveBlending,
    });
    this.ringMat.opacityNode = attribute("dvfxAlpha", "float");
    const ringCap = this.sim.rings.capacity;
    this.ringColors = new InstancedBufferAttribute(new Float32Array(ringCap * 3), 3).setUsage(DynamicDrawUsage);
    this.ringAlphas = new InstancedBufferAttribute(new Float32Array(ringCap), 1).setUsage(DynamicDrawUsage);
    this.ringGeom.setAttribute("dvfxAlpha", this.ringAlphas);
    this.ringMesh = new InstancedMesh(this.ringGeom, this.ringMat, ringCap);
    this.ringMesh.instanceColor = this.ringColors;
    this.ringMesh.instanceMatrix.setUsage(DynamicDrawUsage);
    this.ringMesh.name = "vfx:disaster-rings";
    this.ringMesh.count = 0;
    this.ringMesh.visible = false;
    this.ringMesh.frustumCulled = false;
    this.ringMesh.renderOrder = 6;
    parent.add(this.ringMesh);

    // 2. Wind-blown sand streaks, falling meteor bolts, water droplets & tumbling strata rock shards.
    const streakMat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
    streakMat.colorNode = sunFacets(0.78, 1.08, 1.48);
    streakMat.opacityNode = attribute("dvfxAlpha", "float");
    this.streakLayer = new DisasterParticleLayer(
      "vfx:disaster-streaks",
      new IcosahedronGeometry(1, 0),
      streakMat,
      this.sim.streaks,
      7,
      parent,
    );

    // 3. Fissure dust plumes, volcanic ash columns, turquoise flood mist & warm sandstorm gusts.
    const plumeMat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
    plumeMat.colorNode = sunFacets(0.8, 1.1, 1.45);
    plumeMat.opacityNode = attribute("dvfxAlpha", "float");
    this.plumeLayer = new DisasterParticleLayer(
      "vfx:disaster-plumes",
      new DodecahedronGeometry(1, 0),
      plumeMat,
      this.sim.plumes,
      8,
      parent,
    );

    // 4. Additive magma embers, meteor glints, cyan-gold crystal core shimmers & mist highlights.
    const shimmerMat = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
    });
    const radial = uv().sub(0.5).mul(2);
    const falloff = max(float(0), oneMinus(radial.length()));
    shimmerMat.opacityNode = attribute("dvfxAlpha", "float").mul(falloff.pow(1.6));
    this.shimmerLayer = new DisasterParticleLayer(
      "vfx:disaster-shimmers",
      new PlaneGeometry(2, 2),
      shimmerMat,
      this.sim.shimmers,
      9,
      parent,
    );
  }

  get meshes(): readonly InstancedMesh[] {
    return [this.ringMesh, this.streakLayer.mesh, this.plumeLayer.mesh, this.shimmerLayer.mesh];
  }

  /** Total visible instances across all 4 instanced meshes (0 when idle). */
  get visibleInstanceCount(): number {
    let total = 0;
    for (const m of this.meshes) {
      if (m.visible) total += m.count;
    }
    return total;
  }

  /** Active instanced draw calls this frame (0 when idle, at most 4 during active weather). */
  get activeDrawCalls(): number {
    let draws = 0;
    for (const m of this.meshes) {
      if (m.visible && m.count > 0) draws++;
    }
    return draws;
  }

  update(
    scene: DisasterVfxScene | DisasterScene | null,
    groundAt: GroundSampler,
    dt: number,
    opts: DisasterVfxUpdateOptions,
  ): void {
    if (this.disposed) return;
    this.stepOpts.focusX = opts.focusX;
    this.stepOpts.focusZ = opts.focusZ;
    this.stepOpts.reducedMotion = opts.reducedMotion === true;
    this.stepOpts.onRumble = this.onRumble;

    this.sim.update(scene, groundAt, dt, this.stepOpts);

    this.uploadRings();
    this.streakLayer.upload(null);
    this.plumeLayer.upload(null);
    const cam = opts.camera ?? this.camera;
    this.shimmerLayer.upload(cam ? cam.quaternion : this.defaultBillboardQuat);
  }

  reset(): void {
    this.sim.reset();
    this.ringMesh.count = 0;
    this.ringMesh.visible = false;
    this.streakLayer.hide();
    this.plumeLayer.hide();
    this.shimmerLayer.hide();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sim.reset();
    this.ringMesh.removeFromParent();
    this.ringMesh.dispose();
    this.ringGeom.dispose();
    this.ringMat.dispose();
    this.streakLayer.dispose();
    this.plumeLayer.dispose();
    this.shimmerLayer.dispose();
  }

  private uploadRings(): void {
    const pool = this.sim.rings;
    if (pool.count === 0) {
      this.ringMesh.count = 0;
      this.ringMesh.visible = false;
      return;
    }
    const colArr = this.ringColors.array as Float32Array;
    const alpArr = this.ringAlphas.array as Float32Array;
    let drawn = 0;
    for (let i = 0; i < pool.count; i++) {
      const r = pool.radiusAt(i);
      const a = pool.alphaAt(i);
      if (r <= 0 || a <= 1e-3) continue;
      this.pos.set(pool.x[i] as number, pool.y[i] as number, pool.z[i] as number);
      this.scale.set(r, 1, r);
      this.matrix.compose(this.pos, this.identityQuat, this.scale);
      this.ringMesh.setMatrixAt(drawn, this.matrix);
      colArr[drawn * 3] = pool.r[i] as number;
      colArr[drawn * 3 + 1] = pool.g[i] as number;
      colArr[drawn * 3 + 2] = pool.b[i] as number;
      alpArr[drawn] = a;
      drawn++;
    }
    this.ringMesh.count = drawn;
    this.ringMesh.visible = drawn > 0;
    if (drawn > 0) {
      markAttr(this.ringMesh.instanceMatrix, drawn * 16);
      markAttr(this.ringColors, drawn * 3);
      markAttr(this.ringAlphas, drawn);
    }
  }
}
