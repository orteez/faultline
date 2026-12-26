/**
 * Combat tracers, control-point beacons, expansion-pad rings, and leader-power telegraphs.
 *
 * Pure helpers (`telegraphOpacity`, `leaderSignatureHex`, `TracerPool`) are three/DOM-free
 * so they can be unit tested directly. `CombatVfx` drives pooled meshes with minimal GPU draws
 * and zero per-frame allocations inside `update`.
 */
import { LEADERS, type LeaderId, type TeamPaletteId, UI, VFX } from "@faultline/art-tokens";
import { UNITS } from "@faultline/content";
import {
  EntityType,
  MAX_ENTITIES,
  type MatchStatePayload,
  type MatchStateSweep,
  NO_ENTITY,
  SNAPSHOT_HEADER,
  SNAPSHOT_STRIDE,
  SnapField,
  SWEEP_STEP_TICKS,
} from "@faultline/sim";
import {
  BoxGeometry,
  BufferGeometry,
  CircleGeometry,
  Color,
  CylinderGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  type Object3D,
  Quaternion,
  RingGeometry,
  Vector3,
} from "three/webgpu";
import type { EntityInterpolator } from "./interpolation.ts";
import { type Projectile, projectileFor } from "./projectiles.ts";
import type { ShotEvent } from "./shot-feed.ts";
import { colorSlot, type GroundSampler, teamColorsLinear } from "./units-renderer.ts";

export const MAX_TRACERS = 160;
export const MAX_CONTROL_POINTS = 5;
export const MAX_PADS = 16;
export const MAX_TELEGRAPHS = 16;
export const MAX_BEAMS = 4;

/** The powers whose sweep is a beam from the sky. */
const BEAM_POWERS: ReadonlySet<string> = new Set(["rook_orbital_lance"]);
const BEAM_HEIGHT = 60;

/**
 * Where a beam stands at `drawnTick`, in metres, or null before it starts and after it ends. Everything comes from
 * the posted sweep, so it is right after a reconnect or a seek.
 */
export function beamFront(sweep: MatchStateSweep, drawnTick: number): { x: number; z: number } | null {
  const elapsed = drawnTick - sweep.startTick;
  if (elapsed < 0 || elapsed >= sweep.totalTicks) return null;
  // The first slice is cut at `startTick`, so the beam is one slice ahead of the clock.
  const along = Math.min(1, (elapsed + SWEEP_STEP_TICKS) / sweep.totalTicks) * sweep.lengthM;
  const dx = sweep.cx === sweep.cx2 && sweep.cy === sweep.cy2 ? 1 : sweep.cx2 - sweep.cx;
  const dy = sweep.cy2 - sweep.cy;
  const length = Math.hypot(dx, dy);
  return { x: sweep.cx * 2 + 1 + (dx / length) * along, z: sweep.cy * 2 + 1 + (dy / length) * along };
}

const FALLBACK_SIGNATURE_HEX = "#ffb020";
const PAD_RING_RADIUS = 3.8;
const SPIRE_HEIGHT = 12;

/** Pulsing telegraph opacity between `VFX.telegraph.minAlpha` and `VFX.telegraph.maxAlpha`. */
export function telegraphOpacity(elapsedSec: number): number {
  const { pulseHz, minAlpha, maxAlpha } = VFX.telegraph;
  const wave = 0.5 + 0.5 * Math.sin(elapsedSec * pulseHz * Math.PI * 2);
  return minAlpha + (maxAlpha - minAlpha) * wave;
}

/** Signature VFX hex colour for a leader id, or amber fallback when unknown. */
export function leaderSignatureHex(leaderId: string): string {
  if (Object.hasOwn(LEADERS, leaderId)) {
    return LEADERS[leaderId as LeaderId].signature;
  }
  return FALLBACK_SIGNATURE_HEX;
}

/**
 * The shots being drawn. The sim says where each one is going and for how long; positions are metres, `start` and
 * `flight` are in ticks on the drawn clock.
 */
export class TracerPool {
  readonly capacity: number;
  readonly active: Uint8Array;
  readonly x0: Float32Array;
  readonly y0: Float32Array;
  readonly z0: Float32Array;
  readonly x1: Float32Array;
  readonly y1: Float32Array;
  readonly z1: Float32Array;
  readonly start: Float32Array;
  readonly flight: Float32Array;
  readonly owner: Uint8Array;
  readonly arc: Float32Array;
  /** The entity a direct shot follows; NO_ENTITY for a shell, which goes where it was aimed. */
  readonly target: Int32Array;
  readonly shot: (Projectile | null)[];
  activeCount = 0;

  private cursor = 0;

  constructor(capacity = MAX_TRACERS) {
    this.capacity = Math.max(1, capacity);
    const n = this.capacity;
    this.active = new Uint8Array(n);
    this.x0 = new Float32Array(n);
    this.y0 = new Float32Array(n);
    this.z0 = new Float32Array(n);
    this.x1 = new Float32Array(n);
    this.y1 = new Float32Array(n);
    this.z1 = new Float32Array(n);
    this.start = new Float32Array(n);
    this.flight = new Float32Array(n);
    this.owner = new Uint8Array(n);
    this.arc = new Float32Array(n);
    this.target = new Int32Array(n);
    this.shot = new Array<Projectile | null>(n).fill(null);
  }

  /** A full pool drops a bolt before a shell: the shell is what a player dodges. */
  add(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    start: number,
    flight: number,
    owner: number,
    target: number,
    shot: Projectile,
  ): number {
    let slot = this.cursor;
    for (let k = 0; k < this.capacity; k++) {
      const i = (this.cursor + k) % this.capacity;
      if (this.active[i] === 0 || (this.arc[i] as number) === 0 || k === this.capacity - 1) {
        slot = i;
        break;
      }
    }
    this.cursor = (slot + 1) % this.capacity;
    if (this.active[slot] === 0) this.activeCount++;
    this.active[slot] = 1;
    this.x0[slot] = x0;
    this.y0[slot] = y0;
    this.z0[slot] = z0;
    this.x1[slot] = x1;
    this.y1[slot] = y1;
    this.z1[slot] = z1;
    this.start[slot] = start;
    this.flight[slot] = Math.max(1, flight);
    this.owner[slot] = owner & 0xff;
    this.target[slot] = target;
    this.arc[slot] = Math.min(14, Math.hypot(x1 - x0, y1 - y0, z1 - z0) * shot.arc);
    this.shot[slot] = shot;
    return slot;
  }

  /** How far along shot `i` is at `tick`, 0..1. */
  progress(i: number, tick: number): number {
    return Math.min(1, Math.max(0, (tick - (this.start[i] as number)) / (this.flight[i] as number)));
  }

  /** Forgets the shots that have arrived by `tick`, and those from a time the match has been rewound past. */
  expire(tick: number): void {
    let alive = 0;
    for (let i = 0; i < this.capacity; i++) {
      if (this.active[i] === 0) continue;
      const age = tick - (this.start[i] as number);
      if (age >= (this.flight[i] as number) || age < -5) this.active[i] = 0;
      else alive++;
    }
    this.activeCount = alive;
  }

  clear(): void {
    this.active.fill(0);
    this.cursor = 0;
    this.activeCount = 0;
  }
}

const MUZZLE_LIFT_BY_DEF: Float32Array = (() => {
  const arr = new Float32Array(UNITS.length);
  for (let i = 0; i < UNITS.length; i++) {
    switch (UNITS[i]?.role) {
      case "super":
        arr[i] = 3.2;
        break;
      case "aircraft":
        arr[i] = 3.6;
        break;
      case "mainTank":
      case "antiAir":
      case "artillery":
      case "scout":
        arr[i] = 1.15;
        break;
      case "terraformer":
        arr[i] = 1.0;
        break;
      default:
        arr[i] = 0.85;
        break;
    }
  }
  return arr;
})();

function muzzleLift(type: number, def: number): number {
  switch (type) {
    case EntityType.Hub:
      return 2.9;
    case EntityType.Building:
      return 1.9;
    case EntityType.Dozer:
      return 1.0;
    case EntityType.Unit:
      return def >= 0 && def < MUZZLE_LIFT_BY_DEF.length ? (MUZZLE_LIFT_BY_DEF[def] as number) : 0.85;
    default:
      return 0.85;
  }
}

/**
 * The capture ring, dark at both rims so that it stands out on pale and dark ground alike. Its colour is the
 * vertex brightness times the material's, so an owned ring keeps dark rims too.
 */
function outlinedRing(): BufferGeometry {
  const radii = [0.83, 0.87, 0.97, 1.0];
  const shades = [0.04, 1, 0.04];
  const segments = 48;
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  for (let band = 0; band < shades.length; band++) {
    const base = positions.length / 3;
    const shade = shades[band] as number;
    for (let i = 0; i <= segments; i++) {
      const a = (i / segments) * Math.PI * 2;
      for (const r of [radii[band] as number, radii[band + 1] as number]) {
        positions.push(Math.cos(a) * r, 0, -Math.sin(a) * r);
        colors.push(shade, shade, shade);
      }
    }
    for (let i = 0; i < segments; i++) {
      const v = base + i * 2;
      indices.push(v, v + 1, v + 3, v, v + 3, v + 2);
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geo.setAttribute("color", new Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  return geo;
}

interface ControlPointVisual {
  ring: Mesh;
  progress: Mesh;
  spire: Mesh;
  ringMat: MeshBasicNodeMaterial;
  progressMat: MeshBasicNodeMaterial;
  spireMat: MeshBasicNodeMaterial;
}

interface TelegraphVisual {
  ring: Mesh;
  fill: Mesh;
  ringMat: MeshBasicNodeMaterial;
  fillMat: MeshBasicNodeMaterial;
}

/** A tracer left an attacker: its type and def, the muzzle, and the point it flies to. */
/** Height of a hit above the ground: on a flyer, on the ground under a shell, and on a hull or body. */
const AIR_LIFT = 3.6;
const SHELL_LIFT = 0.3;
const HIT_LIFT = 0.9;

export function impactLift(air: boolean, lobbed: boolean): number {
  return air ? AIR_LIFT : lobbed ? SHELL_LIFT : HIT_LIFT;
}

/** Whether the player sees what `owner`'s weapon does at (x, z). */
export type Sees = (owner: number, x: number, z: number) => boolean;

const seesAll: Sees = () => true;

export class CombatVfx {
  /** Called for each tracer as it is fired, so for shots between entities in the snapshot only. */
  readonly tracers = new TracerPool(MAX_TRACERS);
  /** Where the last shot fired left from. */
  readonly muzzle = { x: 0, y: 0, z: 0 };
  readonly tracerMesh: InstancedMesh;
  readonly padMesh: InstancedMesh;
  readonly controlPoints: ControlPointVisual[] = [];
  readonly telegraphs: TelegraphVisual[] = [];

  private readonly tracerGeom: BoxGeometry;
  private readonly tracerMat: MeshBasicNodeMaterial;
  private readonly tracerColorAttr: InstancedBufferAttribute;

  private readonly cpRingGeom: BufferGeometry;
  private readonly cpDiscGeom: CircleGeometry;
  private readonly cpSpireGeom: CylinderGeometry;

  private readonly padRingGeom: RingGeometry;
  private readonly padMat: MeshBasicNodeMaterial;

  private readonly teleRingGeom: RingGeometry;
  private readonly teleDiscGeom: CircleGeometry;

  /** A bone core inside an amber sheath, with a scorch disc: flat, and neither team red nor team blue. */
  readonly beams: Group[] = [];
  private readonly beamGeom: CylinderGeometry;
  private readonly beamDiscGeom: CircleGeometry;
  private readonly beamMats: MeshBasicNodeMaterial[];

  private readonly idToIndex = new Int32Array(MAX_ENTITIES).fill(-1);
  private readonly neutralColor = new Color(UI.text);
  private readonly zAxis = new Vector3(0, 0, 1);
  private readonly dir = new Vector3();
  private readonly pos = new Vector3();
  private readonly scale = new Vector3();
  private readonly quat = new Quaternion();
  private readonly mat = new Matrix4();

  private palette: TeamPaletteId = "default";
  private teamRgb: Float32Array;
  private elapsedSec = 0;

  constructor(parent: Object3D, palette: TeamPaletteId = "default") {
    this.palette = palette;
    this.teamRgb = teamColorsLinear(palette);

    // 1. Combat tracer instanced pool.
    this.tracerGeom = new BoxGeometry(0.18, 0.18, 1);
    this.tracerMat = new MeshBasicNodeMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
    });
    this.tracerColorAttr = new InstancedBufferAttribute(new Float32Array(MAX_TRACERS * 3), 3);
    this.tracerMesh = new InstancedMesh(this.tracerGeom, this.tracerMat, MAX_TRACERS);
    this.tracerMesh.instanceColor = this.tracerColorAttr;
    this.tracerMesh.name = "vfx:tracers";
    this.tracerMesh.count = 0;
    this.tracerMesh.visible = false;
    this.tracerMesh.frustumCulled = false;
    this.tracerMesh.renderOrder = 8;
    parent.add(this.tracerMesh);

    // 2. Control point beacon pool (5 points).
    this.cpRingGeom = outlinedRing();
    this.cpDiscGeom = new CircleGeometry(0.86, 36);
    this.cpDiscGeom.rotateX(-Math.PI / 2);
    this.cpSpireGeom = new CylinderGeometry(0.28, 0.72, SPIRE_HEIGHT, 8);
    for (let i = 0; i < MAX_CONTROL_POINTS; i++) {
      const ringMat = new MeshBasicNodeMaterial({
        color: this.neutralColor,
        transparent: true,
        opacity: 0.95,
        depthWrite: false,
        vertexColors: true,
      });
      const progressMat = new MeshBasicNodeMaterial({
        color: this.neutralColor,
        transparent: true,
        opacity: 0.28,
        depthWrite: false,
      });
      const spireMat = new MeshBasicNodeMaterial({
        color: this.neutralColor,
        transparent: true,
        opacity: 0.24,
        depthWrite: false,
      });
      const ring = new Mesh(this.cpRingGeom, ringMat);
      ring.name = `vfx:cp-ring:${i}`;
      ring.visible = false;
      ring.renderOrder = 2;

      const progress = new Mesh(this.cpDiscGeom, progressMat);
      progress.name = `vfx:cp-progress:${i}`;
      progress.visible = false;
      progress.renderOrder = 1;

      const spire = new Mesh(this.cpSpireGeom, spireMat);
      spire.name = `vfx:cp-spire:${i}`;
      spire.visible = false;
      spire.renderOrder = 3;

      parent.add(ring, progress, spire);
      this.controlPoints.push({ ring, progress, spire, ringMat, progressMat, spireMat });
    }

    // 3. Expansion pad rings (single instanced draw call).
    this.padRingGeom = new RingGeometry(0.76, 1.0, 24);
    this.padRingGeom.rotateX(-Math.PI / 2);
    this.padMat = new MeshBasicNodeMaterial({
      color: UI.supply,
      transparent: true,
      opacity: 0.38,
      depthWrite: false,
    });
    this.padMesh = new InstancedMesh(this.padRingGeom, this.padMat, MAX_PADS);
    this.padMesh.name = "vfx:pads";
    this.padMesh.count = 0;
    this.padMesh.visible = false;
    this.padMesh.frustumCulled = false;
    this.padMesh.renderOrder = 1;
    parent.add(this.padMesh);

    // 4. Leader power telegraph rings pool.
    this.teleRingGeom = new RingGeometry(0.9, 1.0, 36);
    this.teleRingGeom.rotateX(-Math.PI / 2);
    this.teleDiscGeom = new CircleGeometry(0.89, 36);
    this.teleDiscGeom.rotateX(-Math.PI / 2);
    for (let i = 0; i < MAX_TELEGRAPHS; i++) {
      const ringMat = new MeshBasicNodeMaterial({
        color: FALLBACK_SIGNATURE_HEX,
        transparent: true,
        opacity: VFX.telegraph.minAlpha,
        depthWrite: false,
      });
      const fillMat = new MeshBasicNodeMaterial({
        color: FALLBACK_SIGNATURE_HEX,
        transparent: true,
        opacity: VFX.telegraph.minAlpha * 0.4,
        depthWrite: false,
      });
      const ring = new Mesh(this.teleRingGeom, ringMat);
      ring.name = `vfx:telegraph-ring:${i}`;
      ring.visible = false;
      ring.renderOrder = 5;

      const fill = new Mesh(this.teleDiscGeom, fillMat);
      fill.name = `vfx:telegraph-fill:${i}`;
      fill.visible = false;
      fill.renderOrder = 4;

      parent.add(ring, fill);
      this.telegraphs.push({ ring, fill, ringMat, fillMat });
    }

    // 5. Sweep beams.
    this.beamGeom = new CylinderGeometry(1, 1, BEAM_HEIGHT, 12, 1, true);
    this.beamGeom.translate(0, BEAM_HEIGHT / 2, 0);
    this.beamDiscGeom = new CircleGeometry(1, 24);
    this.beamDiscGeom.rotateX(-Math.PI / 2);
    const flat = (color: string, opacity: number) =>
      new MeshBasicNodeMaterial({ color, transparent: true, opacity, depthWrite: false, side: DoubleSide });
    this.beamMats = [
      flat(VFX.hazard.light, 0.95),
      flat(FALLBACK_SIGNATURE_HEX, 0.45),
      flat(FALLBACK_SIGNATURE_HEX, 0.7),
    ];
    const [core, sheath, scorch] = this.beamMats as [
      MeshBasicNodeMaterial,
      MeshBasicNodeMaterial,
      MeshBasicNodeMaterial,
    ];
    for (let i = 0; i < MAX_BEAMS; i++) {
      const beam = new Group();
      beam.name = `vfx:beam:${i}`;
      beam.visible = false;
      const inner = new Mesh(this.beamGeom, core);
      inner.scale.set(0.9, 1, 0.9);
      const outer = new Mesh(this.beamGeom, sheath);
      outer.scale.set(2.2, 1, 2.2);
      const disc = new Mesh(this.beamDiscGeom, scorch);
      disc.scale.set(4, 1, 4);
      disc.position.y = 0.3;
      for (const m of [inner, outer, disc]) m.renderOrder = 7;
      beam.add(inner, outer, disc);
      parent.add(beam);
      this.beams.push(beam);
    }
  }

  /** Stands a beam on the front of every beam sweep the viewer may see. `canSee` answers for a point in metres. */
  updateBeams(
    sweeps: readonly MatchStateSweep[] | undefined,
    drawnTick: number,
    ground: GroundSampler,
    canSee: (player: number, x: number, z: number) => boolean,
    reducedMotion: boolean,
  ): void {
    let n = 0;
    for (const sweep of sweeps ?? []) {
      if (n >= this.beams.length || !BEAM_POWERS.has(sweep.powerId)) continue;
      const at = beamFront(sweep, drawnTick);
      if (!at || !canSee(sweep.player, at.x, at.z)) continue;
      const beam = this.beams[n++] as Group;
      // A slow swell of the width; still with reduced motion.
      const swell = reducedMotion ? 1 : 1 + 0.12 * Math.sin(drawnTick * 0.9);
      beam.scale.set(swell, 1, swell);
      beam.position.set(at.x, ground(at.x, at.z), at.z);
      beam.visible = true;
    }
    for (let i = n; i < this.beams.length; i++) (this.beams[i] as Group).visible = false;
  }

  update(
    dt: number,
    snapshot: Int32Array,
    interp: EntityInterpolator,
    ground: GroundSampler,
    matchState: MatchStatePayload | null,
    teamPalette?: TeamPaletteId,
    drawnTick = snapshot[0] as number,
    sees: Sees = seesAll,
  ): void {
    const safeDt = dt > 0 && Number.isFinite(dt) ? dt : 0;
    this.elapsedSec += safeDt;

    if (teamPalette !== undefined && teamPalette !== this.palette) {
      this.palette = teamPalette;
      this.teamRgb = teamColorsLinear(teamPalette);
    }

    this.updateTracers(snapshot, interp, ground, drawnTick, sees);
    this.updateObjectives(matchState, ground);
  }

  /** A shot the sim fired on tick `firedTick`. Leaves `muzzle` at the end of the barrel. */
  fire(event: ShotEvent, firedTick: number, ground: GroundSampler): void {
    const shot = projectileFor(event.attackerType, event.def);
    const ax = event.x / 65536;
    const az = event.y / 65536;
    const tx = event.toX / 65536;
    const tz = event.toY / 65536;
    // The shot leaves the end of the barrel, not the middle of the hull.
    const flat = Math.hypot(tx - ax, tz - az);
    const reach = flat > 0.01 ? Math.min(shot.reach, flat / 2) / flat : 0;
    const m = this.muzzle;
    m.x = ax + (tx - ax) * reach;
    m.z = az + (tz - az) * reach;
    m.y = ground(ax, az) + muzzleLift(event.attackerType, event.def);
    this.tracers.add(
      m.x,
      m.y,
      m.z,
      tx,
      ground(tx, tz) + impactLift(false, event.lobbed),
      tz,
      firedTick,
      event.flightTicks,
      event.player,
      event.lobbed ? NO_ENTITY : event.target,
      shot,
    );
  }

  private updateTracers(
    snapshot: Int32Array,
    interp: EntityInterpolator,
    ground: GroundSampler,
    drawnTick: number,
    sees: Sees,
  ): void {
    const pool = this.tracers;
    pool.expire(drawnTick);

    const n = snapshot[1] as number;
    const lookup = this.idToIndex;
    for (let i = 0; i < n; i++) {
      const id = snapshot[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE + SnapField.Id] as number;
      if (id >= 0 && id < lookup.length) lookup[id] = i;
    }
    // A direct shot follows its target while the player can see it.
    for (let i = 0; i < pool.capacity; i++) {
      const target = pool.target[i] as number;
      if (pool.active[i] === 0 || target === NO_ENTITY) continue;
      const ti = lookup[target] as number;
      if (ti < 0) continue;
      const to = SNAPSHOT_HEADER + ti * SNAPSHOT_STRIDE;
      const tx = interp.x[ti] as number;
      const tz = interp.z[ti] as number;
      pool.x1[i] = tx;
      pool.z1[i] = tz;
      pool.y1[i] =
        ground(tx, tz) + muzzleLift(snapshot[to + SnapField.Type] as number, snapshot[to + SnapField.Def] as number);
    }
    // Clear only touched lookup entries (matches EntityInterpolator).
    for (let i = 0; i < n; i++) {
      const id = snapshot[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE + SnapField.Id] as number;
      if (id >= 0 && id < lookup.length) lookup[id] = -1;
    }

    const matArr = this.tracerMesh.instanceMatrix.array as Float32Array;
    const colArr = this.tracerColorAttr.array as Float32Array;
    const team = this.teamRgb;

    let count = 0;
    for (let i = 0; i < pool.capacity; i++) {
      if (pool.active[i] === 0) continue;
      const ax = pool.x0[i] as number;
      const ay = pool.y0[i] as number;
      const az = pool.z0[i] as number;
      const dx = (pool.x1[i] as number) - ax;
      const dy = (pool.y1[i] as number) - ay;
      const dz = (pool.z1[i] as number) - az;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist < 0.01) continue;

      const shot = pool.shot[i] ?? null;
      const arc = pool.arc[i] as number;
      const t = pool.progress(i, drawnTick);
      const owner = pool.owner[i] as number;
      // Along the line, plus the parabola; the bolt lies along the direction of flight.
      const rise = dy + arc * 4 * (1 - 2 * t);
      this.dir.set(dx, rise, dz).normalize();
      this.quat.setFromUnitVectors(this.zAxis, this.dir);

      const boltLen = Math.min(dist, shot ? shot.length : Math.max(1.4, dist * 0.4));
      // The bolt's ends stay between muzzle and target.
      const along = boltLen * 0.5 + Math.max(0, dist - boltLen) * t;
      const k = along / dist;
      this.pos.set(ax + dx * k, ay + dy * k + arc * 4 * t * (1 - t), az + dz * k);
      const width = shot?.width ?? 1;
      this.scale.set(width, width, boltLen);
      // Fog: an enemy's shot shows only over ground the player can see.
      if (!sees(owner, this.pos.x, this.pos.z)) continue;
      this.mat.compose(this.pos, this.quat, this.scale);
      this.mat.toArray(matArr, count * 16);

      const teamIdx = colorSlot(owner, team);
      const ci = count * 3;
      colArr[ci] = Math.min(1, (team[teamIdx * 3] as number) * 1.15 + 0.18);
      colArr[ci + 1] = Math.min(1, (team[teamIdx * 3 + 1] as number) * 1.15 + 0.18);
      colArr[ci + 2] = Math.min(1, (team[teamIdx * 3 + 2] as number) * 1.15 + 0.18);
      count++;
    }

    this.tracerMesh.count = count;
    this.tracerMesh.visible = count > 0;
    if (count > 0) {
      markPrefix(this.tracerMesh.instanceMatrix, count * 16);
      markPrefix(this.tracerColorAttr, count * 3);
    }
  }

  private updateObjectives(matchState: MatchStatePayload | null, ground: GroundSampler): void {
    const team = this.teamRgb;

    // Control points.
    const cps = matchState?.controlPoints;
    const cpCount = cps ? Math.min(cps.length, this.controlPoints.length) : 0;
    for (let i = 0; i < this.controlPoints.length; i++) {
      const vis = this.controlPoints[i] as ControlPointVisual;
      if (i >= cpCount || !cps) {
        vis.ring.visible = false;
        vis.progress.visible = false;
        vis.spire.visible = false;
        continue;
      }
      const cp = cps[i];
      if (!cp) {
        vis.ring.visible = false;
        vis.progress.visible = false;
        vis.spire.visible = false;
        continue;
      }
      const gy = ground(cp.x, cp.y);
      const r = Math.max(1, cp.radius);
      const owned = cp.ownerTeam >= 0 && cp.ownerTeam < 255;

      if (owned) {
        const ti = colorSlot(cp.ownerTeam, team);
        vis.ringMat.color.setRGB(team[ti * 3] as number, team[ti * 3 + 1] as number, team[ti * 3 + 2] as number);
        vis.spireMat.color.setRGB(team[ti * 3] as number, team[ti * 3 + 1] as number, team[ti * 3 + 2] as number);
      } else {
        vis.ringMat.color.copy(this.neutralColor);
        vis.spireMat.color.copy(this.neutralColor);
      }

      vis.ring.position.set(cp.x, gy + 0.18, cp.y);
      vis.ring.scale.set(r, r, r);
      vis.ring.visible = true;

      vis.spire.position.set(cp.x, gy + SPIRE_HEIGHT * 0.5, cp.y);
      vis.spire.visible = true;

      const pct = Math.min(100, Math.max(0, cp.progressPct));
      if (pct > 0) {
        const progTeam = cp.capTeam >= 0 && cp.capTeam < 255 ? cp.capTeam : cp.ownerTeam;
        if (progTeam >= 0 && progTeam < 255) {
          const ti = colorSlot(progTeam, team);
          vis.progressMat.color.setRGB(team[ti * 3] as number, team[ti * 3 + 1] as number, team[ti * 3 + 2] as number);
        } else {
          vis.progressMat.color.copy(this.neutralColor);
        }
        const pr = r * (pct / 100);
        vis.progress.position.set(cp.x, gy + 0.14, cp.y);
        vis.progress.scale.set(pr, pr, pr);
        vis.progress.visible = true;
      } else {
        vis.progress.visible = false;
      }
    }

    // Expansion pads (hidden once claimed by a hub).
    const pads = matchState?.pads;
    const padArr = this.padMesh.instanceMatrix.array as Float32Array;
    let padCount = 0;
    if (pads) {
      for (let i = 0; i < pads.length && padCount < MAX_PADS; i++) {
        const pad = pads[i];
        if (!pad || pad.hubId !== NO_ENTITY) continue;
        const gy = ground(pad.x, pad.y);
        const m = padCount * 16;
        padArr[m] = PAD_RING_RADIUS;
        padArr[m + 1] = 0;
        padArr[m + 2] = 0;
        padArr[m + 3] = 0;
        padArr[m + 4] = 0;
        padArr[m + 5] = PAD_RING_RADIUS;
        padArr[m + 6] = 0;
        padArr[m + 7] = 0;
        padArr[m + 8] = 0;
        padArr[m + 9] = 0;
        padArr[m + 10] = PAD_RING_RADIUS;
        padArr[m + 11] = 0;
        padArr[m + 12] = pad.x;
        padArr[m + 13] = gy + 0.15;
        padArr[m + 14] = pad.y;
        padArr[m + 15] = 1;
        padCount++;
      }
    }
    this.padMesh.count = padCount;
    this.padMesh.visible = padCount > 0;
    if (padCount > 0) markPrefix(this.padMesh.instanceMatrix, padCount * 16);

    // Leader power telegraphs.
    const powers = matchState?.pendingPowers;
    const teleCount = powers ? Math.min(powers.length, this.telegraphs.length) : 0;
    const alpha = telegraphOpacity(this.elapsedSec);
    const fillAlpha = Math.min(VFX.maxAlphaOverUnits, alpha * 0.45);
    for (let i = 0; i < this.telegraphs.length; i++) {
      const vis = this.telegraphs[i] as TelegraphVisual;
      if (i >= teleCount || !powers) {
        vis.ring.visible = false;
        vis.fill.visible = false;
        continue;
      }
      const pw = powers[i];
      if (!pw) {
        vis.ring.visible = false;
        vis.fill.visible = false;
        continue;
      }
      const gy = ground(pw.x, pw.y);
      const r = Math.max(1, pw.radiusM);
      const hex = leaderSignatureHex(pw.leaderId);
      vis.ringMat.color.set(hex);
      vis.ringMat.opacity = alpha;
      vis.ring.position.set(pw.x, gy + 0.24, pw.y);
      vis.ring.scale.set(r, r, r);
      vis.ring.visible = true;

      const total = Math.max(1, pw.totalTicks);
      const progress = Math.min(1, Math.max(0.05, 1 - pw.remainingTicks / total));
      const fillR = r * progress;
      vis.fillMat.color.set(hex);
      vis.fillMat.opacity = fillAlpha;
      vis.fill.position.set(pw.x, gy + 0.2, pw.y);
      vis.fill.scale.set(fillR, fillR, fillR);
      vis.fill.visible = true;
    }
  }

  /** Drops the tracers in flight. */
  clearTracers(): void {
    this.tracers.clear();
    this.tracerMesh.count = 0;
    this.tracerMesh.visible = false;
  }

  dispose(): void {
    this.tracerMesh.removeFromParent();
    this.tracerMesh.dispose();
    this.tracerGeom.dispose();
    this.tracerMat.dispose();

    for (const cp of this.controlPoints) {
      cp.ring.removeFromParent();
      cp.progress.removeFromParent();
      cp.spire.removeFromParent();
      cp.ringMat.dispose();
      cp.progressMat.dispose();
      cp.spireMat.dispose();
    }
    this.cpRingGeom.dispose();
    this.cpDiscGeom.dispose();
    this.cpSpireGeom.dispose();

    this.padMesh.removeFromParent();
    this.padMesh.dispose();
    this.padRingGeom.dispose();
    this.padMat.dispose();

    for (const t of this.telegraphs) {
      t.ring.removeFromParent();
      t.fill.removeFromParent();
      t.ringMat.dispose();
      t.fillMat.dispose();
    }
    this.teleRingGeom.dispose();
    this.teleDiscGeom.dispose();

    for (const beam of this.beams) beam.removeFromParent();
    for (const m of this.beamMats) m.dispose();
    this.beamGeom.dispose();
    this.beamDiscGeom.dispose();
  }
}

function markPrefix(attr: InstancedBufferAttribute, floats: number): void {
  attr.clearUpdateRanges();
  attr.addUpdateRange(0, floats);
  attr.needsUpdate = true;
}
