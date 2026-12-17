/**
 * Instanced unit rendering (FL-027, ADR-0007): one `InstancedMesh` per entity type, so the
 * whole army costs one draw per type present (≤ 4 today: hub, unit, dozer, building).
 * Per-instance data: translation (interpolated, see `EntityInterpolator`) and team colour
 * from `@faultline/art-tokens`. Only the used prefix of each instance buffer is uploaded.
 */
import { TEAM_COLORS, type TeamPaletteId } from "@faultline/art-tokens";
import { EntityType, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField } from "@faultline/sim";
import {
  BoxGeometry,
  Color,
  InstancedBufferAttribute,
  InstancedMesh,
  type Material,
  MeshToonNodeMaterial,
  type Object3D,
} from "three/webgpu";
import { InstanceBuckets } from "./instance-buckets.ts";
import type { EntityInterpolator } from "./interpolation.ts";

interface UnitShape {
  type: number;
  /** Box size (m): width, height, depth. Placeholder until unit models land. */
  size: readonly [number, number, number];
  capacity: number;
}

/** Rendered entity types, in draw order. */
export const UNIT_SHAPES: readonly UnitShape[] = [
  { type: EntityType.Hub, size: [6, 3.5, 6], capacity: 64 },
  { type: EntityType.Building, size: [3.6, 2.4, 3.6], capacity: 1024 },
  { type: EntityType.Unit, size: [1.1, 1.4, 1.1], capacity: 4096 },
  { type: EntityType.Dozer, size: [2.0, 1.2, 2.6], capacity: 1024 },
];

/** Linear-RGB team colours (player slot → rgb), wrapped for slots beyond the palette. */
export function teamColorsLinear(palette: TeamPaletteId = "default"): Float32Array {
  const hexes = TEAM_COLORS[palette];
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

/** World-space ground height (m) at world x/z (m). */
export type GroundSampler = (x: number, z: number) => number;

export class UnitsRenderer {
  readonly meshes: InstancedMesh[] = [];
  readonly buckets: InstanceBuckets;
  private readonly material: Material;
  private readonly halfHeights: number[];
  private teamRgb: Float32Array;

  constructor(parent: Object3D, palette: TeamPaletteId = "default") {
    this.material = new MeshToonNodeMaterial();
    this.buckets = new InstanceBuckets(
      UNIT_SHAPES.map((s) => s.type),
      UNIT_SHAPES.map((s) => s.capacity),
    );
    this.halfHeights = UNIT_SHAPES.map((s) => s.size[1] / 2);
    this.teamRgb = teamColorsLinear(palette);
    for (const shape of UNIT_SHAPES) {
      const mesh = new InstancedMesh(new BoxGeometry(...shape.size), this.material, shape.capacity);
      mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(shape.capacity * 3), 3);
      mesh.count = 0;
      mesh.visible = false;
      // Instances span the map; per-instance culling is a later LOD ticket.
      mesh.frustumCulled = false;
      mesh.name = `units:${shape.type}`;
      this.meshes.push(mesh);
      parent.add(mesh);
    }
  }

  setTeamPalette(palette: TeamPaletteId): void {
    this.teamRgb = teamColorsLinear(palette);
  }

  /** Instanced draws issued for units this frame (non-empty buckets). */
  get drawCalls(): number {
    return this.buckets.drawCount;
  }

  get instances(): number {
    let n = 0;
    for (const m of this.meshes) n += m.count;
    return n;
  }

  /** Rebuild instance buffers from `cur` with positions from `interp` (same record order). */
  update(cur: Int32Array, interp: EntityInterpolator, ground: GroundSampler): void {
    const buckets = this.buckets;
    buckets.fill(cur);
    const team = this.teamRgb;
    const teams = team.length / 3;
    for (let b = 0; b < this.meshes.length; b++) {
      const mesh = this.meshes[b] as InstancedMesh;
      const count = buckets.counts[b] as number;
      const records = buckets.records[b] as Int32Array;
      const mat = mesh.instanceMatrix.array as Float32Array;
      const col = (mesh.instanceColor as InstancedBufferAttribute).array as Float32Array;
      const half = this.halfHeights[b] as number;
      for (let k = 0; k < count; k++) {
        const i = records[k] as number;
        const x = interp.x[i] as number;
        const z = interp.z[i] as number;
        const m = k * 16;
        // Identity rotation/scale + translation (column-major).
        mat[m] = 1;
        mat[m + 1] = 0;
        mat[m + 2] = 0;
        mat[m + 3] = 0;
        mat[m + 4] = 0;
        mat[m + 5] = 1;
        mat[m + 6] = 0;
        mat[m + 7] = 0;
        mat[m + 8] = 0;
        mat[m + 9] = 0;
        mat[m + 10] = 1;
        mat[m + 11] = 0;
        mat[m + 12] = x;
        mat[m + 13] = ground(x, z) + half;
        mat[m + 14] = z;
        mat[m + 15] = 1;
        const owner = cur[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE + SnapField.Owner] as number;
        const t = ((owner % teams) + teams) % teams;
        col[k * 3] = team[t * 3] as number;
        col[k * 3 + 1] = team[t * 3 + 1] as number;
        col[k * 3 + 2] = team[t * 3 + 2] as number;
      }
      mesh.count = count;
      mesh.visible = count > 0;
      if (count > 0) {
        markPrefix(mesh.instanceMatrix, count * 16);
        markPrefix(mesh.instanceColor as InstancedBufferAttribute, count * 3);
      }
    }
  }

  dispose(): void {
    for (const m of this.meshes) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.material.dispose();
  }
}

function markPrefix(attr: InstancedBufferAttribute, floats: number): void {
  attr.clearUpdateRanges();
  attr.addUpdateRange(0, floats);
  attr.needsUpdate = true;
}
