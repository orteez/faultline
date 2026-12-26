/**
 * Combat effect particles: explosions, muzzle flashes, hits and vehicle dust. Pure and three-free: fixed-size
 * pools, no allocation after construction, and randomness from an injected source.
 */
import {
  BIOMES,
  type BiomeId,
  FACTIONS,
  type FactionId,
  hexToRgb,
  LEADERS,
  type Rgb,
  toLinear,
  VFX,
} from "@faultline/art-tokens";
import type { DamageType } from "@faultline/content";

/** Pool sizes. With the terraform juice (512) and tracers (128) they stay under the low tier's 1,500 particles. */
export const FX_CAPACITY = { smoke: 224, dust: 176, solid: 288, glow: 96, ring: 32 } as const;
export const MAX_LIVE_PARTICLES = 1500;

/** Explosions that may start an amber flash and hot core in any one second (photosensitivity). */
export const MAX_FLASHES_PER_SECOND = 3;
/** Small muzzle and hit glows that may start in any one second. */
export const MAX_GLINTS_PER_SECOND = 24;

export const BlastSize = { Infantry: 0, Vehicle: 1, Heavy: 2, Building: 3, Hub: 4 } as const;
export type BlastSize = (typeof BlastSize)[keyof typeof BlastSize];

/** Metres, by `BlastSize`. */
const BLAST_RADIUS = [1.15, 2.1, 2.7, 3.3, 4.6] as const;
const SMOKE_PUFFS = [2, 5, 7, 11, 16] as const;
const CHUNKS = [3, 7, 10, 14, 20] as const;
const FIREBALLS = [2, 5, 7, 9, 13] as const;
const SPARKS = [0, 8, 11, 14, 18] as const;
/** Pieces of wreck that stay on the ground for a few seconds. */
const DEBRIS = [0, 5, 7, 12, 16] as const;

/** How a particle's size and alpha change over its life. */
export const Curve = { Puff: 0, Solid: 1, Glow: 2, Ring: 3 } as const;
export type Curve = (typeof Curve)[keyof typeof Curve];

/** The fields one spawn sets. One object is reused for every spawn. */
export interface Spawn {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  size: number;
  life: number;
  /** Seconds before it appears. */
  delay: number;
  gravity: number;
  drag: number;
  alpha: number;
  color: Rgb;
  /** 1 is round; more draws it out along its velocity. */
  stretch: number;
}

export class ParticlePool {
  count = 0;
  readonly capacity: number;
  readonly curve: Curve;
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
  /** A fixed random turn, so that no two chunks sit alike. */
  readonly spin: Float32Array;
  private readonly columns: Float32Array[];

  constructor(capacity: number, curve: Curve) {
    this.capacity = capacity;
    this.curve = curve;
    const column = () => new Float32Array(capacity);
    this.x = column();
    this.y = column();
    this.z = column();
    this.vx = column();
    this.vy = column();
    this.vz = column();
    this.size = column();
    this.age = column();
    this.life = column();
    this.gravity = column();
    this.drag = column();
    this.alpha = column();
    this.r = column();
    this.g = column();
    this.b = column();
    this.stretch = column();
    this.spin = column();
    this.columns = [this.x, this.y, this.z, this.vx, this.vy, this.vz, this.size, this.age, this.life];
    this.columns.push(this.gravity, this.drag, this.alpha, this.r, this.g, this.b, this.stretch, this.spin);
  }

  /** When full, the smallest (then oldest) particle makes room, unless the new one is smaller still. */
  spawn(s: Spawn, spin: number): boolean {
    let i = this.count;
    if (i === this.capacity) {
      i = 0;
      for (let k = 1; k < this.capacity; k++) {
        const d = (this.size[k] as number) - (this.size[i] as number);
        if (d < 0 || (d === 0 && (this.age[k] as number) > (this.age[i] as number))) i = k;
      }
      if (s.size < (this.size[i] as number)) return false;
    } else this.count++;
    this.x[i] = s.x;
    this.y[i] = s.y;
    this.z[i] = s.z;
    this.vx[i] = s.vx;
    this.vy[i] = s.vy;
    this.vz[i] = s.vz;
    this.size[i] = s.size;
    this.age[i] = -s.delay;
    this.life[i] = s.life;
    this.gravity[i] = s.gravity;
    this.drag[i] = s.drag;
    this.alpha[i] = s.alpha;
    this.r[i] = s.color[0];
    this.g[i] = s.color[1];
    this.b[i] = s.color[2];
    this.stretch[i] = s.stretch;
    this.spin[i] = spin;
    return true;
  }

  update(dt: number, groundAt?: (x: number, z: number) => number): void {
    for (let i = this.count - 1; i >= 0; i--) {
      const age = (this.age[i] as number) + dt;
      this.age[i] = age;
      if (age >= (this.life[i] as number)) {
        this.remove(i);
        continue;
      }
      if (age < 0) continue;
      const keep = Math.exp(-(this.drag[i] as number) * dt);
      const vx = (this.vx[i] as number) * keep;
      let vy = (this.vy[i] as number) * keep - (this.gravity[i] as number) * dt;
      const vz = (this.vz[i] as number) * keep;
      this.x[i] = (this.x[i] as number) + vx * dt;
      let y = (this.y[i] as number) + vy * dt;
      this.z[i] = (this.z[i] as number) + vz * dt;
      if (groundAt && (this.gravity[i] as number) > 0) {
        const floor = groundAt(this.x[i] as number, this.z[i] as number) + (this.size[i] as number) * 0.4;
        if (y < floor) {
          y = floor;
          vy = -vy * 0.3;
        }
      }
      this.y[i] = y;
      this.vx[i] = vx;
      this.vy[i] = vy;
      this.vz[i] = vz;
    }
  }

  /** Drawn size of particle `i` now; 0 while it waits to appear. */
  sizeAt(i: number): number {
    const age = this.age[i] as number;
    if (age < 0) return 0;
    const t = age / (this.life[i] as number);
    const s = this.size[i] as number;
    switch (this.curve) {
      case Curve.Puff:
        return s * (t < 0.2 ? 0.45 + t * 2.75 : 1 - (t - 0.2) ** 2 * 0.75);
      case Curve.Solid:
        return s * (t < 0.55 ? 1 : Math.max(0.05, (1 - t) / 0.45));
      case Curve.Glow:
        return s * (0.7 + 0.3 * Math.min(1, t * 4));
      default:
        return s * (0.25 + 0.75 * (1 - (1 - t) ** 3));
    }
  }

  alphaAt(i: number): number {
    const age = this.age[i] as number;
    if (age < 0) return 0;
    const t = age / (this.life[i] as number);
    const a = this.alpha[i] as number;
    switch (this.curve) {
      case Curve.Puff:
        return a * (t < 0.6 ? 1 : (1 - t) / 0.4);
      case Curve.Solid:
        return a;
      default:
        return a * (1 - t * t);
    }
  }

  clear(): void {
    this.count = 0;
  }

  private remove(i: number): void {
    const last = --this.count;
    if (i !== last) for (const c of this.columns) c[i] = c[last] as number;
  }
}

/** At most `limit` starts in any one-second window. */
export class FlashGate {
  private readonly starts: Float64Array;
  private next = 0;

  readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
    this.starts = new Float64Array(limit).fill(Number.NEGATIVE_INFINITY);
  }

  tryStart(now: number): boolean {
    if (now - (this.starts[this.next] as number) < 1) return false;
    this.starts[this.next] = now;
    this.next = (this.next + 1) % this.limit;
    return true;
  }

  clear(): void {
    this.starts.fill(Number.NEGATIVE_INFINITY);
    this.next = 0;
  }
}

const linear = (hex: string): Rgb => toLinear(hexToRgb(hex));
const between = (a: Rgb, b: Rgb): Rgb => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];

interface BlastColors {
  core: Rgb;
  hot: Rgb;
  /** The darker lumps of the fireball: never the pure shock red, which reads as a red team's unit. */
  deep: Rgb;
  shock: Rgb;
  smoke: readonly [Rgb, Rgb];
  chunks: readonly [Rgb, Rgb];
}

/** Vanguard machines burn; Verdant creatures burst into sap and shell. */
export const BLAST_COLORS: Readonly<Record<FactionId, BlastColors>> = {
  vanguard: {
    core: linear(LEADERS.terra.core),
    hot: linear(LEADERS.terra.signature),
    deep: between(linear(LEADERS.terra.signature), linear(LEADERS.rook.signature)),
    shock: linear(LEADERS.rook.signature),
    smoke: [linear(LEADERS.rook.residue), linear(LEADERS.terra.residue)],
    chunks: [linear(FACTIONS.vanguard.dark), linear(FACTIONS.vanguard.primary)],
  },
  verdant: {
    core: linear(FACTIONS.verdant.energy),
    hot: linear(LEADERS.sylva.signature),
    deep: linear(FACTIONS.verdant.secondary),
    shock: linear(FACTIONS.verdant.secondary),
    smoke: [linear(LEADERS.sylva.residue), linear(LEADERS.vex.residue)],
    chunks: [linear(FACTIONS.verdant.primary), linear(FACTIONS.verdant.secondary)],
  },
};

export const HIT_COLORS: Readonly<Record<DamageType, { core: Rgb; glow: Rgb }>> = {
  ballistic: { core: linear(LEADERS.kade.core), glow: linear(LEADERS.kade.signature) },
  explosive: { core: linear(LEADERS.terra.core), glow: linear(LEADERS.terra.signature) },
  energy: { core: linear(LEADERS.mara.core), glow: linear(LEADERS.mara.signature) },
  acid: { core: linear(FACTIONS.verdant.energy), glow: linear(LEADERS.sylva.signature) },
};

export class CombatFxSim {
  readonly smoke = new ParticlePool(FX_CAPACITY.smoke, Curve.Puff);
  readonly dust = new ParticlePool(FX_CAPACITY.dust, Curve.Puff);
  readonly solid = new ParticlePool(FX_CAPACITY.solid, Curve.Solid);
  readonly glow = new ParticlePool(FX_CAPACITY.glow, Curve.Glow);
  readonly ring = new ParticlePool(FX_CAPACITY.ring, Curve.Ring);
  private readonly pools = [this.smoke, this.dust, this.solid, this.glow, this.ring];
  readonly flashes = new FlashGate(MAX_FLASHES_PER_SECOND);
  readonly glints = new FlashGate(MAX_GLINTS_PER_SECOND);
  reducedMotion = false;
  private clock = 0;
  private dustColor: Rgb;
  private readonly s: Spawn = {
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    size: 0,
    life: 0,
    delay: 0,
    gravity: 0,
    drag: 0,
    alpha: 1,
    color: [1, 1, 1],
    stretch: 1,
  };

  private readonly rand: () => number;

  constructor(rand: () => number = Math.random, biome: BiomeId = "canyon") {
    this.rand = rand;
    // The haze colour of the biome, taken down so that the lit facets do not burn out.
    const [r, g, b] = linear(BIOMES[biome].fog);
    this.dustColor = [r * 0.6, g * 0.55, b * 0.5];
  }

  get liveCount(): number {
    let n = 0;
    for (const p of this.pools) n += p.count;
    return n;
  }

  clear(): void {
    for (const p of this.pools) p.clear();
    this.flashes.clear();
    this.glints.clear();
    this.clock = 0;
  }

  update(dt: number, groundAt?: (x: number, z: number) => number): void {
    this.clock += dt;
    for (const p of this.pools) p.update(dt, groundAt);
  }

  /** Something died at (x, y, z). */
  explode(x: number, y: number, z: number, size: BlastSize, faction: FactionId): void {
    const c = BLAST_COLORS[faction];
    const R = BLAST_RADIUS[size];
    const calm = this.reducedMotion;
    const organic = faction === "verdant";
    const count = (n: number) => (calm ? Math.ceil(n / 2) : n);
    const flash = !calm && size !== BlastSize.Infantry && this.flashes.tryStart(this.clock);

    if (flash) {
      this.emit(this.glow, x, y + R * 0.6, z, R * 2.3, 0.3, c.hot, 0.8);
      this.emit(this.glow, x, y + R * 0.6, z, R * 1.15, 0.22, c.core, 1);
    } else if (!calm && size === BlastSize.Infantry && this.glints.tryStart(this.clock)) {
      this.emit(this.glow, x, y + R * 0.6, z, R * 1.4, 0.18, c.hot, 0.8);
    }

    this.emit(this.ring, x, y + 0.2, z, R * (calm ? 1.7 : 2.3), 0.4, c.shock, calm ? 0.3 : 0.65);

    // The fireball: bright faceted lumps that swell out of the middle and are gone quickly.
    if (!calm) {
      const n = FIREBALLS[size];
      for (let i = 0; i < n; i++) {
        const s = this.scatter(R * 0.5, R * 1.6, R * 1.4);
        s.gravity = organic ? 9 : 0;
        s.drag = 5;
        const color = i === 0 && flash ? c.core : i % 3 === 2 ? c.deep : c.hot;
        const big = R * (i === 0 ? 0.62 : 0.34 + this.rand() * 0.2);
        this.emit(this.solid, x, y + R * 0.45, z, big, 0.26 + this.rand() * 0.2 + size * 0.03, color, 1);
      }
      // Sparks, or drops of sap: drawn-out shards thrown outward.
      for (let i = 0; i < SPARKS[size]; i++) {
        const s = this.scatter(R * 0.4, R * 6, R * 4);
        s.gravity = organic ? 26 : 12;
        s.drag = 3;
        s.stretch = organic ? 2.2 : 5;
        this.emit(this.solid, x, y + R * 0.5, z, R * 0.09, 0.3 + this.rand() * 0.25, i % 2 ? c.core : c.hot, 1);
      }
    }

    for (let i = 0; i < count(CHUNKS[size]); i++) {
      const s = this.scatter(R * 0.3, R * 3.2, 0);
      s.vy = 4 + this.rand() * (3 + R * 1.6);
      s.gravity = 22;
      const chunk = R * (0.1 + this.rand() * 0.12);
      this.emit(this.solid, x, y + 0.3, z, chunk, 0.65 + this.rand() * 0.45, c.chunks[i % 3 === 0 ? 1 : 0], 1);
    }

    // Wreckage that lands and lies there.
    for (let i = 0; i < count(DEBRIS[size]); i++) {
      const s = this.scatter(R * 0.5, R * 2.6, 0);
      s.vy = 5 + this.rand() * 4;
      s.gravity = 20;
      s.drag = 1.3;
      const piece = R * (0.09 + this.rand() * 0.08);
      this.emit(this.solid, x, y + 0.4, z, piece, 1.7 + this.rand() * 1.1, c.chunks[i % 2], 1);
    }

    // A building goes down in stages: two smaller bursts follow the first.
    if (size >= BlastSize.Building) {
      for (let burst = 1; burst <= 2; burst++) {
        const ox = (this.rand() - 0.5) * R;
        const oz = (this.rand() - 0.5) * R;
        for (let i = 0; i < count(5); i++) {
          const s = this.scatter(R * 0.25, R * 1.2, R);
          s.delay = burst * 0.28;
          s.drag = 4;
          const big = R * (0.2 + this.rand() * 0.16);
          this.emit(this.solid, x + ox, y + R * 0.4, z + oz, big, 0.28, i % 2 ? c.hot : c.deep, 1);
        }
      }
    }

    const alpha = VFX.maxAlphaOverUnits * (calm ? 0.6 : 1);
    for (let i = 0; i < count(SMOKE_PUFFS[size]); i++) {
      const s = this.scatter(R * 0.7, R * 0.9, R * 0.5);
      s.vy += R * (0.7 + this.rand() * 0.8);
      s.drag = 1.8;
      s.delay = 0.06 + this.rand() * 0.16;
      const puff = R * (0.5 + this.rand() * 0.32);
      this.emit(this.smoke, x, y + R * 0.3, z, puff, 0.85 + this.rand() * 0.6 + size * 0.08, c.smoke[i % 2], alpha);
    }
  }

  /** A shot left (x, y, z). */
  muzzle(x: number, y: number, z: number, type: DamageType, heavy: boolean): void {
    if (this.reducedMotion || !this.glints.tryStart(this.clock)) return;
    const c = HIT_COLORS[type];
    const R = heavy ? 1.2 : 0.75;
    this.emit(this.glow, x, y, z, R * 1.3, 0.11, c.glow, 0.8);
    this.emit(this.glow, x, y, z, R * 0.55, 0.09, c.core, 1);
    if (!heavy) return;
    for (let i = 0; i < 2; i++) {
      const s = this.scatter(0.3, 1.2, 0);
      s.vy = 0.6 + this.rand();
      s.drag = 2.5;
      this.emit(this.smoke, x, y, z, 0.5, 0.45 + this.rand() * 0.2, this.dustColor, VFX.maxAlphaOverUnits * 0.7);
    }
  }

  /** A shot landed at (x, y, z). Explosive and artillery hits burst wider. */
  impact(x: number, y: number, z: number, type: DamageType, heavy: boolean, splash = 0): void {
    const c = HIT_COLORS[type];
    const big = heavy || type === "explosive";
    const calm = this.reducedMotion;
    const R = heavy ? 1.6 : big ? 1.1 : 0.55;
    if (!calm && this.glints.tryStart(this.clock)) this.emit(this.glow, x, y, z, R * 1.2, 0.16, c.glow, 0.85);
    const shards = calm ? 1 : big ? 5 : 3;
    for (let i = 0; i < shards; i++) {
      const s = this.scatter(0.15, 3 + R * 4, 2 + R * 3);
      s.gravity = 16;
      s.drag = 4;
      s.stretch = 2.5;
      this.emit(this.solid, x, y, z, 0.08 + R * 0.06, 0.2 + this.rand() * 0.14, i % 2 ? c.core : c.glow, 1);
    }
    if (!big) return;
    const alpha = VFX.maxAlphaOverUnits * (calm ? 0.6 : 0.9);
    for (let i = 0; i < (calm ? 1 : 3); i++) {
      const s = this.scatter(R * 0.5, R, R * 0.4);
      s.vy += 1;
      s.drag = 2;
      this.emit(this.smoke, x, y, z, R * (0.35 + this.rand() * 0.25), 0.55 + this.rand() * 0.3, this.dustColor, alpha);
    }
    // A burst's ring is as wide as what it hurts.
    this.emit(this.ring, x, y - 0.7, z, Math.max(R * 1.7, splash), 0.28, c.glow, calm ? 0.25 : 0.55);
  }

  /** A moving ground vehicle kicked up dust at (x, y, z), travelling along (dx, dz). */
  trail(x: number, y: number, z: number, dx: number, dz: number): void {
    const calm = this.reducedMotion;
    const s = this.scatter(0.6, 0.6, 0);
    s.vx += -dx * 1.4;
    s.vz += -dz * 1.4;
    s.vy = 0.5 + this.rand() * 0.7;
    s.drag = 1.6;
    const alpha = VFX.maxAlphaOverUnits * (calm ? 0.45 : 0.8);
    const size = (calm ? 0.45 : 0.65) + this.rand() * 0.45;
    this.emit(this.dust, x, y + 0.25, z, size, 0.7 + this.rand() * 0.5, this.dustColor, alpha);
  }

  /** A timed structure ran out: it crumbles without a blast. */
  crumble(x: number, y: number, z: number): void {
    for (let i = 0; i < 6; i++) {
      const s = this.scatter(1.6, 1.2, 0);
      s.vy = 0.6 + this.rand();
      s.drag = 1.6;
      this.emit(this.dust, x, y + 0.4, z, 0.9, 0.9, this.dustColor, VFX.maxAlphaOverUnits * 0.8);
    }
  }

  /** An idle Vanguard Dozer repaired a nearby vehicle or structure: subtle welding sparks. */
  repair(x: number, y: number, z: number): void {
    const calm = this.reducedMotion;
    const core = BLAST_COLORS.vanguard.core;
    const hot = BLAST_COLORS.vanguard.hot;
    if (!calm && this.glints.tryStart(this.clock)) {
      this.emit(this.glow, x, y, z, 0.85, 0.14, core, 0.75);
    }
    const sparks = calm ? 2 : 4;
    for (let i = 0; i < sparks; i++) {
      const s = this.scatter(0.35, 2.2, 3.2);
      s.gravity = 9;
      s.drag = 3.5;
      s.stretch = calm ? 1.5 : 2.8;
      this.emit(this.solid, x, y, z, 0.1, 0.24 + this.rand() * 0.14, i % 2 === 0 ? core : hot, 1);
    }
  }

  /** Resets the reused spawn and gives it a random offset (m) and velocity (m/s, outward and up). */
  private scatter(spread: number, out: number, up: number): Spawn {
    const s = this.s;
    const angle = this.rand() * Math.PI * 2;
    const reach = 0.35 + this.rand() * 0.65;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    s.x = cos * spread * reach;
    s.z = sin * spread * reach;
    s.y = 0;
    s.vx = cos * out * reach;
    s.vz = sin * out * reach;
    s.vy = up * this.rand();
    s.delay = 0;
    s.gravity = 0;
    s.drag = 0;
    s.stretch = 1;
    return s;
  }

  /** Spawns the reused spawn at (x, y, z) plus its scattered offset. */
  private emit(
    pool: ParticlePool,
    x: number,
    y: number,
    z: number,
    size: number,
    life: number,
    color: Rgb,
    alpha: number,
  ): void {
    const s = this.s;
    // Glows and rings sit where they are put: they take no scatter.
    const still = pool === this.glow || pool === this.ring;
    s.x = still ? x : x + s.x;
    s.y = still ? y : y + s.y;
    s.z = still ? z : z + s.z;
    if (still) {
      s.vx = s.vy = s.vz = 0;
      s.gravity = s.drag = s.delay = 0;
      s.stretch = 1;
    }
    s.size = size;
    s.life = life;
    s.color = color;
    s.alpha = alpha;
    pool.spawn(s, this.rand() * Math.PI * 2);
    // The offset belongs to this spawn only.
    s.x = s.y = s.z = 0;
  }
}
