/**
 * Instanced unit rendering (FL-027, ADR-0007). An entity is drawn with its 3D model (`model-table.ts`,
 * one instanced draw per model and LOD) once that has loaded. Until then, and for defs without one, it is one
 * of 10 procedural silhouette archetypes, again one `InstancedMesh` each.
 * Per-instance data: translation (interpolated, see `EntityInterpolator`), vertical scale
 * (`0.55` while under construction), and team colour from `@faultline/art-tokens`.
 * Only the used prefix of each instance buffer is uploaded.
 */
import { BIOMES, RELATION_COLORS, TEAM_COLORS, type TeamPaletteId } from "@faultline/art-tokens";
import { BUILDINGS, UNITS } from "@faultline/content";
import {
  EntityType,
  MAX_ENTITIES,
  NEUTRAL_PLAYER,
  NO_ENTITY,
  SNAPSHOT_HEADER,
  SNAPSHOT_STRIDE,
  SnapEntityFlag,
  SnapField,
} from "@faultline/sim";
import { attribute, float, max, mix, normalWorld, smoothstep, uv, vec3 } from "three/tsl";
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  CylinderGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  type Material,
  MeshBasicNodeMaterial,
  type Object3D,
  PlaneGeometry,
} from "three/webgpu";
import { Facing, yawTowards } from "./facing.ts";
import { InstanceBuckets } from "./instance-buckets.ts";
import type { EntityInterpolator } from "./interpolation.ts";
import type { ModelLibrary, ModelMesh } from "./model-library.ts";
import { type Lod, lodFor, modelFor } from "./model-table.ts";
import { biomeLight, type ToonLight, toonMaterial } from "./toon-material.ts";
import { motionClass, type Pose, TURN_BY_CLASS, UnitMotion } from "./unit-motion.ts";
import { type Wreck, type WreckPose, Wrecks } from "./wrecks.ts";

const CONSTRUCTION_SCALE_Y = 0.55;
export const ENTRENCHED_SCALE_Y = 0.82;
const AIR_HOVER_HEIGHT = 3.2;
/** How much white a hit adds, and under reduced motion. A building is large, so it takes a fraction. */
const FLASH_STRENGTH = 0.3;
const FLASH_STRENGTH_CALM = 0.15;
const FLASH_STRUCTURE = 0.3;

const Archetype = {
  Hub: 0,
  Building: 1,
  Infantry: 2,
  Dozer: 3,
  Turret: 4,
  Tank: 5,
  Air: 6,
  Walker: 7,
  Artillery: 8,
  Titan: 9,
  Crystal: 10,
} as const;
type ArchetypeId = (typeof Archetype)[keyof typeof Archetype];

export interface UnitShape {
  type: number;
  archetype: string;
  /** Bounding box size (m): width, height, depth. */
  size: readonly [number, number, number];
  capacity: number;
  hoverHeight: number;
}

/**
 * Rendered archetype buckets, in draw order.
 * Indices 0..3 stay aligned with Hub / Building / Unit (infantry fallback) / Dozer so
 * `UNIT_SHAPES.findIndex((s) => s.type === EntityType.Unit)` resolves to the default infantry shape.
 */
export const UNIT_SHAPES: readonly UnitShape[] = [
  { type: EntityType.Hub, archetype: "hub", size: [6, 3.8, 6], capacity: 64, hoverHeight: 0 },
  { type: EntityType.Building, archetype: "building", size: [3.6, 2.8, 3.6], capacity: 1024, hoverHeight: 0 },
  { type: EntityType.Unit, archetype: "infantry", size: [1.1, 1.4, 1.1], capacity: 4096, hoverHeight: 0 },
  { type: EntityType.Dozer, archetype: "dozer", size: [2.2, 1.35, 3.0], capacity: 1024, hoverHeight: 0 },
  { type: EntityType.Building, archetype: "turret", size: [2.2, 2.6, 2.2], capacity: 512, hoverHeight: 0 },
  { type: EntityType.Unit, archetype: "tank", size: [2.2, 1.5, 3.0], capacity: 1024, hoverHeight: 0 },
  { type: EntityType.Unit, archetype: "air", size: [3.2, 1.1, 2.6], capacity: 512, hoverHeight: AIR_HOVER_HEIGHT },
  { type: EntityType.Unit, archetype: "walker", size: [2.0, 2.2, 2.0], capacity: 512, hoverHeight: 0 },
  { type: EntityType.Unit, archetype: "artillery", size: [2.4, 1.9, 3.1], capacity: 512, hoverHeight: 0 },
  { type: EntityType.Unit, archetype: "titan", size: [4.2, 5.2, 3.8], capacity: 128, hoverHeight: 0 },
  { type: EntityType.Building, archetype: "crystal", size: [4.2, 3.6, 4.2], capacity: 64, hoverHeight: 0 },
];

const UNIT_ARCHETYPE_BY_DEF: Uint8Array = (() => {
  const arr = new Uint8Array(UNITS.length);
  for (let i = 0; i < UNITS.length; i++) {
    const role = UNITS[i]?.role;
    switch (role) {
      case "terraformer":
        arr[i] = Archetype.Dozer;
        break;
      case "mainTank":
      case "scout":
        arr[i] = Archetype.Tank;
        break;
      case "aircraft":
        arr[i] = Archetype.Air;
        break;
      case "antiAir":
        arr[i] = Archetype.Walker;
        break;
      case "artillery":
        arr[i] = Archetype.Artillery;
        break;
      case "super":
        arr[i] = Archetype.Titan;
        break;
      default:
        arr[i] = Archetype.Infantry;
        break;
    }
  }
  return arr;
})();

const BUILDING_ARCHETYPE_BY_DEF: Uint8Array = (() => {
  const arr = new Uint8Array(BUILDINGS.length);
  for (let i = 0; i < BUILDINGS.length; i++) {
    const b = BUILDINGS[i];
    if (!b) continue;
    if (b.id === "crystal_core") arr[i] = Archetype.Crystal;
    else arr[i] = b.slot === "turret" || b.id === "seed_pod" ? Archetype.Turret : Archetype.Building;
  }
  return arr;
})();

function resolveArchetype(type: number, def: number): number {
  switch (type) {
    case EntityType.Hub:
      return Archetype.Hub;
    case EntityType.Dozer:
      return Archetype.Dozer;
    case EntityType.Building:
      return def >= 0 && def < BUILDING_ARCHETYPE_BY_DEF.length
        ? (BUILDING_ARCHETYPE_BY_DEF[def] as number)
        : Archetype.Building;
    case EntityType.Unit:
      return def >= 0 && def < UNIT_ARCHETYPE_BY_DEF.length
        ? (UNIT_ARCHETYPE_BY_DEF[def] as number)
        : Archetype.Infantry;
    default:
      return -1;
  }
}

/** Linear-RGB team colours by player slot, then the neutral colour. `colorSlot` finds an owner's place. */
export function teamColorsLinear(palette: TeamPaletteId = "default"): Float32Array {
  const hexes = [...TEAM_COLORS[palette], RELATION_COLORS.neutral];
  const out = new Float32Array(hexes.length * 3);
  const c = new Color();
  hexes.forEach((h, i) => {
    c.set(h); // sRGB hex → linear working space
    out[i * 3] = c.r;
    out[i * 3 + 1] = c.g;
    out[i * 3 + 2] = c.b;
  });
  return out;
}

/** An owner's place in `teamColorsLinear`: slots beyond the palette wrap, and what nobody owns is neutral. */
export function colorSlot(owner: number, teamRgb: Float32Array): number {
  const teams = teamRgb.length / 3 - 1;
  return owner === NEUTRAL_PLAYER ? teams : ((owner % teams) + teams) % teams;
}

/** World-space ground height (m) at world x/z (m). */
export type GroundSampler = (x: number, z: number) => number;

export interface UnitModels {
  library: ModelLibrary;
  /** The faction index of a player slot, or -1 while unknown. */
  factionOf: (player: number) => number;
  /** Map centre (m): newcomers face it. */
  centre: readonly [number, number];
}

export class UnitsRenderer {
  readonly meshes: InstancedMesh[] = [];
  readonly buckets: InstanceBuckets;
  /**
   * Grounding for when shadows are off: a soft disc under each drawn entity. Filled from the same records as
   * the meshes, so what is hidden leaves none.
   */
  readonly blobs: InstancedMesh;
  private blobsOn = false;
  private readonly material: Material;
  private readonly blobMaterial: MeshBasicNodeMaterial;
  private readonly blobRadii: number[];
  private readonly halfHeights: number[];
  private readonly hoverHeights: number[];
  private teamRgb: Float32Array;
  private readonly models: UnitModels | undefined;
  private readonly facing = new Facing();
  /** Bob, tilt, recoil and hit flash. */
  readonly motion = new UnitMotion();
  /** The dying. */
  private readonly wrecks = new Wrecks();
  private readonly pose: Pose = { x: 0, y: 0, z: 0, pitch: 0, roll: 0, flash: 0 };
  private readonly wreckPose: WreckPose = { drop: 0, pitch: 0, roll: 0, shade: 1 };
  private flashStrength = FLASH_STRENGTH;
  /** Camera distance (m), which picks the LOD. */
  viewDistance = 95;
  /** By snapshot record: the top of the model drawn there above its ground (m), 0 for a procedural shape. */
  readonly tops = new Float32Array(MAX_ENTITIES);
  private readonly headings = new Float32Array(MAX_ENTITIES);
  private readonly rowOfId = new Int32Array(MAX_ENTITIES).fill(-1);
  /** Snapshot records per model mesh this frame. */
  private readonly modelRecords = new Map<ModelMesh, number[]>();
  private readonly wreckMeshes: (ModelMesh | null)[] = [];

  constructor(
    parent: Object3D,
    palette: TeamPaletteId = "default",
    light: ToonLight = biomeLight(BIOMES.canyon),
    models?: UnitModels,
  ) {
    this.models = models;
    const material = toonMaterial(light, "unit");
    // Darker feet and sides, lighter tops: the placeholder shapes get volume, and team colour reads from above.
    const height = mix(float(0.76), float(1.14), attribute("lift", "float"));
    material.colorNode = vec3(height.mul(mix(float(0.8), float(1), max(normalWorld.y, 0))));
    this.material = material;
    this.blobRadii = UNIT_SHAPES.map((s) => Math.max(s.size[0], s.size[2]) * 0.8);
    this.blobMaterial = new MeshBasicNodeMaterial({ color: 0x000000, transparent: true, depthWrite: false });
    this.blobMaterial.opacityNode = smoothstep(0.5, 0.24, uv().sub(0.5).length()).mul(0.5);
    const disc = new PlaneGeometry(2, 2);
    disc.rotateX(-Math.PI / 2);
    this.blobs = new InstancedMesh(disc, this.blobMaterial, MAX_ENTITIES);
    this.blobs.name = "units:blobs";
    this.blobs.count = 0;
    this.blobs.visible = false;
    this.blobs.frustumCulled = false;
    parent.add(this.blobs);
    this.buckets = new InstanceBuckets(
      UNIT_SHAPES.map((s) => s.type),
      UNIT_SHAPES.map((s) => s.capacity),
    );
    this.halfHeights = UNIT_SHAPES.map((s) => s.size[1] / 2);
    this.hoverHeights = UNIT_SHAPES.map((s) => s.hoverHeight);
    this.teamRgb = teamColorsLinear(palette);
    for (let i = 0; i < UNIT_SHAPES.length; i++) {
      const shape = UNIT_SHAPES[i] as UnitShape;
      const geom = buildArchetypeGeometry(i as ArchetypeId, shape.size[1]);
      const mesh = new InstancedMesh(geom, this.material, shape.capacity);
      mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(shape.capacity * 3), 3);
      mesh.count = 0;
      mesh.visible = false;
      // Instances span the map; per-instance culling is a later LOD ticket.
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.name = `units:${shape.archetype}`;
      this.meshes.push(mesh);
      parent.add(mesh);
    }
  }

  setReducedMotion(on: boolean): void {
    this.motion.reducedMotion = on;
    this.wrecks.reducedMotion = on;
    this.flashStrength = on ? FLASH_STRENGTH_CALM : FLASH_STRENGTH;
  }

  /** Entity `id` fired: it kicks back. */
  fire(id: number): void {
    this.motion.fire(id);
  }

  /** The player watched entity `id` die at (x, z): it topples where it stood. */
  collapse(id: number, type: number, def: number, owner: number, x: number, z: number, expired: boolean): void {
    this.wrecks.add(motionClass(type, def), type, def, owner, x, z, this.facing.last(id), expired);
  }

  /** Forgets motion and wrecks: for a catch-up, resync or rejoin. */
  reset(): void {
    this.motion.reset();
    this.wrecks.clear();
  }

  setBlobShadows(on: boolean): void {
    this.blobsOn = on;
    if (!on) this.blobs.visible = false;
  }

  setTeamPalette(palette: TeamPaletteId): void {
    this.teamRgb = teamColorsLinear(palette);
  }

  /** Instanced draws issued for units this frame (non-empty buckets and model meshes). */
  get drawCalls(): number {
    let n = this.buckets.drawCount;
    for (const model of this.modelRecords.keys()) if (model.mesh.count > 0) n++;
    return n;
  }

  get instances(): number {
    let n = 0;
    for (const m of this.meshes) n += m.count;
    for (const m of this.modelRecords.keys()) n += m.mesh.count;
    return n;
  }

  /** Rebuild instance buffers from `cur` with positions from `interp` (same record order). */
  update(cur: Int32Array, interp: EntityInterpolator, ground: GroundSampler, dt = 1 / 60): void {
    const buckets = this.buckets;
    buckets.counts.fill(0);
    buckets.overflow = 0;
    buckets.unrendered = 0;
    const entityCount = cur[1] as number;
    const models = this.models;
    for (const list of this.modelRecords.values()) list.length = 0;
    const lod = lodFor(this.viewDistance, entityCount);
    this.indexIds(cur, entityCount);
    this.wrecks.advance(dt);
    for (let i = 0; i < entityCount; i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      this.tops[i] = 0;
      // Followed even before a model arrives, so that it appears already facing the right way.
      this.headings[i] = this.heading(cur, interp, i, models?.centre, dt);
      if (models) {
        const type = cur[o + SnapField.Type] as number;
        const def = cur[o + SnapField.Def] as number;
        const owner = cur[o + SnapField.Owner] as number;
        const spec = modelFor(type, def, models.factionOf(owner));
        if (spec) {
          const model = models.library.ready(spec, lod);
          if (model) {
            let list = this.modelRecords.get(model);
            if (!list) {
              list = [];
              this.modelRecords.set(model, list);
            }
            if (list.length < model.mesh.instanceMatrix.count) {
              list.push(i);
              continue;
            }
          }
        }
      }
      const b = resolveArchetype(cur[o + SnapField.Type] as number, cur[o + SnapField.Def] as number);
      if (b < 0) {
        buckets.unrendered++;
        continue;
      }
      const list = buckets.records[b] as Int32Array;
      const k = buckets.counts[b] as number;
      if (k >= list.length) {
        buckets.overflow++;
        continue;
      }
      list[k] = i;
      buckets.counts[b] = k + 1;
    }

    const blob = this.blobs.instanceMatrix.array as Float32Array;
    let blobs = 0;
    const team = this.teamRgb;
    for (let b = 0; b < this.meshes.length; b++) {
      const mesh = this.meshes[b] as InstancedMesh;
      const count = buckets.counts[b] as number;
      const records = buckets.records[b] as Int32Array;
      const mat = mesh.instanceMatrix.array as Float32Array;
      const col = (mesh.instanceColor as InstancedBufferAttribute).array as Float32Array;
      const half = this.halfHeights[b] as number;
      const hover = this.hoverHeights[b] as number;
      for (let k = 0; k < count; k++) {
        const i = records[k] as number;
        const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
        const flags = cur[o + SnapField.Flags] as number;
        const scaleY =
          (flags & SnapEntityFlag.Building) !== 0
            ? CONSTRUCTION_SCALE_Y
            : (flags & SnapEntityFlag.Entrenched) !== 0
              ? ENTRENCHED_SCALE_Y
              : 1;
        const p = this.posed(cur, interp, i, ground, dt);
        writePoseMatrix(
          mat,
          k,
          this.headings[i] as number,
          p.pitch,
          p.roll,
          1,
          scaleY,
          p.x,
          p.y + half * scaleY + hover,
          p.z,
        );
        if (this.blobsOn && blobs < MAX_ENTITIES)
          writeBlob(blob, blobs++, this.blobRadii[b] as number, p.x, ground(p.x, p.z), p.z);
        const owner = cur[o + SnapField.Owner] as number;
        const t = colorSlot(owner, team);
        const white = p.flash * this.flashOn(cur[o + SnapField.Type] as number);
        for (let c = 0; c < 3; c++) {
          const base = team[t * 3 + c] as number;
          col[k * 3 + c] = base + (1 - base) * white;
        }
      }
      mesh.count = count;
      mesh.visible = count > 0;
      if (count > 0) {
        markPrefix(mesh.instanceMatrix, count * 16);
        markPrefix(mesh.instanceColor as InstancedBufferAttribute, count * 3);
      }
    }
    const wreckModels = this.wreckModels(lod);
    for (const [model, list] of this.modelRecords) {
      const { mesh, spec, team: teamAttr, flash } = model;
      const mat = mesh.instanceMatrix.array as Float32Array;
      const col = teamAttr.array as Float32Array;
      const white = flash.array as Float32Array;
      for (let k = 0; k < list.length; k++) {
        const i = list[k] as number;
        const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
        const flags = cur[o + SnapField.Flags] as number;
        const scaleY =
          (flags & SnapEntityFlag.Building) !== 0
            ? CONSTRUCTION_SCALE_Y
            : (flags & SnapEntityFlag.Entrenched) !== 0
              ? ENTRENCHED_SCALE_Y
              : 1;
        const p = this.posed(cur, interp, i, ground, dt);
        writePoseMatrix(
          mat,
          k,
          this.headings[i] as number,
          p.pitch,
          p.roll,
          spec.scale,
          scaleY,
          p.x,
          p.y + spec.hover,
          p.z,
        );
        this.tops[i] = spec.hover + (model.top - spec.hover) * scaleY;
        white[k] = p.flash * this.flashOn(cur[o + SnapField.Type] as number);
        if (this.blobsOn && blobs < MAX_ENTITIES) {
          const b = resolveArchetype(cur[o + SnapField.Type] as number, cur[o + SnapField.Def] as number);
          writeBlob(blob, blobs++, this.blobRadii[b] as number, p.x, ground(p.x, p.z), p.z);
        }
        const owner = cur[o + SnapField.Owner] as number;
        const t = colorSlot(owner, team);
        col[k * 3] = team[t * 3] as number;
        col[k * 3 + 1] = team[t * 3 + 1] as number;
        col[k * 3 + 2] = team[t * 3 + 2] as number;
      }
      let k = list.length;
      for (let n = 0; n < this.wrecks.list.length; n++) {
        const w = this.wrecks.list[n] as Wreck;
        if (!w.active || wreckModels[n] !== model || k >= mesh.instanceMatrix.count) continue;
        const p = this.wrecks.pose(this.wreckPose, w, model.top - spec.hover, spec.hover);
        const y = ground(w.x, w.z) + spec.hover + p.drop;
        writePoseMatrix(mat, k, w.yaw, p.pitch, p.roll, spec.scale, 1, w.x, y, w.z);
        const t = colorSlot(w.owner, team);
        col[k * 3] = (team[t * 3] as number) * p.shade;
        col[k * 3 + 1] = (team[t * 3 + 1] as number) * p.shade;
        col[k * 3 + 2] = (team[t * 3 + 2] as number) * p.shade;
        white[k] = 0;
        k++;
      }
      mesh.count = k;
      mesh.visible = k > 0;
      if (k > 0) {
        markPrefix(mesh.instanceMatrix, k * 16);
        markPrefix(teamAttr, k * 3);
        markPrefix(flash, k);
      }
    }
    this.blobs.count = blobs;
    this.blobs.visible = blobs > 0;
    if (blobs > 0) markPrefix(this.blobs.instanceMatrix, blobs * 16);
  }

  private flashOn(type: number): number {
    const structure = type === EntityType.Building || type === EntityType.Hub;
    return this.flashStrength * (structure ? FLASH_STRUCTURE : 1);
  }

  /** How record `i` stands this frame (the object is reused). */
  private posed(cur: Int32Array, interp: EntityInterpolator, i: number, ground: GroundSampler, dt: number): Pose {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    const type = cur[o + SnapField.Type] as number;
    const def = cur[o + SnapField.Def] as number;
    return this.motion.pose(
      this.pose,
      cur[o + SnapField.Id] as number,
      (type << 24) | (def << 8) | (cur[o + SnapField.Owner] as number),
      motionClass(type, def),
      interp.x[i] as number,
      interp.z[i] as number,
      this.headings[i] as number,
      cur[o + SnapField.Hp] as number,
      ground,
      dt,
    );
  }

  /** The model each wreck is drawn with, by wreck slot; a wreck without one is not drawn. */
  private wreckModels(lod: Lod): readonly (ModelMesh | null)[] {
    const out = this.wreckMeshes;
    const models = this.models;
    for (let n = 0; n < this.wrecks.list.length; n++) {
      const w = this.wrecks.list[n] as Wreck;
      const spec = models && w.active ? modelFor(w.type, w.def, models.factionOf(w.owner)) : null;
      const model = spec && models ? models.library.ready(spec, lod) : null;
      out[n] = model;
      // Its mesh is visited even when nothing alive uses it.
      if (model && !this.modelRecords.has(model)) this.modelRecords.set(model, []);
    }
    return out;
  }

  private indexIds(cur: Int32Array, count: number): void {
    this.rowOfId.fill(-1);
    for (let i = 0; i < count; i++) {
      const id = cur[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE + SnapField.Id] as number;
      if (id >= 0 && id < this.rowOfId.length) this.rowOfId[id] = i;
    }
  }

  /** The yaw of the entity in record `i`: at its target, along its movement, or as it was. */
  private heading(
    cur: Int32Array,
    interp: EntityInterpolator,
    i: number,
    centre: readonly [number, number] | undefined,
    dt: number,
  ): number {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    const type = cur[o + SnapField.Type] as number;
    const x = interp.x[i] as number;
    const z = interp.z[i] as number;
    const target = cur[o + SnapField.TargetId] as number;
    const row = target !== NO_ENTITY && target >= 0 ? (this.rowOfId[target] ?? -1) : -1;
    const mobile = type === EntityType.Unit || type === EntityType.Dozer;
    return this.facing.update(
      cur[o + SnapField.Id] as number,
      (type << 24) | ((cur[o + SnapField.Def] as number) << 8) | (cur[o + SnapField.Owner] as number),
      x,
      z,
      row >= 0 ? (interp.x[row] as number) : Number.NaN,
      row >= 0 ? (interp.z[row] as number) : Number.NaN,
      // Structures show their front to the default camera.
      mobile && centre ? yawTowards(centre[0] - x, centre[1] - z) : 0,
      dt,
      TURN_BY_CLASS[motionClass(type, cur[o + SnapField.Def] as number)],
    );
  }

  dispose(): void {
    this.models?.library.dispose();
    this.modelRecords.clear();
    for (const m of this.meshes) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.material.dispose();
    this.blobs.removeFromParent();
    this.blobs.geometry.dispose();
    this.blobs.dispose();
    this.blobMaterial.dispose();
  }
}

/** Instance matrix `k`: turned `yaw` about +Y, scaled (height also by `scaleY`), at (x, y, z). Column-major. */
export function writeModelMatrix(
  out: Float32Array,
  k: number,
  yaw: number,
  scale: number,
  scaleY: number,
  x: number,
  y: number,
  z: number,
): void {
  const c = Math.cos(yaw) * scale;
  const s = Math.sin(yaw) * scale;
  const m = k * 16;
  out[m] = c;
  out[m + 1] = 0;
  out[m + 2] = -s;
  out[m + 3] = 0;
  out[m + 4] = 0;
  out[m + 5] = scale * scaleY;
  out[m + 6] = 0;
  out[m + 7] = 0;
  out[m + 8] = s;
  out[m + 9] = 0;
  out[m + 10] = c;
  out[m + 11] = 0;
  out[m + 12] = x;
  out[m + 13] = y;
  out[m + 14] = z;
  out[m + 15] = 1;
}

/** Like `writeModelMatrix`, also pitched about the model's X and rolled about its Z. */
export function writePoseMatrix(
  out: Float32Array,
  k: number,
  yaw: number,
  pitch: number,
  roll: number,
  scale: number,
  scaleY: number,
  x: number,
  y: number,
  z: number,
): void {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  const up = scale * scaleY;
  const m = k * 16;
  out[m] = (c * cr + s * sp * sr) * scale;
  out[m + 1] = cp * sr * scale;
  out[m + 2] = (-s * cr + c * sp * sr) * scale;
  out[m + 3] = 0;
  out[m + 4] = (-c * sr + s * sp * cr) * up;
  out[m + 5] = cp * cr * up;
  out[m + 6] = (s * sr + c * sp * cr) * up;
  out[m + 7] = 0;
  out[m + 8] = s * cp * scale;
  out[m + 9] = -sp * scale;
  out[m + 10] = c * cp * scale;
  out[m + 11] = 0;
  out[m + 12] = x;
  out[m + 13] = y;
  out[m + 14] = z;
  out[m + 15] = 1;
}

/** Blob shadow `k`: a disc of radius `r` just above the ground. */
function writeBlob(out: Float32Array, k: number, r: number, x: number, y: number, z: number): void {
  writeModelMatrix(out, k, 0, r, 1 / r, x, y + 0.05, z);
}

function markPrefix(attr: InstancedBufferAttribute, floats: number): void {
  attr.clearUpdateRanges();
  attr.addUpdateRange(0, floats);
  attr.needsUpdate = true;
}

// ---------------------------------------------------------------- procedural silhouettes

function box(w: number, h: number, d: number, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0): BufferGeometry {
  const g = new BoxGeometry(w, h, d);
  if (rx !== 0) g.rotateX(rx);
  if (ry !== 0) g.rotateY(ry);
  if (rz !== 0) g.rotateZ(rz);
  if (x !== 0 || y !== 0 || z !== 0) g.translate(x, y, z);
  return g;
}

function cyl(
  rt: number,
  rb: number,
  h: number,
  segs: number,
  x = 0,
  y = 0,
  z = 0,
  rx = 0,
  ry = 0,
  rz = 0,
): BufferGeometry {
  const g = new CylinderGeometry(rt, rb, h, segs);
  if (rx !== 0) g.rotateX(rx);
  if (ry !== 0) g.rotateY(ry);
  if (rz !== 0) g.rotateZ(rz);
  if (x !== 0 || y !== 0 || z !== 0) g.translate(x, y, z);
  return g;
}

/**
 * Merges positioned primitive geometries into one indexed `BufferGeometry` with position +
 * normal attributes, normalizing Y so the silhouette spans exact height `targetHeight` centered
 * at y = 0 (bottom at `-targetHeight / 2`, top at `+targetHeight / 2`).
 */
function mergeGeometries(parts: readonly BufferGeometry[], targetHeight: number): BufferGeometry {
  let totalVerts = 0;
  let totalIndices = 0;
  for (const part of parts) {
    if (!part.getAttribute("normal")) part.computeVertexNormals();
    const pos = part.getAttribute("position");
    totalVerts += pos.count;
    totalIndices += part.index ? part.index.count : pos.count;
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;
  for (const part of parts) {
    const pos = part.getAttribute("position");
    const norm = part.getAttribute("normal");
    const count = pos.count;
    for (let i = 0; i < count; i++) {
      const dst = (vOffset + i) * 3;
      positions[dst] = pos.getX(i);
      positions[dst + 1] = pos.getY(i);
      positions[dst + 2] = pos.getZ(i);
      normals[dst] = norm.getX(i);
      normals[dst + 1] = norm.getY(i);
      normals[dst + 2] = norm.getZ(i);
    }
    const idx = part.index;
    if (idx) {
      for (let i = 0; i < idx.count; i++) indices[iOffset + i] = vOffset + idx.getX(i);
      iOffset += idx.count;
    } else {
      for (let i = 0; i < count; i++) indices[iOffset + i] = vOffset + i;
      iOffset += count;
    }
    vOffset += count;
    part.dispose();
  }

  // Normalize vertical bounds cleanly to [-targetHeight/2, +targetHeight/2].
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 1; i < positions.length; i += 3) {
    const y = positions[i] as number;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const spanY = maxY - minY;
  const scaleY = spanY > 1e-4 ? targetHeight / spanY : 1;
  const centerY = (minY + maxY) * 0.5;
  for (let i = 1; i < positions.length; i += 3) {
    positions[i] = ((positions[i] as number) - centerY) * scaleY;
  }

  const lift = new Float32Array(totalVerts);
  for (let i = 0; i < totalVerts; i++) lift[i] = (positions[i * 3 + 1] as number) / targetHeight + 0.5;

  const out = new BufferGeometry();
  out.setAttribute("lift", new BufferAttribute(lift, 1));
  out.setAttribute("position", new BufferAttribute(positions, 3));
  out.setAttribute("normal", new BufferAttribute(normals, 3));
  out.setIndex(new BufferAttribute(indices, 1));
  out.computeBoundingSphere();
  out.computeBoundingBox();
  return out;
}

function buildArchetypeGeometry(archetype: ArchetypeId, height: number): BufferGeometry {
  switch (archetype) {
    case Archetype.Hub:
      // Broad chamfered command citadel base + upper deck + central tower + 4 buttresses + mast.
      return mergeGeometries(
        [
          cyl(3.2, 3.65, 0.9, 8, 0, 0.45, 0),
          box(4.1, 0.85, 4.1, 0, 1.32, 0),
          cyl(1.15, 1.55, 1.45, 6, 0, 2.45, 0),
          cyl(0.65, 0.95, 0.35, 6, 0, 3.25, 0),
          cyl(0.14, 0.2, 0.85, 6, 0, 3.8, 0),
          box(1.05, 1.65, 1.05, 1.95, 0.82, 1.95),
          box(1.05, 1.65, 1.05, -1.95, 0.82, 1.95),
          box(1.05, 1.65, 1.05, 1.95, 0.82, -1.95),
          box(1.05, 1.65, 1.05, -1.95, 0.82, -1.95),
        ],
        height,
      );
    case Archetype.Building:
      // Foundation slab + main industrial hall + stepped roof housing + gantry + exhaust stack.
      return mergeGeometries(
        [
          box(3.5, 0.55, 3.5, 0, 0.275, 0),
          box(2.9, 1.4, 2.5, 0, 1.25, -0.1),
          box(2.1, 0.58, 1.65, -0.15, 2.24, -0.15),
          box(1.5, 0.92, 0.85, 0, 0.72, 1.25),
          cyl(0.28, 0.36, 1.05, 8, 0.95, 2.28, -0.75),
        ],
        height,
      );
    case Archetype.Crystal:
      // A cluster of pointed shards on a low rock: nothing anybody built.
      return mergeGeometries(
        [
          cyl(1.8, 2.1, 0.5, 6, 0, 0.25, 0),
          cyl(0, 1.1, 3.2, 5, 0, 2.0, 0),
          cyl(0, 0.75, 2.3, 5, 1.15, 1.4, 0.35, 0, 0, -0.45),
          cyl(0, 0.65, 2.0, 5, -1.1, 1.3, -0.4, 0.2, 0, 0.5),
          cyl(0, 0.55, 1.7, 5, -0.15, 1.15, 1.15, 0.55, 0, 0),
        ],
        height,
      );
    case Archetype.Turret:
      // Octagonal base bunker + pedestal + turret block + twin barrels + sensor dome.
      return mergeGeometries(
        [
          cyl(1.05, 1.32, 0.75, 8, 0, 0.375, 0),
          cyl(0.68, 0.82, 0.9, 8, 0, 1.15, 0),
          box(1.22, 0.72, 1.35, 0, 1.88, -0.05),
          cyl(0.12, 0.14, 1.5, 6, 0.28, 1.9, 1.05, Math.PI / 2, 0, 0),
          cyl(0.12, 0.14, 1.5, 6, -0.28, 1.9, 1.05, Math.PI / 2, 0, 0),
          cyl(0.32, 0.42, 0.36, 6, 0, 2.42, -0.15),
        ],
        height,
      );
    case Archetype.Dozer:
      // Unmistakable wide angled front plow blade + tracked hull + raised cab + rear terraform coil.
      return mergeGeometries(
        [
          box(0.55, 0.6, 2.15, 0.82, 0.3, -0.12),
          box(0.55, 0.6, 2.15, -0.82, 0.3, -0.12),
          box(1.3, 0.56, 1.9, 0, 0.48, -0.12),
          box(1.05, 0.58, 0.95, 0, 1.0, 0.18),
          box(2.55, 0.88, 0.32, 0, 0.48, 1.24, -0.25, 0, 0),
          box(0.22, 0.22, 0.78, 0.72, 0.38, 0.9),
          box(0.22, 0.22, 0.78, -0.72, 0.38, 0.9),
          cyl(0.34, 0.44, 0.82, 8, 0, 0.9, -0.78),
          cyl(0.46, 0.46, 0.16, 8, 0, 1.22, -0.78),
        ],
        height,
      );
    case Archetype.Infantry:
      // Tight 3-trooper squad cluster with helmets and forward rifle silhouettes.
      return mergeGeometries(
        [
          // Front center trooper
          box(0.32, 0.5, 0.24, 0, 0.25, 0.34),
          box(0.4, 0.5, 0.28, 0, 0.75, 0.34),
          cyl(0.16, 0.19, 0.32, 6, 0, 1.18, 0.34),
          box(0.1, 0.1, 0.58, 0.22, 0.78, 0.62),
          // Rear left trooper
          box(0.3, 0.48, 0.24, -0.38, 0.24, -0.26),
          box(0.38, 0.48, 0.26, -0.38, 0.7, -0.26),
          cyl(0.15, 0.18, 0.28, 6, -0.38, 1.1, -0.26),
          box(0.09, 0.09, 0.52, -0.18, 0.72, 0.02),
          // Rear right trooper
          box(0.3, 0.48, 0.24, 0.38, 0.24, -0.26),
          box(0.38, 0.48, 0.26, 0.38, 0.7, -0.26),
          cyl(0.15, 0.18, 0.28, 6, 0.38, 1.1, -0.26),
          box(0.09, 0.09, 0.52, 0.58, 0.72, 0.02),
        ],
        height,
      );
    case Archetype.Tank:
      // Wide treads + sloped hull + offset turret + hatch + long main cannon barrel.
      return mergeGeometries(
        [
          box(0.54, 0.56, 2.75, 0.85, 0.28, 0),
          box(0.54, 0.56, 2.75, -0.85, 0.28, 0),
          box(1.5, 0.62, 2.45, 0, 0.48, -0.05),
          box(1.22, 0.54, 1.38, 0, 1.04, -0.2),
          cyl(0.26, 0.32, 0.2, 6, -0.22, 1.38, -0.28),
          cyl(0.12, 0.16, 1.9, 6, 0, 1.06, 1.2, Math.PI / 2, 0, 0),
        ],
        height,
      );
    case Archetype.Air:
      // Sleek hovering gunship: fuselage + canopy + swept stub wings + twin thrusters + chin gun.
      return mergeGeometries(
        [
          box(0.92, 0.6, 2.45, 0, 0.5, 0.1),
          box(0.66, 0.38, 0.98, 0, 0.84, 0.45),
          box(3.25, 0.2, 0.95, 0, 0.48, -0.1),
          cyl(0.26, 0.32, 1.15, 8, 1.35, 0.42, -0.2, Math.PI / 2, 0, 0),
          cyl(0.26, 0.32, 1.15, 8, -1.35, 0.42, -0.2, Math.PI / 2, 0, 0),
          box(0.2, 0.64, 0.68, 0, 0.82, -1.0),
          cyl(0.08, 0.1, 0.72, 6, 0, 0.22, 1.32, Math.PI / 2, 0, 0),
        ],
        height,
      );
    case Archetype.Walker:
      // Bipedal anti-air walker: splayed feet + angled legs + hip + elevated pod + twin flak guns.
      return mergeGeometries(
        [
          box(0.45, 0.22, 0.76, 0.62, 0.11, 0),
          box(0.45, 0.22, 0.76, -0.62, 0.11, 0),
          box(0.28, 1.02, 0.32, 0.56, 0.62, 0, 0, 0, 0.14),
          box(0.28, 1.02, 0.32, -0.56, 0.62, 0, 0, 0, -0.14),
          box(1.15, 0.35, 0.85, 0, 1.18, 0),
          box(1.36, 0.66, 1.18, 0, 1.66, 0),
          cyl(0.1, 0.13, 1.35, 6, 0.36, 2.08, 0.42, 0.85, 0, 0),
          cyl(0.1, 0.13, 1.35, 6, -0.36, 2.08, 0.42, 0.85, 0, 0),
        ],
        height,
      );
    case Archetype.Artillery:
      // Wide crawler base + rear spade + siege cradle + long elevated mortar barrel.
      return mergeGeometries(
        [
          box(0.58, 0.56, 2.85, 0.94, 0.28, 0),
          box(0.58, 0.56, 2.85, -0.94, 0.28, 0),
          box(1.5, 0.54, 2.55, 0, 0.46, 0),
          box(2.0, 0.45, 0.34, 0, 0.25, -1.42),
          box(1.25, 0.65, 1.15, 0, 0.94, -0.48),
          cyl(0.22, 0.3, 2.1, 8, 0, 1.46, 0.38, 0.95, 0, 0),
        ],
        height,
      );
    case Archetype.Titan:
      // Colossal super-unit mech: dual legs + wide waist + armored chest + shoulder bastions + cannons.
      return mergeGeometries(
        [
          box(1.15, 0.5, 1.7, 1.05, 0.25, 0.15),
          box(1.15, 0.5, 1.7, -1.05, 0.25, 0.15),
          box(0.92, 1.7, 1.0, 1.02, 1.25, -0.05),
          box(0.92, 1.7, 1.0, -1.02, 1.25, -0.05),
          box(2.4, 0.72, 1.6, 0, 2.25, 0),
          box(2.8, 1.65, 1.95, 0, 3.4, 0.1),
          box(1.0, 1.05, 1.55, 1.85, 3.85, 0.05),
          box(1.0, 1.05, 1.55, -1.85, 3.85, 0.05),
          cyl(0.26, 0.32, 2.4, 8, 1.9, 3.0, 0.95, Math.PI / 2, 0, 0),
          cyl(0.26, 0.32, 2.4, 8, -1.9, 3.0, 0.95, Math.PI / 2, 0, 0),
          box(1.15, 0.78, 1.05, 0, 4.55, 0.25),
          cyl(0.28, 0.34, 0.9, 6, 0.65, 4.65, -0.65),
          cyl(0.28, 0.34, 0.9, 6, -0.65, 4.65, -0.65),
        ],
        height,
      );
  }
}
