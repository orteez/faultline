/**
 * Draws `CombatFxSim`: four instanced meshes, so at most four draws and none when nothing is happening.
 *
 * Smoke and dust are one layer deep: a stencil lets each pixel be tinted once, so overlapping puffs never cover a
 * unit by more than `VFX.maxAlphaOverUnits`. The renderer needs a stencil buffer for that. Glow is plain additive
 * sprites, with no post-processing (ADR-0007, ADR-0015).
 */
import { type BiomeId, FACTION_IDS, LIGHT_RIG } from "@faultline/art-tokens";
import { type DamageType, UNITS } from "@faultline/content";
import { EntityType } from "@faultline/sim";
import { attribute, dot, float, max, normalWorld, oneMinus, step, uv, vec3 } from "three/tsl";
import {
  AdditiveBlending,
  type BufferGeometry,
  type Camera,
  DynamicDrawUsage,
  IcosahedronGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshBasicNodeMaterial,
  NotEqualStencilFunc,
  type Object3D,
  PlaneGeometry,
  Quaternion,
  ReplaceStencilOp,
  RingGeometry,
  Vector3,
} from "three/webgpu";
import { blastSize, type Death, DeathWatcher, DustTrails } from "./combat-fx-events.ts";
import { BlastSize, CombatFxSim, Curve, type ParticlePool } from "./combat-fx-sim.ts";
import type { FogView } from "./fog-view.ts";
import type { EntityInterpolator } from "./interpolation.ts";
import type { Projectile } from "./projectiles.ts";
import type { GroundSampler } from "./units-renderer.ts";

export interface CombatFxOptions {
  biome?: BiomeId;
  /** The faction index of a player slot, or -1 while unknown. */
  factionOf: (player: number) => number;
  onWater: (x: number, z: number) => boolean;
  rand?: () => number;
  /** Something big happened at (x, z): the camera may kick. */
  onShake?: (intensity: number, x: number, z: number) => void;
  /** An entity the player was watching has died. */
  onDeath?: (death: Readonly<Death>) => void;
}

/** Camera kick (m) by blast size; small things do not shake it. */
const SHAKE = [0, 0, 0.55, 0.5, 0.9] as const;
/** An artillery hit's, and the shortest time between two of them (s). */
const SHELL_SHAKE = 0.15;
const SHELL_SHAKE_GAP_S = 0.6;

/** One frame's inputs. */
export interface CombatFxFrame {
  dt: number;
  /** The snapshot being drawn, unfiltered: what has died. */
  all: Int32Array;
  /** The same one as the player sees it, with its interpolated positions. */
  shown: Int32Array;
  interp: EntityInterpolator;
  ground: GroundSampler;
  fog: FogView;
  camera: Camera;
  reducedMotion: boolean;
}

/** An instanced mesh mirroring one or two particle pools. */
class Layer {
  readonly mesh: InstancedMesh;
  private readonly colors: InstancedBufferAttribute;
  private readonly alphas: InstancedBufferAttribute;
  private readonly matrix = new Matrix4();
  private readonly position = new Vector3();
  private readonly scale = new Vector3();
  private readonly quat = new Quaternion();
  private readonly turn = new Quaternion();
  private readonly velocity = new Vector3();
  private readonly up = new Vector3(0, 1, 0);
  private readonly side = new Vector3(1, 0, 0);
  /** Particle slots in drawing order, and their depths. */
  private readonly order: Uint16Array;
  private readonly depth: Float32Array;

  readonly geometry: BufferGeometry;
  readonly material: MeshBasicNodeMaterial;
  private readonly pools: readonly ParticlePool[];

  constructor(
    name: string,
    geometry: BufferGeometry,
    material: MeshBasicNodeMaterial,
    pools: readonly ParticlePool[],
    renderOrder: number,
    parent: Object3D,
  ) {
    this.geometry = geometry;
    this.material = material;
    this.pools = pools;
    const capacity = pools.reduce((n, p) => n + p.capacity, 0);
    this.colors = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
    this.alphas = new InstancedBufferAttribute(new Float32Array(capacity), 1).setUsage(DynamicDrawUsage);
    geometry.setAttribute("fxAlpha", this.alphas);
    this.mesh = new InstancedMesh(geometry, material, capacity);
    this.mesh.instanceColor = this.colors;
    this.mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    this.mesh.name = name;
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = renderOrder;
    this.order = new Uint16Array(capacity);
    this.depth = new Float32Array(capacity);
    parent.add(this.mesh);
  }

  /**
   * `face` turns every instance to the camera. `forward` draws the nearest first, which is the one a stencilled
   * layer keeps.
   */
  upload(face: Quaternion | null, forward: Vector3 | null): void {
    let total = 0;
    for (const pool of this.pools) total += pool.count;
    if (total === 0) {
      this.mesh.count = 0;
      this.mesh.visible = false;
      return;
    }
    let base = 0;
    for (const pool of this.pools) {
      for (let i = 0; i < pool.count; i++) {
        // Packed as `slot + base`, the base telling the pools apart.
        const key = base + i;
        let at = key;
        if (forward) {
          const d =
            (pool.x[i] as number) * forward.x + (pool.y[i] as number) * forward.y + (pool.z[i] as number) * forward.z;
          while (at > 0 && (this.depth[at - 1] as number) > d) {
            this.depth[at] = this.depth[at - 1] as number;
            this.order[at] = this.order[at - 1] as number;
            at--;
          }
          this.depth[at] = d;
        }
        this.order[at] = key;
      }
      base += pool.count;
    }
    const colors = this.colors.array as Float32Array;
    const alphas = this.alphas.array as Float32Array;
    for (let n = 0; n < total; n++) {
      let i = this.order[n] as number;
      let p = 0;
      let pool = this.pools[0] as ParticlePool;
      while (i >= pool.count) {
        i -= pool.count;
        pool = this.pools[++p] as ParticlePool;
      }
      this.place(pool, i, face);
      this.mesh.setMatrixAt(n, this.matrix);
      colors[n * 3] = pool.r[i] as number;
      colors[n * 3 + 1] = pool.g[i] as number;
      colors[n * 3 + 2] = pool.b[i] as number;
      alphas[n] = pool.alphaAt(i);
    }
    this.mesh.count = total;
    this.mesh.visible = true;
    mark(this.mesh.instanceMatrix, total * 16);
    mark(this.colors, total * 3);
    mark(this.alphas, total);
  }

  private place(pool: ParticlePool, i: number, face: Quaternion | null): void {
    const size = pool.sizeAt(i);
    const stretch = pool.stretch[i] as number;
    this.position.set(pool.x[i] as number, pool.y[i] as number, pool.z[i] as number);
    this.scale.set(size, size * stretch, size);
    if (face) this.quat.copy(face);
    else if (stretch > 1) {
      this.velocity.set(pool.vx[i] as number, pool.vy[i] as number, pool.vz[i] as number);
      if (this.velocity.lengthSq() < 1e-6) this.quat.identity();
      else this.quat.setFromUnitVectors(this.up, this.velocity.normalize());
    } else {
      this.quat.setFromAxisAngle(this.up, pool.spin[i] as number);
      // A tumble about a second axis, so lumps do not all show the same facet. Rings stay flat.
      if (pool.curve !== Curve.Ring) this.quat.multiply(this.turn.setFromAxisAngle(this.side, pool.spin[i] as number));
    }
    this.matrix.compose(this.position, this.quat, this.scale);
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}

/** Three flat tones by how a facet faces the sun: toon lumps without a lighting pass. */
function facets(shadow: number, mid: number, light: number) {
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
      .add(step(float(0.55), d).mul(light - mid)),
  );
}

export class CombatFx {
  readonly sim: CombatFxSim;
  private readonly deaths = new DeathWatcher();
  private readonly trails = new DustTrails();
  private readonly puffs: Layer;
  private readonly solids: Layer;
  private readonly glows: Layer;
  private readonly rings: Layer;
  private readonly forward = new Vector3();
  private fog: FogView | null = null;
  private ground: GroundSampler | null = null;
  private clock = 0;
  private lastShake = Number.NEGATIVE_INFINITY;

  private readonly options: CombatFxOptions;

  constructor(parent: Object3D, options: CombatFxOptions) {
    this.options = options;
    this.sim = new CombatFxSim(options.rand, options.biome);

    const puff = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
    puff.colorNode = facets(0.75, 1.15, 1.9);
    puff.opacityNode = attribute("fxAlpha", "float");
    puff.stencilWrite = true;
    puff.stencilRef = 1;
    puff.stencilFunc = NotEqualStencilFunc;
    puff.stencilZPass = ReplaceStencilOp;
    this.puffs = new Layer("fx:puffs", new IcosahedronGeometry(1, 0), puff, [this.sim.smoke, this.sim.dust], 7, parent);

    const solid = new MeshBasicNodeMaterial();
    solid.colorNode = facets(0.7, 0.95, 1.2);
    this.solids = new Layer("fx:solids", new IcosahedronGeometry(1, 0), solid, [this.sim.solid], 0, parent);

    const glow = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending });
    const fromCentre = uv().sub(0.5).mul(2);
    const falloff = max(float(0), oneMinus(fromCentre.length()));
    glow.opacityNode = attribute("fxAlpha", "float").mul(falloff.pow(1.5));
    this.glows = new Layer("fx:glows", new PlaneGeometry(2, 2), glow, [this.sim.glow], 9, parent);

    const ring = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
    ring.opacityNode = attribute("fxAlpha", "float");
    // Ten sides: a faceted shock wave.
    const band = new RingGeometry(0.88, 1, 10);
    band.rotateX(-Math.PI / 2);
    this.rings = new Layer("fx:rings", band, ring, [this.sim.ring], 6, parent);
  }

  update(frame: CombatFxFrame): void {
    this.fog = frame.fog;
    this.ground = frame.ground;
    this.sim.reducedMotion = frame.reducedMotion;
    this.clock += frame.dt;
    this.sim.update(frame.dt, frame.ground);
    this.deaths.observe(frame.all, this.sees, this.die);
    this.trails.observe(frame.shown, frame.interp, this.options.onWater, this.puff);

    frame.camera.getWorldDirection(this.forward);
    this.puffs.upload(null, this.forward);
    this.solids.upload(null, null);
    this.glows.upload(frame.camera.quaternion, null);
    this.rings.upload(null, null);
  }

  /** A shot the player can see leaves (x0, y0, z0). */
  shot = (damage: DamageType, heavy: boolean, x0: number, y0: number, z0: number): void => {
    this.sim.muzzle(x0, y0, z0, damage, heavy);
  };

  /** Its projectile arrives. It may have flown on into fog, where nothing is drawn. */
  hit = (shot: Projectile, x: number, y: number, z: number): void => {
    if (this.fog && !this.fog.seesPoint(x, z)) return;
    this.sim.impact(x, y, z, shot.damage, shot.heavy, shot.splash);
    if (!shot.shakes || this.clock - this.lastShake < SHELL_SHAKE_GAP_S) return;
    this.lastShake = this.clock;
    this.options.onShake?.(SHELL_SHAKE, x, z);
  };

  /** Field repair welding sparks on a friendly or visible vehicle/structure. */
  repair = (x: number, y: number, z: number): void => {
    this.sim.repair(x, y, z);
  };

  /** Drops every effect, and forgets what was on the field: for a catch-up, resync or rejoin. */
  clear(): void {
    this.sim.clear();
    this.deaths.reset();
    this.trails.reset();
    for (const layer of [this.puffs, this.solids, this.glows, this.rings]) layer.upload(null, null);
  }

  dispose(): void {
    for (const layer of [this.puffs, this.solids, this.glows, this.rings]) layer.dispose();
  }

  private readonly sees = (owner: number, x: number, z: number): boolean => {
    const fog = this.fog as FogView;
    return fog.isAlly(owner) || fog.seesPoint(x, z);
  };

  private readonly die = (death: Readonly<Death>): void => {
    const ground = (this.ground as GroundSampler)(death.x, death.z);
    this.options.onDeath?.(death);
    if (death.expired) {
      this.sim.crumble(death.x, ground, death.z);
      return;
    }
    const unit = death.type === EntityType.Unit || death.type === EntityType.Dozer ? UNITS[death.def] : undefined;
    const faction = unit?.faction ?? FACTION_IDS[this.options.factionOf(death.owner)] ?? "vanguard";
    const lift = unit?.armor === "air" ? 3.2 : 0;
    const size = blastSize(death.type, death.def);
    this.sim.explode(death.x, ground + lift, death.z, size, faction);
    if (size >= BlastSize.Heavy) this.options.onShake?.(SHAKE[size], death.x, death.z);
  };

  private readonly puff = (x: number, z: number, dx: number, dz: number): void => {
    this.sim.trail(x, (this.ground as GroundSampler)(x, z), z, dx, dz);
  };
}

function mark(attr: InstancedBufferAttribute, floats: number): void {
  attr.clearUpdateRanges();
  attr.addUpdateRange(0, floats);
  attr.needsUpdate = true;
}
