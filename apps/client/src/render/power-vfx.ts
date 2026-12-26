/**
 * Pooled 3D Leader Power Detonation VFX & Camera Shake (`apps/client/src/render/power-vfx.ts`).
 *
 * Covers all 24 leader powers across all 6 leaders (Terra, Rook, Kade, Sylva, Mara, Vex) using
 * `@faultline/art-tokens` palettes and readability limits (`VFX.maxAlphaOverUnits`).
 *
 * `PowerVfxSim`, `PowerRingPool`, `PowerParticlePool`, and `powerVfxTheme` are Three/DOM-free
 * with fixed-capacity typed-array pools and zero per-frame allocations inside `update`.
 */
import { FACTIONS, hexToRgb, LEADERS, type LeaderId, type Rgb, toLinear, VFX } from "@faultline/art-tokens";
import { POWERS, type Power } from "@faultline/content";
import type { MatchStatePayload } from "@faultline/sim";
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
import { DEFAULT_POWER_RADIUS_M, extractPowerGeometry } from "./power-preview.ts";
import type { GroundSampler } from "./units-renderer.ts";

export const POWER_VFX_CAPACITY = {
  rings: 48,
  shards: 192,
  plumes: 96,
  shimmers: 112,
} as const;

const MAX_PENDING_DETONATIONS = 16;
const MAX_LOCAL_LINE_CASTS = 16;

export type PowerVfxFamily = "seismic" | "tidal" | "frost" | "ordnance" | "tactical" | "canopy" | "rupture";

export interface PowerVfxTheme {
  readonly powerId: string;
  readonly leader: LeaderId;
  readonly family: PowerVfxFamily;
  readonly primary: Rgb;
  readonly secondary: Rgb;
  readonly core: Rgb;
  readonly plume: Rgb;
  readonly radiusM: number;
  readonly lengthM: number;
  readonly widthM: number;
  readonly isLine: boolean;
  readonly isTunnel: boolean;
  readonly isGlobal: boolean;
  readonly isUltimate: boolean;
  readonly implodes: boolean;
  readonly telegraphTicks: number;
  /** Camera shake amplitude in metres (0 when reducedMotion is enabled). */
  readonly shake: number;
}

const linear = (hex: string): Rgb => toLinear(hexToRgb(hex));
const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

const TERRACOTTA_RGB = linear("#d9773b");
const ROCK_RGB = linear("#7d563c");
const FROST_WHITE_RGB = linear("#e8fbff");
const WATER_MIST_RGB = linear("#7be9ff");
const FIERY_ORANGE_RGB = linear("#ff7a1f");
const CHAR_SMOKE_RGB = linear("#3a2824");
const CANOPY_LIME_RGB = linear(FACTIONS.verdant.secondary);
const TOXIC_LIME_RGB = linear(FACTIONS.verdant.energy);

function buildThemeForPower(power: Power): PowerVfxTheme {
  const leader: LeaderId = Object.hasOwn(LEADERS, power.leader) ? (power.leader as LeaderId) : "terra";
  const tokens = LEADERS[leader];
  const sig = linear(tokens.signature);
  const core = linear(tokens.core);
  const res = linear(tokens.residue);
  const geom = extractPowerGeometry(power);
  const isUltimate = power.slot === 3;
  const isGlobal = power.targeting === "global";
  const isLine = power.targeting === "line";

  let family: PowerVfxFamily = "seismic";
  let primary: Rgb = sig;
  let secondary: Rgb = mixRgb(sig, core, 0.45);
  let plume: Rgb = mixRgb(res, sig, 0.25);
  let implodes = false;
  let shake = isUltimate ? VFX.shake.ultimate : 0;

  switch (leader) {
    case "terra":
      family = "seismic";
      secondary = TERRACOTTA_RGB;
      plume = mixRgb(ROCK_RGB, res, 0.4);
      if (power.id === "terra_sinkhole") {
        implodes = true;
        shake = 0.42;
      } else if (power.id === "terra_raise_ridge") {
        shake = 0.35;
      } else if (power.id === "terra_quake") {
        shake = 0.78;
      } else if (power.id === "terra_tectonic_shift") {
        shake = 0.95;
      }
      break;

    case "mara":
      if (power.id === "mara_freeze") {
        family = "frost";
        primary = mixRgb(sig, FROST_WHITE_RGB, 0.35);
        secondary = FROST_WHITE_RGB;
        plume = mixRgb(WATER_MIST_RGB, FROST_WHITE_RGB, 0.5);
        shake = 0.14;
      } else if (power.id === "mara_deluge") {
        family = "tidal";
        secondary = FROST_WHITE_RGB;
        plume = WATER_MIST_RGB;
        shake = 0.55;
      } else {
        family = "tidal";
        secondary = WATER_MIST_RGB;
        plume = mixRgb(res, WATER_MIST_RGB, 0.55);
        shake = power.id === "mara_riptide" ? 0.42 : 0.3;
      }
      break;

    case "rook":
      family = "ordnance";
      primary = FIERY_ORANGE_RGB;
      secondary = sig;
      plume = CHAR_SMOKE_RGB;
      if (power.id === "rook_airstrike") shake = 0.72;
      else if (power.id === "rook_breach_charges") shake = 0.52;
      else if (power.id === "rook_drop_bunker") shake = 0.46;
      else if (power.id === "rook_orbital_lance") shake = 0.88;
      else shake = 0.5;
      break;

    case "kade":
      family = "tactical";
      secondary = core;
      plume = mixRgb(sig, core, 0.5);
      if (power.id === "kade_blitzkrieg") shake = 0.38;
      else if (power.id === "kade_reinforce") shake = 0.22;
      else shake = 0;
      break;

    case "sylva":
      family = "canopy";
      secondary = CANOPY_LIME_RGB;
      plume = mixRgb(res, sig, 0.45);
      shake = power.id === "sylva_wildwood" ? 0.34 : 0;
      break;

    case "vex":
      family = "rupture";
      primary = sig;
      secondary = TOXIC_LIME_RGB;
      plume = mixRgb(res, TOXIC_LIME_RGB, 0.3);
      if (power.id === "vex_collapse") {
        implodes = true;
        shake = 0.58;
      } else if (power.id === "vex_undermine") {
        implodes = true;
        shake = 0.86;
      } else if (power.id === "vex_tunnel") {
        shake = 0.3;
      } else {
        shake = 0.24;
      }
      break;
  }

  const radiusM = geom.radiusM > 0 ? geom.radiusM : isGlobal ? 22 : DEFAULT_POWER_RADIUS_M;

  return {
    powerId: power.id,
    leader,
    family,
    primary,
    secondary,
    core,
    plume,
    radiusM,
    lengthM: geom.lengthM,
    widthM: geom.widthM,
    isLine,
    isTunnel: geom.isTunnel,
    isGlobal,
    isUltimate,
    implodes,
    telegraphTicks: power.telegraphTicks,
    shake,
  };
}

const THEME_BY_POWER_ID: ReadonlyMap<string, PowerVfxTheme> = new Map(POWERS.map((p) => [p.id, buildThemeForPower(p)]));

const FALLBACK_THEME: PowerVfxTheme = buildThemeForPower(POWERS[0] as Power);

/** Looks up the bespoke VFX theme for any of the 24 leader powers (with a safe fallback). */
export function powerVfxTheme(powerId: string): PowerVfxTheme {
  const exact = THEME_BY_POWER_ID.get(powerId);
  if (exact) return exact;
  const prefix = powerId.split("_")[0] ?? "";
  if (Object.hasOwn(LEADERS, prefix)) {
    const lid = prefix as LeaderId;
    const tok = LEADERS[lid];
    return {
      ...FALLBACK_THEME,
      powerId,
      leader: lid,
      primary: linear(tok.signature),
      secondary: linear(tok.core),
      core: linear(tok.core),
      plume: linear(tok.residue),
    };
  }
  return FALLBACK_THEME;
}

// ------------------------------------------------------------------ fixed-capacity pools (Three-free)

export interface RingSpawn {
  x: number;
  y: number;
  z: number;
  r0: number;
  r1: number;
  life: number;
  delay: number;
  alpha: number;
  color: Rgb;
}

export class PowerRingPool {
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

  /** Spawns a shockwave/aura ring; overwrites the oldest ring when at capacity. */
  spawn(s: RingSpawn): number {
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
    this.x[i] = s.x;
    this.y[i] = s.y;
    this.z[i] = s.z;
    this.r0[i] = s.r0;
    this.r1[i] = s.r1;
    this.age[i] = -s.delay;
    this.life[i] = Math.max(0.05, s.life);
    this.alpha[i] = s.alpha;
    this.r[i] = s.color[0];
    this.g[i] = s.color[1];
    this.b[i] = s.color[2];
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
    const fadeIn = Math.min(1, t * 6);
    return (this.alpha[i] as number) * fadeIn * (1 - t * t);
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

export const PowerCurve = { Shard: 0, Plume: 1, Shimmer: 2 } as const;
export type PowerCurve = (typeof PowerCurve)[keyof typeof PowerCurve];

export interface PowerParticleSpawn {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  size: number;
  life: number;
  delay: number;
  gravity: number;
  drag: number;
  alpha: number;
  color: Rgb;
  stretch: number;
  /** Swirl rate in rad/s around the particle's horizontal velocity vector (canopy vortex / frost swirl). */
  swirl: number;
}

export class PowerParticlePool {
  count = 0;
  readonly capacity: number;
  readonly curve: PowerCurve;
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
  private readonly columns: Float32Array[];

  constructor(capacity: number, curve: PowerCurve) {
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
    this.columns = [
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

  /** Overwrites the oldest active slot when full so fresh leader bursts always read crisply. */
  spawn(s: PowerParticleSpawn, spin: number): number {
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
    this.x[i] = s.x;
    this.y[i] = s.y;
    this.z[i] = s.z;
    this.vx[i] = s.vx;
    this.vy[i] = s.vy;
    this.vz[i] = s.vz;
    this.size[i] = s.size;
    this.age[i] = -s.delay;
    this.life[i] = Math.max(0.05, s.life);
    this.gravity[i] = s.gravity;
    this.drag[i] = s.drag;
    this.alpha[i] = s.alpha;
    this.r[i] = s.color[0];
    this.g[i] = s.color[1];
    this.b[i] = s.color[2];
    this.stretch[i] = s.stretch;
    this.swirl[i] = s.swirl;
    this.spin[i] = spin;
    return i;
  }

  update(dt: number, groundAt?: GroundSampler): void {
    for (let i = this.count - 1; i >= 0; i--) {
      const age = (this.age[i] as number) + dt;
      this.age[i] = age;
      if (age >= (this.life[i] as number)) {
        this.remove(i);
        continue;
      }
      if (age < 0) continue;
      const keep = Math.exp(-(this.drag[i] as number) * dt);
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
      if (groundAt && (this.gravity[i] as number) > 0) {
        const floor = groundAt(nx, nz) + (this.size[i] as number) * 0.35;
        if (ny < floor) {
          ny = floor;
          vy = -vy * 0.32;
          vx *= 0.7;
          vz *= 0.7;
        }
      }
      this.x[i] = nx;
      this.y[i] = ny;
      this.z[i] = nz;
      this.vx[i] = vx;
      this.vy[i] = vy;
      this.vz[i] = vz;
      this.spin[i] = (this.spin[i] as number) + dt * 2.4;
    }
  }

  sizeAt(i: number): number {
    const age = this.age[i] as number;
    if (age < 0) return 0;
    const t = Math.min(1, age / (this.life[i] as number));
    const s = this.size[i] as number;
    switch (this.curve) {
      case PowerCurve.Plume:
        return s * (t < 0.22 ? 0.4 + t * 2.7 : Math.max(0.05, 1.1 - (t - 0.22) * 0.7));
      case PowerCurve.Shimmer:
        return s * (0.55 + 0.55 * Math.sin(t * Math.PI));
      default:
        return s * (t < 0.6 ? 1 : Math.max(0.05, (1 - t) / 0.4));
    }
  }

  alphaAt(i: number): number {
    const age = this.age[i] as number;
    if (age < 0) return 0;
    const t = Math.min(1, age / (this.life[i] as number));
    const a = this.alpha[i] as number;
    switch (this.curve) {
      case PowerCurve.Plume:
        return a * (t < 0.55 ? 1 : (1 - t) / 0.45);
      case PowerCurve.Shimmer:
        return a * Math.sin(t * Math.PI);
      default:
        return a * (t < 0.7 ? 1 : (1 - t) / 0.3);
    }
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

interface PendingDetonationSlot {
  active: boolean;
  player: number;
  powerId: string;
  cx: number;
  cy: number;
  cx2: number;
  cy2: number;
  hasLineEnd: boolean;
  readyTick: number;
}

interface LocalLineCastRecord {
  active: boolean;
  player: number;
  powerId: string;
  cx: number;
  cy: number;
  cx2: number;
  cy2: number;
  tick: number;
}

export type PowerVisibilityCheck = (player: number, wx: number, wz: number, radiusM: number) => boolean;
export type PowerShakeCallback = (intensity: number, wx: number, wz: number, isGlobal: boolean) => void;

/**
 * Pure Three-free leader power VFX simulator. Handles:
 * - Immediate power bursts (`telegraphTicks === 0`)
 * - Cast-ignition pulses + scheduled telegraph-completion detonations (`telegraphTicks > 0`)
 * - Line corridor bursts along `(cx, cy) -> (cx2, cy2)` and dual tunnel ruptures (`vex_tunnel`)
 * - Fog-of-war gating and `reducedMotion` scaling (zero camera shake, gentler/fewer particles).
 */
export class PowerVfxSim {
  readonly rings = new PowerRingPool(POWER_VFX_CAPACITY.rings);
  readonly shards = new PowerParticlePool(POWER_VFX_CAPACITY.shards, PowerCurve.Shard);
  readonly plumes = new PowerParticlePool(POWER_VFX_CAPACITY.plumes, PowerCurve.Plume);
  readonly shimmers = new PowerParticlePool(POWER_VFX_CAPACITY.shimmers, PowerCurve.Shimmer);

  reducedMotion = false;

  private readonly rand: () => number;
  private readonly pending: PendingDetonationSlot[];
  private readonly localCasts: LocalLineCastRecord[];
  private localCastCursor = 0;
  private lastSyncedStateTick = -1;

  private readonly ringTmp: RingSpawn = {
    x: 0,
    y: 0,
    z: 0,
    r0: 1,
    r1: 4,
    life: 0.5,
    delay: 0,
    alpha: 0.8,
    color: [1, 1, 1],
  };

  private readonly partTmp: PowerParticleSpawn = {
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    size: 0.3,
    life: 0.6,
    delay: 0,
    gravity: 16,
    drag: 2,
    alpha: 1,
    color: [1, 1, 1],
    stretch: 1,
    swirl: 0,
  };

  constructor(rand: () => number = Math.random) {
    this.rand = rand;
    this.pending = Array.from({ length: MAX_PENDING_DETONATIONS }, () => ({
      active: false,
      player: 0,
      powerId: "",
      cx: 0,
      cy: 0,
      cx2: 0,
      cy2: 0,
      hasLineEnd: false,
      readyTick: 0,
    }));
    this.localCasts = Array.from({ length: MAX_LOCAL_LINE_CASTS }, () => ({
      active: false,
      player: 0,
      powerId: "",
      cx: 0,
      cy: 0,
      cx2: 0,
      cy2: 0,
      tick: 0,
    }));
  }

  get liveCount(): number {
    return this.rings.count + this.shards.count + this.plumes.count + this.shimmers.count;
  }

  get pendingCount(): number {
    let n = 0;
    for (let i = 0; i < this.pending.length; i++) {
      if (this.pending[i]?.active) n++;
    }
    return n;
  }

  reset(): void {
    this.rings.clear();
    this.shards.clear();
    this.plumes.clear();
    this.shimmers.clear();
    for (const p of this.pending) p.active = false;
    for (const c of this.localCasts) c.active = false;
    this.localCastCursor = 0;
    this.lastSyncedStateTick = -1;
  }

  /** Remembers the aimed `(cx2, cy2)` of a local player's `CastPower` command so `SimEvent` resolves the line. */
  recordLocalLineCast(
    player: number,
    powerId: string,
    cx: number,
    cy: number,
    cx2: number,
    cy2: number,
    tick: number,
  ): void {
    const rec = this.localCasts[this.localCastCursor] as LocalLineCastRecord;
    this.localCastCursor = (this.localCastCursor + 1) % this.localCasts.length;
    rec.active = true;
    rec.player = player;
    rec.powerId = powerId;
    rec.cx = cx;
    rec.cy = cy;
    rec.cx2 = cx2;
    rec.cy2 = cy2;
    rec.tick = tick;
  }

  /**
   * Handles a `SimEvent` `{ type: "power", player, power, cx, cy }` at `tick`.
   * - Immediate powers (`telegraphTicks === 0`) detonate right away.
   * - Telegraphed powers emit an ignition herald ring now (when visible) and schedule detonation for `tick + telegraphTicks`.
   */
  triggerPowerEvent(
    ev: { player: number; power: string; cx: number; cy: number; cx2?: number; cy2?: number },
    tick: number,
    opts: {
      groundAt: GroundSampler;
      focusX: number;
      focusZ: number;
      gridWidth: number;
      gridHeight: number;
      matchState?: MatchStatePayload | null;
      canSee: PowerVisibilityCheck;
      onShake?: PowerShakeCallback;
    },
  ): void {
    const theme = powerVfxTheme(ev.power);
    const end = this.resolveLineEndpoint(
      ev.player,
      ev.power,
      ev.cx,
      ev.cy,
      ev.cx2,
      ev.cy2,
      theme,
      opts.gridWidth,
      opts.gridHeight,
      opts.matchState ?? null,
    );

    if (theme.telegraphTicks <= 0) {
      const wx = theme.isGlobal ? opts.focusX : (ev.cx + 0.5) * CELL_SIZE;
      const wz = theme.isGlobal ? opts.focusZ : (ev.cy + 0.5) * CELL_SIZE;
      const checkR = Math.max(theme.radiusM, theme.lengthM);
      if (!theme.isGlobal && !opts.canSee(ev.player, wx, wz, checkR)) return;
      this.detonate(theme, ev.cx, ev.cy, end.cx2, end.cy2, opts.groundAt, opts.focusX, opts.focusZ, opts.onShake);
      return;
    }

    // Telegraphed power: emit a crisp cast-ignition pulse if visible right now, and queue climax detonation.
    const wx = theme.isGlobal ? opts.focusX : (ev.cx + 0.5) * CELL_SIZE;
    const wz = theme.isGlobal ? opts.focusZ : (ev.cy + 0.5) * CELL_SIZE;
    const checkR = Math.max(theme.radiusM, theme.lengthM);
    if (theme.isGlobal || opts.canSee(ev.player, wx, wz, checkR)) {
      this.emitCastIgnition(theme, wx, opts.groundAt(wx, wz), wz);
    }
    this.enqueueDetonation(ev.player, ev.power, ev.cx, ev.cy, end.cx2, end.cy2, end.exact, tick + theme.telegraphTicks);
  }

  /**
   * Synchronizes active telegraphs & sweeps from `MatchStatePayload` so enemy telegraphs
   * entering vision or remote line sweeps (`sweeps`) detonate accurately on completion.
   */
  syncMatchState(state: MatchStatePayload | null, gridWidth: number, gridHeight: number): void {
    if (!state || state.catchingUp || state.tick === this.lastSyncedStateTick) return;
    this.lastSyncedStateTick = state.tick;

    for (const sw of state.sweeps) {
      for (const slot of this.pending) {
        if (!slot.active) continue;
        if (slot.player === sw.player && slot.powerId === sw.powerId && slot.cx === sw.cx && slot.cy === sw.cy) {
          slot.cx2 = sw.cx2;
          slot.cy2 = sw.cy2;
          slot.hasLineEnd = true;
        }
      }
    }

    for (const pp of state.pendingPowers) {
      const readyTick = state.tick + pp.remainingTicks;
      if (this.hasMatchingPending(pp.player, pp.powerId, pp.cx, pp.cy, readyTick)) continue;
      const theme = powerVfxTheme(pp.powerId);
      const end = this.resolveLineEndpoint(
        pp.player,
        pp.powerId,
        pp.cx,
        pp.cy,
        undefined,
        undefined,
        theme,
        gridWidth,
        gridHeight,
        state,
      );
      this.enqueueDetonation(pp.player, pp.powerId, pp.cx, pp.cy, end.cx2, end.cy2, end.exact, readyTick);
    }
  }

  /** Advances active particles/rings and fires any scheduled telegraph completions due by `drawnTick`. */
  update(
    dt: number,
    drawnTick: number,
    groundAt: GroundSampler,
    focusX: number,
    focusZ: number,
    canSee: PowerVisibilityCheck,
    onShake?: PowerShakeCallback,
  ): void {
    for (let i = 0; i < this.pending.length; i++) {
      const slot = this.pending[i] as PendingDetonationSlot;
      if (!slot.active) continue;
      if (drawnTick < slot.readyTick - 240 || drawnTick > slot.readyTick + 24) {
        slot.active = false;
        continue;
      }
      if (drawnTick >= slot.readyTick) {
        slot.active = false;
        const theme = powerVfxTheme(slot.powerId);
        const wx = theme.isGlobal ? focusX : (slot.cx + 0.5) * CELL_SIZE;
        const wz = theme.isGlobal ? focusZ : (slot.cy + 0.5) * CELL_SIZE;
        const checkR = Math.max(theme.radiusM, theme.lengthM);
        if (theme.isGlobal || canSee(slot.player, wx, wz, checkR)) {
          this.detonate(theme, slot.cx, slot.cy, slot.cx2, slot.cy2, groundAt, focusX, focusZ, onShake);
        }
      }
    }

    const safeDt = dt > 0 && Number.isFinite(dt) ? dt : 0;
    if (safeDt <= 0) return;
    this.rings.update(safeDt);
    this.shards.update(safeDt, groundAt);
    this.plumes.update(safeDt);
    this.shimmers.update(safeDt);
  }

  /** Directly spawns the leader-themed detonation burst for `(cx, cy) -> (cx2, cy2)`. */
  detonate(
    theme: PowerVfxTheme,
    cx: number,
    cy: number,
    cx2: number,
    cy2: number,
    groundAt: GroundSampler,
    focusX: number,
    focusZ: number,
    onShake?: PowerShakeCallback,
  ): void {
    if (theme.isGlobal) {
      this.emitGlobalDetonation(theme, focusX, focusZ, groundAt);
      if (!this.reducedMotion && theme.shake > 0) {
        onShake?.(theme.shake, focusX, focusZ, true);
      }
      return;
    }

    const x0 = (cx + 0.5) * CELL_SIZE;
    const z0 = (cy + 0.5) * CELL_SIZE;

    if (theme.isTunnel) {
      const x1 = (cx2 + 0.5) * CELL_SIZE;
      const z1 = (cy2 + 0.5) * CELL_SIZE;
      this.emitPointBurst(theme, x0, groundAt(x0, z0), z0, 3.6, 0);
      if (cx2 !== cx || cy2 !== cy) {
        this.emitPointBurst(theme, x1, groundAt(x1, z1), z1, 3.6, 0.08);
      }
      if (!this.reducedMotion && theme.shake > 0) {
        onShake?.(theme.shake, (x0 + x1) * 0.5, (z0 + z1) * 0.5, false);
      }
      return;
    }

    if (theme.isLine) {
      this.emitLineDetonation(theme, cx, cy, cx2, cy2, groundAt);
      if (!this.reducedMotion && theme.shake > 0) {
        onShake?.(theme.shake, x0, z0, false);
      }
      return;
    }

    this.emitPointBurst(theme, x0, groundAt(x0, z0), z0, theme.radiusM, 0);
    if (!this.reducedMotion && theme.shake > 0) {
      onShake?.(theme.shake, x0, z0, false);
    }
  }

  private emitCastIgnition(theme: PowerVfxTheme, wx: number, wy: number, wz: number): void {
    const calm = this.reducedMotion;
    const r = Math.min(12, Math.max(2.5, theme.radiusM * 0.55));
    this.spawnRing(wx, wy + 0.22, wz, r * 0.25, r, 0.42, 0, calm ? 0.35 : 0.72, theme.primary);
    const motes = calm ? 2 : 6;
    for (let i = 0; i < motes; i++) {
      const a = (i / motes) * Math.PI * 2 + this.rand() * 0.5;
      const rad = r * (0.25 + this.rand() * 0.45);
      const p = this.partTmp;
      p.x = wx + Math.cos(a) * rad;
      p.y = wy + 0.3;
      p.z = wz + Math.sin(a) * rad;
      p.vx = Math.cos(a) * 0.8;
      p.vy = (calm ? 1.8 : 3.4) + this.rand() * 1.5;
      p.vz = Math.sin(a) * 0.8;
      p.size = 0.22 + this.rand() * 0.14;
      p.life = 0.45 + this.rand() * 0.2;
      p.delay = 0;
      p.gravity = -1.5;
      p.drag = 2.2;
      p.alpha = calm ? 0.4 : 0.85;
      p.color = i % 2 === 0 ? theme.core : theme.primary;
      p.stretch = 1.4;
      p.swirl = 0;
      this.shards.spawn(p, this.rand() * Math.PI * 2);
    }
  }

  private emitGlobalDetonation(theme: PowerVfxTheme, focusX: number, focusZ: number, groundAt: GroundSampler): void {
    const gy = groundAt(focusX, focusZ);
    this.emitPointBurst(theme, focusX, gy, focusZ, 22, 0);
    const satellites = this.reducedMotion ? 2 : 4;
    for (let i = 0; i < satellites; i++) {
      const angle = (i / satellites) * Math.PI * 2 + 0.4;
      const sx = focusX + Math.cos(angle) * 14;
      const sz = focusZ + Math.sin(angle) * 14;
      this.emitPointBurst(theme, sx, groundAt(sx, sz), sz, 10, 0.08 * (i + 1));
    }
  }

  private emitLineDetonation(
    theme: PowerVfxTheme,
    cx: number,
    cy: number,
    cx2: number,
    cy2: number,
    groundAt: GroundSampler,
  ): void {
    const x0 = (cx + 0.5) * CELL_SIZE;
    const z0 = (cy + 0.5) * CELL_SIZE;
    let dx = cx2 - cx;
    const dz = cy2 - cy;
    if (dx === 0 && dz === 0) dx = 1;
    const dLen = Math.hypot(dx, dz);
    const ux = dx / dLen;
    const uz = dz / dLen;

    const visualLenM = Math.min(48, Math.max(8, theme.lengthM));
    const nodes = this.reducedMotion ? 3 : theme.family === "ordnance" ? 6 : 5;
    const nodeRadius = Math.max(2.6, theme.widthM * 0.85);

    for (let i = 0; i < nodes; i++) {
      const frac = i / (nodes - 1);
      const dist = frac * visualLenM;
      const nx = x0 + ux * dist;
      const nz = z0 + uz * dist;
      const delay = i * (theme.family === "ordnance" ? 0.07 : 0.045);
      this.emitPointBurst(theme, nx, groundAt(nx, nz), nz, nodeRadius, delay, 0.65);
    }
  }

  private emitPointBurst(
    theme: PowerVfxTheme,
    wx: number,
    wy: number,
    wz: number,
    radiusM: number,
    baseDelay: number,
    scaleCount = 1,
  ): void {
    const calm = this.reducedMotion;
    const R = Math.max(2.2, radiusM);
    const velScale = calm ? 0.52 : 1;
    const qty = (n: number) => Math.max(1, Math.round(n * scaleCount * (calm ? 0.42 : 1)));

    // 1. Expanding (or imploding + rebounding) shockwave / aura rings.
    if (theme.implodes) {
      this.spawnRing(wx, wy + 0.22, wz, R * 1.05, R * 0.18, 0.36, baseDelay, calm ? 0.4 : 0.85, theme.secondary);
      this.spawnRing(wx, wy + 0.25, wz, R * 0.2, R * 1.12, 0.58, baseDelay + 0.16, calm ? 0.42 : 0.9, theme.primary);
    } else {
      const waves = theme.isUltimate ? (calm ? 2 : 3) : calm ? 1 : 2;
      for (let w = 0; w < waves; w++) {
        const color = w === 0 ? theme.core : w === 1 ? theme.primary : theme.secondary;
        const rEnd = R * (w === 0 ? 0.95 : w === 1 ? 1.08 : 1.2);
        this.spawnRing(
          wx,
          wy + 0.22 + w * 0.04,
          wz,
          Math.max(0.4, R * 0.14),
          rEnd,
          0.52 + w * 0.14,
          baseDelay + w * 0.1,
          (calm ? 0.38 : 0.88) * (1 - w * 0.16),
          color,
        );
      }
    }

    // 2. Family-specific 3D shards / debris / sparks / spray / leaves.
    const shardBase = theme.isUltimate ? 24 : 14;
    const nShards = qty(shardBase);
    for (let i = 0; i < nShards; i++) {
      const angle = (i / nShards) * Math.PI * 2 + (this.rand() - 0.5) * 0.45;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const p = this.partTmp;
      p.delay = baseDelay + this.rand() * 0.08;
      p.alpha = calm ? 0.65 : 1;

      switch (theme.family) {
        case "seismic": {
          const dist = R * (0.12 + this.rand() * 0.65);
          const out = (2.5 + this.rand() * 4.5) * velScale;
          p.x = wx + cos * dist;
          p.y = wy + 0.3;
          p.z = wz + sin * dist;
          p.vx = cos * out;
          p.vy = (6.5 + this.rand() * 6.5) * velScale;
          p.vz = sin * out;
          p.size = 0.26 + this.rand() * 0.28;
          p.life = 0.7 + this.rand() * 0.4;
          p.gravity = 22;
          p.drag = 1.4;
          p.color = i % 3 === 0 ? theme.core : i % 2 === 0 ? theme.primary : theme.secondary;
          p.stretch = 1;
          p.swirl = 0;
          break;
        }
        case "tidal":
        case "frost": {
          const isFrost = theme.family === "frost";
          const dist = R * (0.15 + this.rand() * 0.72);
          const out = (isFrost ? 1.6 : 3.4 + this.rand() * 3.8) * velScale;
          p.x = wx + cos * dist;
          p.y = wy + 0.28;
          p.z = wz + sin * dist;
          p.vx = cos * out;
          p.vy = ((isFrost ? 3.5 : 6.2) + this.rand() * 4.5) * velScale;
          p.vz = sin * out;
          p.size = (isFrost ? 0.22 : 0.2) + this.rand() * 0.18;
          p.life = 0.65 + this.rand() * 0.38;
          p.gravity = isFrost ? 3 : 16;
          p.drag = 2.1;
          p.color = i % 2 === 0 ? theme.primary : theme.secondary;
          p.stretch = isFrost ? 1.8 : 2.1;
          p.swirl = isFrost ? 2.4 : 0;
          break;
        }
        case "ordnance": {
          const dist = R * (0.08 + this.rand() * 0.45);
          const out = (4.5 + this.rand() * 8.5) * velScale;
          p.x = wx + cos * dist;
          p.y = wy + 0.45;
          p.z = wz + sin * dist;
          p.vx = cos * out;
          p.vy = (5.5 + this.rand() * 7.5) * velScale;
          p.vz = sin * out;
          p.size = 0.18 + this.rand() * 0.22;
          p.life = 0.42 + this.rand() * 0.35;
          p.gravity = 15;
          p.drag = 2.8;
          p.color = i % 3 === 0 ? theme.core : i % 2 === 0 ? theme.primary : theme.secondary;
          p.stretch = calm ? 1.6 : 3.4;
          p.swirl = 0;
          break;
        }
        case "tactical": {
          const dist = R * (0.2 + this.rand() * 0.75);
          p.x = wx + cos * dist;
          p.y = wy + 0.25 + this.rand() * 0.4;
          p.z = wz + sin * dist;
          p.vx = cos * 0.9 * velScale;
          p.vy = (3.8 + this.rand() * 3.4) * velScale;
          p.vz = sin * 0.9 * velScale;
          p.size = 0.18 + this.rand() * 0.14;
          p.life = 0.75 + this.rand() * 0.35;
          p.gravity = -2.2;
          p.drag = 1.6;
          p.color = i % 2 === 0 ? theme.core : theme.primary;
          p.stretch = calm ? 1.4 : 2.4;
          p.swirl = 0.8;
          break;
        }
        case "canopy": {
          const dist = R * (0.18 + this.rand() * 0.75);
          const tang = (2.8 + this.rand() * 2.5) * velScale;
          p.x = wx + cos * dist;
          p.y = wy + 0.3 + this.rand() * 0.5;
          p.z = wz + sin * dist;
          p.vx = -sin * tang + cos * 1.2 * velScale;
          p.vy = (3.2 + this.rand() * 3.6) * velScale;
          p.vz = cos * tang + sin * 1.2 * velScale;
          p.size = 0.22 + this.rand() * 0.18;
          p.life = 0.85 + this.rand() * 0.45;
          p.gravity = 1.8;
          p.drag = 1.5;
          p.color = i % 3 === 0 ? theme.core : i % 2 === 0 ? theme.primary : theme.secondary;
          p.stretch = 1.3;
          p.swirl = 3.6;
          break;
        }
        case "rupture": {
          const dist = R * (0.1 + this.rand() * 0.6);
          const out = (theme.implodes ? -1.4 : 3.2) * velScale + (this.rand() - 0.3) * 3.5 * velScale;
          p.x = wx + cos * dist;
          p.y = wy + 0.28;
          p.z = wz + sin * dist;
          p.vx = cos * out;
          p.vy = (6.0 + this.rand() * 5.8) * velScale;
          p.vz = sin * out;
          p.size = 0.22 + this.rand() * 0.22;
          p.life = 0.62 + this.rand() * 0.36;
          p.gravity = 19;
          p.drag = 1.9;
          p.color = i % 2 === 0 ? theme.secondary : theme.primary;
          p.stretch = 1.7;
          p.swirl = 1.4;
          break;
        }
      }
      this.shards.spawn(p, this.rand() * Math.PI * 2);
    }

    // 3. Soft volumetric plumes (dust / water spray mist / ordnance smoke / spore haze), strictly <= maxAlphaOverUnits.
    const plumeBase = theme.family === "tactical" ? 3 : theme.isUltimate ? 11 : 7;
    const nPlumes = qty(plumeBase);
    const maxPlumeAlpha = VFX.maxAlphaOverUnits * (calm ? 0.52 : 0.88);
    for (let i = 0; i < nPlumes; i++) {
      const angle = (i / nPlumes) * Math.PI * 2 + this.rand() * 0.6;
      const dist = R * (0.12 + this.rand() * 0.58);
      const p = this.partTmp;
      p.x = wx + Math.cos(angle) * dist;
      p.y = wy + 0.35;
      p.z = wz + Math.sin(angle) * dist;
      p.vx = Math.cos(angle) * (1.2 + this.rand() * 1.8) * velScale;
      p.vy = (1.8 + this.rand() * 2.6) * velScale;
      p.vz = Math.sin(angle) * (1.2 + this.rand() * 1.8) * velScale;
      p.size = Math.min(3.2, Math.max(0.75, R * 0.16)) * (0.75 + this.rand() * 0.5);
      p.life = 0.78 + this.rand() * 0.45;
      p.delay = baseDelay + 0.04 + this.rand() * 0.1;
      p.gravity = 0;
      p.drag = 2.0;
      p.alpha = maxPlumeAlpha;
      p.color = theme.plume;
      p.stretch = 1;
      p.swirl = theme.family === "canopy" ? 1.8 : 0;
      this.plumes.spawn(p, this.rand() * Math.PI * 2);
    }

    // 4. Luminous shimmers / hot core glows (skipped under reducedMotion to avoid bright flashes).
    if (!calm) {
      const shimmerBase = theme.family === "frost" || theme.family === "tactical" || theme.isUltimate ? 10 : 5;
      const nShimmers = Math.max(2, Math.round(shimmerBase * scaleCount));
      for (let i = 0; i < nShimmers; i++) {
        const angle = (i / nShimmers) * Math.PI * 2 + this.rand() * 0.5;
        const dist = i === 0 ? 0 : R * (0.15 + this.rand() * 0.75);
        const p = this.partTmp;
        p.x = wx + Math.cos(angle) * dist;
        p.y = wy + (i === 0 ? 0.8 : 0.45 + this.rand() * 1.2);
        p.z = wz + Math.sin(angle) * dist;
        p.vx = Math.cos(angle) * 0.6;
        p.vy = i === 0 ? 0.3 : 1.6 + this.rand() * 2.2;
        p.vz = Math.sin(angle) * 0.6;
        p.size = i === 0 ? Math.min(4.8, Math.max(1.6, R * 0.32)) : 0.45 + this.rand() * 0.45;
        p.life = i === 0 ? 0.28 : 0.55 + this.rand() * 0.35;
        p.delay = baseDelay + (i === 0 ? 0 : this.rand() * 0.14);
        p.gravity = 0;
        p.drag = 2.2;
        p.alpha = i === 0 ? 0.82 : 0.72;
        p.color = i % 2 === 0 ? theme.core : theme.secondary;
        p.stretch = 1;
        p.swirl = 0;
        this.shimmers.spawn(p, 0);
      }
    }
  }

  private spawnRing(
    x: number,
    y: number,
    z: number,
    r0: number,
    r1: number,
    life: number,
    delay: number,
    alpha: number,
    color: Rgb,
  ): void {
    const r = this.ringTmp;
    r.x = x;
    r.y = y;
    r.z = z;
    r.r0 = r0;
    r.r1 = r1;
    r.life = life;
    r.delay = delay;
    r.alpha = alpha;
    r.color = color;
    this.rings.spawn(r);
  }

  private hasMatchingPending(player: number, powerId: string, cx: number, cy: number, readyTick: number): boolean {
    for (let i = 0; i < this.pending.length; i++) {
      const s = this.pending[i] as PendingDetonationSlot;
      if (!s.active) continue;
      if (
        s.player === player &&
        s.powerId === powerId &&
        s.cx === cx &&
        s.cy === cy &&
        Math.abs(s.readyTick - readyTick) <= 6
      ) {
        return true;
      }
    }
    return false;
  }

  private enqueueDetonation(
    player: number,
    powerId: string,
    cx: number,
    cy: number,
    cx2: number,
    cy2: number,
    hasLineEnd: boolean,
    readyTick: number,
  ): void {
    if (this.hasMatchingPending(player, powerId, cx, cy, readyTick)) return;
    let target = this.pending[0] as PendingDetonationSlot;
    for (let i = 0; i < this.pending.length; i++) {
      const s = this.pending[i] as PendingDetonationSlot;
      if (!s.active) {
        target = s;
        break;
      }
      if (s.readyTick < target.readyTick) target = s;
    }
    target.active = true;
    target.player = player;
    target.powerId = powerId;
    target.cx = cx;
    target.cy = cy;
    target.cx2 = cx2;
    target.cy2 = cy2;
    target.hasLineEnd = hasLineEnd;
    target.readyTick = readyTick;
  }

  private resolveLineEndpoint(
    player: number,
    powerId: string,
    cx: number,
    cy: number,
    explicitCx2: number | undefined,
    explicitCy2: number | undefined,
    theme: PowerVfxTheme,
    gridWidth: number,
    gridHeight: number,
    matchState: MatchStatePayload | null,
  ): { cx2: number; cy2: number; exact: boolean } {
    if (!theme.isLine) return { cx2: cx, cy2: cy, exact: true };
    if (explicitCx2 !== undefined && explicitCy2 !== undefined) {
      return { cx2: explicitCx2, cy2: explicitCy2, exact: true };
    }
    if (matchState) {
      for (const sw of matchState.sweeps) {
        if (sw.player === player && sw.powerId === powerId && sw.cx === cx && sw.cy === cy) {
          return { cx2: sw.cx2, cy2: sw.cy2, exact: true };
        }
      }
    }
    let best: LocalLineCastRecord | null = null;
    for (const rec of this.localCasts) {
      if (!rec.active) continue;
      if (rec.player === player && rec.powerId === powerId && rec.cx === cx && rec.cy === cy) {
        if (!best || rec.tick >= best.tick) best = rec;
      }
    }
    if (best) {
      best.active = false;
      return { cx2: best.cx2, cy2: best.cy2, exact: true };
    }
    const maxCells = Math.max(1, Math.ceil(theme.lengthM / CELL_SIZE));
    const fallbackX = Math.min(Math.max(0, gridWidth - 1), cx + maxCells);
    const fallbackY = Math.min(Math.max(0, gridHeight - 1), cy);
    return { cx2: fallbackX, cy2: fallbackY, exact: false };
  }
}

// ------------------------------------------------------------------ pooled Three.js renderer

function markAttr(attr: InstancedBufferAttribute, floats: number): void {
  attr.clearUpdateRanges();
  attr.addUpdateRange(0, floats);
  attr.needsUpdate = true;
}

function sunFacets(shadow: number, mid: number, light: number) {
  const sun = vec3(-0.72, 0.64, 0.26);
  const d = dot(normalWorld, sun);
  return vec3(
    float(shadow)
      .add(step(float(-0.1), d).mul(mid - shadow))
      .add(step(float(0.5), d).mul(light - mid)),
  );
}

class ParticleInstancedLayer {
  readonly mesh: InstancedMesh;
  readonly geometry: BufferGeometry;
  readonly material: MeshBasicNodeMaterial;
  private readonly colors: InstancedBufferAttribute;
  private readonly alphas: InstancedBufferAttribute;
  private readonly pool: PowerParticlePool;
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
    pool: PowerParticlePool,
    renderOrder: number,
    parent: Object3D,
  ) {
    this.geometry = geometry;
    this.material = material;
    this.pool = pool;
    const cap = pool.capacity;
    this.colors = new InstancedBufferAttribute(new Float32Array(cap * 3), 3).setUsage(DynamicDrawUsage);
    this.alphas = new InstancedBufferAttribute(new Float32Array(cap), 1).setUsage(DynamicDrawUsage);
    geometry.setAttribute("pfxAlpha", this.alphas);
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

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}

export interface PowerVfxOptions {
  rand?: () => number;
  onShake?: PowerShakeCallback;
}

export interface PowerVfxFrame {
  dt: number;
  drawnTick: number;
  ground: GroundSampler;
  camera: Camera;
  focusX: number;
  focusZ: number;
  reducedMotion: boolean;
  canSee: PowerVisibilityCheck;
}

export class PowerVfx {
  readonly sim: PowerVfxSim;
  readonly ringMesh: InstancedMesh;

  private readonly ringGeom: RingGeometry;
  private readonly ringMat: MeshBasicNodeMaterial;
  private readonly ringColors: InstancedBufferAttribute;
  private readonly ringAlphas: InstancedBufferAttribute;

  private readonly shardLayer: ParticleInstancedLayer;
  private readonly plumeLayer: ParticleInstancedLayer;
  private readonly shimmerLayer: ParticleInstancedLayer;

  private readonly matrix = new Matrix4();
  private readonly pos = new Vector3();
  private readonly scale = new Vector3();
  private readonly identityQuat = new Quaternion();
  private readonly onShake: PowerShakeCallback | undefined;

  constructor(parent: Object3D, opts: PowerVfxOptions = {}) {
    this.sim = new PowerVfxSim(opts.rand);
    this.onShake = opts.onShake;

    // 1. Shockwave & aura rings (single instanced draw).
    this.ringGeom = new RingGeometry(0.84, 1.0, 32);
    this.ringGeom.rotateX(-Math.PI / 2);
    this.ringMat = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      blending: AdditiveBlending,
    });
    this.ringMat.opacityNode = attribute("pfxAlpha", "float");
    const ringCap = this.sim.rings.capacity;
    this.ringColors = new InstancedBufferAttribute(new Float32Array(ringCap * 3), 3).setUsage(DynamicDrawUsage);
    this.ringAlphas = new InstancedBufferAttribute(new Float32Array(ringCap), 1).setUsage(DynamicDrawUsage);
    this.ringGeom.setAttribute("pfxAlpha", this.ringAlphas);
    this.ringMesh = new InstancedMesh(this.ringGeom, this.ringMat, ringCap);
    this.ringMesh.instanceColor = this.ringColors;
    this.ringMesh.instanceMatrix.setUsage(DynamicDrawUsage);
    this.ringMesh.name = "vfx:power-rings";
    this.ringMesh.count = 0;
    this.ringMesh.visible = false;
    this.ringMesh.frustumCulled = false;
    this.ringMesh.renderOrder = 6;
    parent.add(this.ringMesh);

    // 2. 3D shards / debris / spray / leaves.
    const shardMat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
    shardMat.colorNode = sunFacets(0.75, 1.05, 1.45);
    shardMat.opacityNode = attribute("pfxAlpha", "float");
    this.shardLayer = new ParticleInstancedLayer(
      "vfx:power-shards",
      new IcosahedronGeometry(1, 0),
      shardMat,
      this.sim.shards,
      7,
      parent,
    );

    // 3. Translucent dust / mist / smoke / spore plumes.
    const plumeMat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
    plumeMat.colorNode = sunFacets(0.8, 1.1, 1.5);
    plumeMat.opacityNode = attribute("pfxAlpha", "float");
    this.plumeLayer = new ParticleInstancedLayer(
      "vfx:power-plumes",
      new DodecahedronGeometry(1, 0),
      plumeMat,
      this.sim.plumes,
      8,
      parent,
    );

    // 4. Additive shimmers & core glows.
    const shimmerMat = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
    });
    const radial = uv().sub(0.5).mul(2);
    const falloff = max(float(0), oneMinus(radial.length()));
    shimmerMat.opacityNode = attribute("pfxAlpha", "float").mul(falloff.pow(1.6));
    this.shimmerLayer = new ParticleInstancedLayer(
      "vfx:power-shimmers",
      new PlaneGeometry(2, 2),
      shimmerMat,
      this.sim.shimmers,
      9,
      parent,
    );
  }

  get meshes(): readonly InstancedMesh[] {
    return [this.ringMesh, this.shardLayer.mesh, this.plumeLayer.mesh, this.shimmerLayer.mesh];
  }

  recordLocalLineCast(
    player: number,
    powerId: string,
    cx: number,
    cy: number,
    cx2: number,
    cy2: number,
    tick: number,
  ): void {
    this.sim.recordLocalLineCast(player, powerId, cx, cy, cx2, cy2, tick);
  }

  onPowerEvent(
    ev: { player: number; power: string; cx: number; cy: number; cx2?: number; cy2?: number },
    tick: number,
    opts: {
      groundAt: GroundSampler;
      focusX: number;
      focusZ: number;
      gridWidth: number;
      gridHeight: number;
      matchState?: MatchStatePayload | null;
      reducedMotion: boolean;
      canSee: PowerVisibilityCheck;
    },
  ): void {
    this.sim.reducedMotion = opts.reducedMotion;
    this.sim.triggerPowerEvent(ev, tick, {
      ...opts,
      onShake: this.onShake,
    });
  }

  syncMatchState(state: MatchStatePayload | null, gridWidth: number, gridHeight: number): void {
    this.sim.syncMatchState(state, gridWidth, gridHeight);
  }

  update(frame: PowerVfxFrame): void {
    this.sim.reducedMotion = frame.reducedMotion;
    this.sim.update(frame.dt, frame.drawnTick, frame.ground, frame.focusX, frame.focusZ, frame.canSee, this.onShake);

    this.uploadRings();
    this.shardLayer.upload(null);
    this.plumeLayer.upload(null);
    this.shimmerLayer.upload(frame.camera.quaternion);
  }

  reset(): void {
    this.sim.reset();
    this.ringMesh.count = 0;
    this.ringMesh.visible = false;
    this.shardLayer.upload(null);
    this.plumeLayer.upload(null);
    this.shimmerLayer.upload(null);
  }

  dispose(): void {
    this.ringMesh.removeFromParent();
    this.ringMesh.dispose();
    this.ringGeom.dispose();
    this.ringMat.dispose();
    this.shardLayer.dispose();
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
