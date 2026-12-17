/**
 * MeshBuilder: accumulates transformed primitives into one atlas-mapped mesh and writes glTF.
 *
 * Output convention (assets/README.md "Team-color mask"):
 *  - one mesh, one primitive, one material named `<atlas>_atlas` (vanguard | verdant | neutral)
 *  - TEXCOORD_0 -> gradient atlas strip of the part's slot (U = gradient along part height)
 *  - COLOR_0 (RGBA): RGB = preview albedo (atlas color, team strips tinted with a preview team
 *    color), A = team mask (1 = tinted by per-instance team color at runtime)
 *  - Y up, +Z forward, origin at ground center, meters.
 */

import {
  type AtlasKind,
  atlasSlots,
  hexToRgb,
  type SlotName,
  slotColor,
  slotUv,
  TEAM_COLORS,
} from "@faultline/art-tokens";
import { Document, Logger } from "@gltf-transform/core";
import { type Geo, isMirroring, type Mat4, transformNormal, transformPoint, type Vec3, v3 } from "./geometry.ts";

export interface PartOptions {
  slot: SlotName;
  /** Hard edges: split vertices with face normals (Vanguard style, crystals). */
  flat?: boolean;
  /** Gradient direction: along world Y over the part's extent (default) or constant mid tone. */
  gradient?: "y" | "flat";
}

export interface BuiltMesh {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  triangles: number;
  /** Area-weighted team-mask coverage (0..1). */
  teamCoverage: number;
}

export class MeshBuilder {
  readonly atlas: AtlasKind;
  private readonly slots: Map<SlotName, { row: number; base: `#${string}`; team: boolean }>;
  private readonly previewTeam: [number, number, number];
  private pos: number[] = [];
  private nrm: number[] = [];
  private uv: number[] = [];
  private col: number[] = [];
  private idx: number[] = [];

  constructor(atlas: AtlasKind, previewTeamIndex = 0) {
    this.atlas = atlas;
    this.slots = new Map(atlasSlots(atlas).map((s) => [s.name, { row: s.row, base: s.base, team: s.team }]));
    const tc = TEAM_COLORS.default[previewTeamIndex] ?? TEAM_COLORS.default[0];
    this.previewTeam = [...hexToRgb(tc as string)] as [number, number, number];
  }

  get triangles(): number {
    return this.idx.length / 3;
  }

  add(geo: Geo, m: Mat4, opts: PartOptions): this {
    const slot = this.slots.get(opts.slot);
    if (!slot) throw new Error(`slot ${opts.slot} not in ${this.atlas} atlas`);
    const P: Vec3[] = [];
    const N: Vec3[] = [];
    for (let i = 0; i < geo.pos.length; i += 3) {
      P.push(transformPoint(m, [geo.pos[i] as number, geo.pos[i + 1] as number, geo.pos[i + 2] as number]));
      N.push(transformNormal(m, [geo.nrm[i] as number, geo.nrm[i + 1] as number, geo.nrm[i + 2] as number]));
    }
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const p of P) {
      minY = Math.min(minY, p[1]);
      maxY = Math.max(maxY, p[1]);
    }
    const flip = isMirroring(m);
    const tOf = (p: Vec3) =>
      opts.gradient === "flat" || maxY - minY < 1e-6 ? 0.65 : 0.15 + (0.85 * (p[1] - minY)) / (maxY - minY);
    const push = (p: Vec3, n: Vec3) => {
      const t = tOf(p);
      const [u, v] = slotUv(slot.row, t);
      const c = slotColor(slot.base, t);
      const tint = slot.team ? this.previewTeam : [1, 1, 1];
      this.pos.push(...p);
      this.nrm.push(...n);
      this.uv.push(u, v);
      this.col.push(
        c[0] * (tint[0] as number),
        c[1] * (tint[1] as number),
        c[2] * (tint[2] as number),
        slot.team ? 1 : 0,
      );
      return this.pos.length / 3 - 1;
    };
    if (opts.flat) {
      for (let t = 0; t < geo.idx.length; t += 3) {
        let a = geo.idx[t] as number;
        const b = geo.idx[t + 1] as number;
        let c = geo.idx[t + 2] as number;
        if (flip) [a, c] = [c, a];
        const pa = P[a] as Vec3;
        const pb = P[b] as Vec3;
        const pc = P[c] as Vec3;
        const fn = v3.norm(v3.cross(v3.sub(pb, pa), v3.sub(pc, pa)));
        const i0 = push(pa, fn);
        const i1 = push(pb, fn);
        const i2 = push(pc, fn);
        this.idx.push(i0, i1, i2);
      }
    } else {
      const base = this.pos.length / 3;
      for (const [i, p] of P.entries()) push(p, N[i] as Vec3);
      for (let t = 0; t < geo.idx.length; t += 3) {
        const a = base + (geo.idx[t] as number);
        const b = base + (geo.idx[t + 1] as number);
        const c = base + (geo.idx[t + 2] as number);
        if (flip) this.idx.push(c, b, a);
        else this.idx.push(a, b, c);
      }
    }
    return this;
  }

  build(): BuiltMesh {
    let team = 0;
    let total = 0;
    for (let t = 0; t < this.idx.length; t += 3) {
      const ia = this.idx[t] as number;
      const ib = this.idx[t + 1] as number;
      const ic = this.idx[t + 2] as number;
      const p = (i: number): Vec3 => [
        this.pos[i * 3] as number,
        this.pos[i * 3 + 1] as number,
        this.pos[i * 3 + 2] as number,
      ];
      const area = 0.5 * v3.len(v3.cross(v3.sub(p(ib), p(ia)), v3.sub(p(ic), p(ia))));
      total += area;
      const a =
        ((this.col[ia * 4 + 3] as number) + (this.col[ib * 4 + 3] as number) + (this.col[ic * 4 + 3] as number)) / 3;
      if (a >= 0.5) team += area;
    }
    return {
      positions: new Float32Array(this.pos),
      normals: new Float32Array(this.nrm),
      uvs: new Float32Array(this.uv),
      colors: new Float32Array(this.col),
      indices: new Uint32Array(this.idx),
      triangles: this.idx.length / 3,
      teamCoverage: total > 0 ? team / total : 0,
    };
  }
}

export interface DocMeta {
  name: string;
  atlas: AtlasKind;
  /** Free-form extras written to the node (content id, lod, role, ...). */
  extras?: Record<string, unknown>;
}

/** Wrap a built mesh into a glTF Document (single node, single primitive, shared atlas material). */
export function meshToDocument(mesh: BuiltMesh, meta: DocMeta): Document {
  const doc = new Document().setLogger(new Logger(Logger.Verbosity.WARN));
  doc.getRoot().getAsset().generator = "@faultline/asset-tools placeholders";
  const buffer = doc.createBuffer();
  const acc = (type: "VEC2" | "VEC3" | "VEC4" | "SCALAR", array: Float32Array | Uint32Array) =>
    doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const material = doc
    .createMaterial(`${meta.atlas}_atlas`)
    .setBaseColorFactor([1, 1, 1, 1])
    .setRoughnessFactor(1)
    .setMetallicFactor(0)
    .setExtras({ atlas: meta.atlas, teamMask: "COLOR_0.a" });
  const prim = doc
    .createPrimitive()
    .setAttribute("POSITION", acc("VEC3", mesh.positions))
    .setAttribute("NORMAL", acc("VEC3", mesh.normals))
    .setAttribute("TEXCOORD_0", acc("VEC2", mesh.uvs))
    .setAttribute("COLOR_0", acc("VEC4", mesh.colors))
    .setIndices(acc("SCALAR", mesh.indices))
    .setMaterial(material);
  const m = doc.createMesh(meta.name).addPrimitive(prim);
  const node = doc
    .createNode(meta.name)
    .setMesh(m)
    .setExtras(meta.extras ?? {});
  doc.createScene(meta.name).addChild(node);
  return doc;
}
