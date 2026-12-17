/**
 * Inspect a glTF/GLB for budget checks: triangles, materials, textures and team-mask coverage.
 *
 * Team-mask convention (assets/README.md): COLOR_0.a = 1 on team-colored surfaces (mirrors the
 * atlas alpha at TEXCOORD_0). Coverage = team surface area / total surface area, area-weighted
 * per triangle by the mean alpha of its 3 vertices >= 0.5.
 */
import type { Document, Primitive } from "@gltf-transform/core";
import { getIO } from "./io.ts";

export interface GltfStats {
  triangles: number;
  vertices: number;
  meshes: number;
  primitives: number;
  materials: number;
  textures: { name: string; width: number; height: number; mimeType: string }[];
  /** null when no COLOR_0 alpha is present (cannot be checked). */
  teamMaskCoverage: number | null;
  /** Axis-aligned bounds of all POSITIONs in world units (node transforms applied to mesh roots). */
  size: [number, number, number];
}

const TRIANGLES = 4;

function triCount(prim: Primitive): number {
  if (prim.getMode() !== TRIANGLES) return 0;
  const idx = prim.getIndices();
  const pos = prim.getAttribute("POSITION");
  return Math.floor((idx ? idx.getCount() : (pos?.getCount() ?? 0)) / 3);
}

export function statsFromDocument(doc: Document): GltfStats {
  const root = doc.getRoot();
  let triangles = 0;
  let vertices = 0;
  let primitives = 0;
  let teamArea = 0;
  let totalArea = 0;
  let anyMask = false;
  const min = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];

  // World transforms (quantization moves dequantization scale onto nodes).
  for (const node of root.listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const m = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      primitives++;
      const t = triCount(prim);
      triangles += t;
      const pos = prim.getAttribute("POSITION");
      if (!pos) continue;
      vertices += pos.getCount();
      const color = prim.getAttribute("COLOR_0");
      const hasAlpha = !!color && color.getElementSize() === 4;
      if (hasAlpha) anyMask = true;
      const idx = prim.getIndices();
      const p = [0, 0, 0];
      const world = (i: number): [number, number, number] => {
        pos.getElement(i, p);
        const x = p[0] as number;
        const y = p[1] as number;
        const z = p[2] as number;
        return [
          m[0] * x + m[4] * y + m[8] * z + m[12],
          m[1] * x + m[5] * y + m[9] * z + m[13],
          m[2] * x + m[6] * y + m[10] * z + m[14],
        ];
      };
      const n = pos.getCount();
      for (let i = 0; i < n; i++) {
        const w = world(i);
        for (let k = 0; k < 3; k++) {
          min[k] = Math.min(min[k] as number, w[k] as number);
          max[k] = Math.max(max[k] as number, w[k] as number);
        }
      }
      if (prim.getMode() !== TRIANGLES) continue;
      const c = [0, 0, 0, 0];
      const alpha = (i: number) => {
        if (!hasAlpha) return 0;
        color.getElement(i, c);
        return c[3] as number;
      };
      for (let f = 0; f < t; f++) {
        const i0 = idx ? idx.getScalar(f * 3) : f * 3;
        const i1 = idx ? idx.getScalar(f * 3 + 1) : f * 3 + 1;
        const i2 = idx ? idx.getScalar(f * 3 + 2) : f * 3 + 2;
        const a = world(i0);
        const b = world(i1);
        const d = world(i2);
        const ux = b[0] - a[0];
        const uy = b[1] - a[1];
        const uz = b[2] - a[2];
        const vx = d[0] - a[0];
        const vy = d[1] - a[1];
        const vz = d[2] - a[2];
        const area = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
        totalArea += area;
        if ((alpha(i0) + alpha(i1) + alpha(i2)) / 3 >= 0.5) teamArea += area;
      }
    }
  }
  const textures = root.listTextures().map((tex) => {
    const size = tex.getSize();
    return {
      name: tex.getName() || tex.getURI(),
      width: size?.[0] ?? 0,
      height: size?.[1] ?? 0,
      mimeType: tex.getMimeType(),
    };
  });
  return {
    triangles,
    vertices,
    meshes: root.listMeshes().length,
    primitives,
    materials: root.listMaterials().length,
    textures,
    teamMaskCoverage: anyMask && totalArea > 0 ? teamArea / totalArea : null,
    size:
      min[0] === Number.POSITIVE_INFINITY
        ? [0, 0, 0]
        : ([0, 1, 2].map((k) => (max[k] as number) - (min[k] as number)) as [number, number, number]),
  };
}

export async function inspectGlb(bytes: Uint8Array): Promise<GltfStats> {
  const io = await getIO();
  return statsFromDocument(await io.readBinary(bytes));
}
