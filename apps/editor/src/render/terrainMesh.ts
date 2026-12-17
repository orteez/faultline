/**
 * Chunked heightfield meshes: terraced cell tops (8 discrete levels read clearly), ramps as slopes,
 * and vertical cliff walls split into per-level strata bands (GDD: "layered cliffs with coloured strata").
 *
 * buildChunkGeometry / colorChunk are pure (no GPU). TerrainView owns the three.js objects, re-meshes
 * only dirty chunks (time-sliced per frame) and recolours without re-meshing when an overlay changes:
 * each vertex remembers its cell and strata band.
 */
import { CellFlag, type FaultlineMap, MAP_CHUNK, TerrainType } from "@faultline/map";
import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  LineBasicNodeMaterial,
  LineSegments,
  Mesh,
  MeshLambertNodeMaterial,
} from "three/webgpu";
import { mix, type RGB, strataColor, topColor } from "./palette.ts";

export const CELL = 2; // world units (metres) per cell
export const LEVEL_H = 1.4; // world units per height level
const BASE_LEVEL = -1; // skirt bottom (in levels) at the map border
const WATER_SINK = 0.25 / LEVEL_H; // water sits a little below its bank (levels)
export const TOP_BAND = 255; // band marker for top-surface vertices

type Corners = [number, number, number, number];

/** Corner heights in levels, order (x,y) (x+1,y) (x+1,y+1) (x,y+1). Ramp cells slope toward neighbours. */
export function cornerHeights(m: FaultlineMap, x: number, y: number): Corners {
  const i = y * m.width + x;
  const h = m.heights[i] - (m.terrain[i] === TerrainType.Water ? WATER_SINK : 0);
  if ((m.flags[i] & CellFlag.Ramp) === 0) return [h, h, h, h];
  const hi = m.heights[i];
  const c = (dx: number, dy: number): number => {
    let s = 0;
    let n = 0;
    for (let oy = -1; oy <= 0; oy++) {
      for (let ox = -1; ox <= 0; ox++) {
        const cx = x + dx + ox;
        const cy = y + dy + oy;
        if (cx < 0 || cy < 0 || cx >= m.width || cy >= m.height) continue;
        const hh = m.heights[cy * m.width + cx];
        if (Math.abs(hh - hi) <= 2) {
          s += hh;
          n++;
        }
      }
    }
    return n ? s / n : hi;
  };
  return [c(0, 0), c(1, 0), c(1, 1), c(0, 1)];
}

/**
 * The two corner heights of an edge, in a fixed world order so a cell and its neighbour agree:
 * N/S edges run west→east, E/W edges run north→south. Edge ids: 0=N, 1=E, 2=S, 3=W.
 */
function edgeCorners(ch: Corners, edge: number): [number, number] {
  switch (edge) {
    case 0:
      return [ch[0], ch[1]];
    case 1:
      return [ch[1], ch[2]];
    case 2:
      return [ch[3], ch[2]];
    default:
      return [ch[0], ch[3]];
  }
}

function hash2(x: number, y: number): number {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export interface ChunkGeometry {
  positions: Float32Array;
  indices: Uint32Array;
  cell: Int32Array; // per vertex: cell index
  band: Uint8Array; // per vertex: TOP_BAND or strata level
  grid: Float32Array; // line-segment positions for the grid overlay
}

/** Builds the geometry arrays for one chunk (pure, no GPU). */
export function buildChunkGeometry(m: FaultlineMap, cx: number, cy: number): ChunkGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const cell: number[] = [];
  const band: number[] = [];
  const grid: number[] = [];
  const x0 = cx * MAP_CHUNK;
  const y0 = cy * MAP_CHUNK;
  const x1 = Math.min(m.width, x0 + MAP_CHUNK);
  const y1 = Math.min(m.height, y0 + MAP_CHUNK);

  // a,b,c,d in loop order; two triangles (a,c,b) (a,d,c) — material is double-sided for walls.
  const quad = (q: number[], ci: number, bd: number): void => {
    const base = pos.length / 3;
    for (const v of q) pos.push(v);
    cell.push(ci, ci, ci, ci);
    band.push(bd, bd, bd, bd);
    idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
  };

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * m.width + x;
      const ch = cornerHeights(m, x, y);
      const wx = x * CELL;
      const wz = y * CELL;
      const L = LEVEL_H;
      quad(
        [wx, ch[0] * L, wz, wx + CELL, ch[1] * L, wz, wx + CELL, ch[2] * L, wz + CELL, wx, ch[3] * L, wz + CELL],
        i,
        TOP_BAND,
      );
      const g = 0.05;
      grid.push(wx, ch[0] * L + g, wz, wx + CELL, ch[1] * L + g, wz);
      grid.push(wx, ch[0] * L + g, wz, wx, ch[3] * L + g, wz + CELL);
      if (x === m.width - 1) grid.push(wx + CELL, ch[1] * L + g, wz, wx + CELL, ch[2] * L + g, wz + CELL);
      if (y === m.height - 1) grid.push(wx, ch[3] * L + g, wz + CELL, wx + CELL, ch[2] * L + g, wz + CELL);

      for (let e = 0; e < 4; e++) {
        const nx = x + (e === 1 ? 1 : e === 3 ? -1 : 0);
        const ny = y + (e === 2 ? 1 : e === 0 ? -1 : 0);
        const [T0, T1] = edgeCorners(ch, e);
        let B0 = BASE_LEVEL;
        let B1 = BASE_LEVEL;
        if (nx >= 0 && ny >= 0 && nx < m.width && ny < m.height) {
          [B0, B1] = edgeCorners(cornerHeights(m, nx, ny), (e + 2) & 3);
        }
        if (T0 <= B0 + 1e-4 && T1 <= B1 + 1e-4) continue;
        // world endpoints matching edgeCorners order
        let p0x = wx;
        let p0z = wz;
        let p1x = wx;
        let p1z = wz;
        if (e === 0) p1x = wx + CELL;
        else if (e === 1) {
          p0x = p1x = wx + CELL;
          p1z = wz + CELL;
        } else if (e === 2) {
          p0z = p1z = wz + CELL;
          p1x = wx + CELL;
        } else p1z = wz + CELL;
        // Split the wall into one band per height level → coloured strata.
        const lo = Math.max(BASE_LEVEL, Math.floor(Math.min(B0, B1)));
        const hi = Math.ceil(Math.max(T0, T1));
        for (let lv = lo; lv < hi; lv++) {
          const b0 = Math.max(B0, lv);
          const b1 = Math.max(B1, lv);
          const t0 = Math.max(b0, Math.min(T0, lv + 1));
          const t1 = Math.max(b1, Math.min(T1, lv + 1));
          if (t0 - b0 < 1e-4 && t1 - b1 < 1e-4) continue;
          quad([p0x, t0 * L, p0z, p1x, t1 * L, p1z, p1x, b1 * L, p1z, p0x, b0 * L, p0z], i, Math.max(0, lv));
        }
      }
    }
  }
  return {
    positions: Float32Array.from(pos),
    indices: Uint32Array.from(idx),
    cell: Int32Array.from(cell),
    band: Uint8Array.from(band),
    grid: Float32Array.from(grid),
  };
}

/** Writes vertex colours for a chunk: base palette blended with an optional RGBA-per-cell overlay. */
export function colorChunk(
  m: FaultlineMap,
  g: ChunkGeometry,
  colors: Float32Array,
  overlay: Float32Array | null,
): void {
  const biome = m.meta.biome;
  const W = m.width;
  let lastCell = -1;
  let lastBand = -1;
  let c: RGB = [1, 1, 1];
  for (let v = 0; v < g.cell.length; v++) {
    const i = g.cell[v];
    const b = g.band[v];
    if (i !== lastCell || b !== lastBand) {
      lastCell = i;
      lastBand = b;
      const f = m.flags[i];
      if (b === TOP_BAND) {
        const x = i % W;
        const y = (i - x) / W;
        c = topColor(biome, m.terrain[i], m.heights[i], (f & CellFlag.Bedrock) !== 0, (f & CellFlag.Ramp) !== 0);
        const n = 0.94 + 0.1 * hash2(x, y);
        c = [c[0] * n, c[1] * n, c[2] * n];
      } else {
        c = strataColor(biome, b);
        if ((f & CellFlag.Bedrock) !== 0) c = mix(c, [0.38, 0.4, 0.5], 0.5);
      }
      if (overlay && overlay[i * 4 + 3] > 0) {
        const a = overlay[i * 4 + 3] * (b === TOP_BAND ? 1 : 0.6);
        c = mix(c, [overlay[i * 4], overlay[i * 4 + 1], overlay[i * 4 + 2]], a);
      }
    }
    colors[v * 3] = c[0];
    colors[v * 3 + 1] = c[1];
    colors[v * 3 + 2] = c[2];
  }
}

interface Chunk {
  mesh: Mesh;
  grid: LineSegments;
  geo: ChunkGeometry;
}

/** Owns all chunk meshes of the current map. */
export class TerrainView {
  readonly group = new Group();
  readonly material = new MeshLambertNodeMaterial({ vertexColors: true, flatShading: true, side: DoubleSide });
  readonly gridMaterial = new LineBasicNodeMaterial({
    color: 0x0b0f14,
    transparent: true,
    opacity: 0.3,
    depthWrite: false,
  });
  private chunks: (Chunk | null)[] = [];
  private dirty = new Set<number>();
  private colorDirty = new Set<number>();
  private map: FaultlineMap | null = null;
  private overlay: Float32Array | null = null;
  cw = 0;
  ch = 0;
  gridVisible = false;

  setMap(m: FaultlineMap): void {
    for (const c of this.chunks) if (c) this.disposeChunk(c);
    this.group.clear();
    this.map = m;
    this.cw = Math.ceil(m.width / MAP_CHUNK);
    this.ch = Math.ceil(m.height / MAP_CHUNK);
    this.chunks = new Array(this.cw * this.ch).fill(null);
    // Build from the centre outward so the first frames show the middle of the map.
    const order = this.chunks.map((_, i) => i);
    const ccx = this.cw / 2;
    const ccy = this.ch / 2;
    order.sort((a, b) => {
      const ax = (a % this.cw) - ccx;
      const ay = Math.floor(a / this.cw) - ccy;
      const bx = (b % this.cw) - ccx;
      const by = Math.floor(b / this.cw) - ccy;
      return ax * ax + ay * ay - (bx * bx + by * by);
    });
    this.dirty = new Set(order);
    this.colorDirty.clear();
  }

  /** Mark chunks containing these cells and their 4-neighbours (walls/ramps read across chunk borders). */
  markCells(indices: Iterable<number>): void {
    const m = this.map;
    if (!m) return;
    const W = m.width;
    for (const i of indices) {
      const x = i % W;
      const y = (i - x) / W;
      const add = (nx: number, ny: number): void => {
        if (nx < 0 || ny < 0 || nx >= W || ny >= m.height) return;
        this.dirty.add(Math.floor(ny / MAP_CHUNK) * this.cw + Math.floor(nx / MAP_CHUNK));
      };
      add(x, y);
      // Ramp corners average a 1-cell neighbourhood, so neighbours' chunks may need a rebuild too.
      add(x - 1, y);
      add(x + 1, y);
      add(x, y - 1);
      add(x, y + 1);
      add(x - 1, y - 1);
      add(x + 1, y + 1);
      add(x + 1, y - 1);
      add(x - 1, y + 1);
    }
  }

  setOverlay(o: Float32Array | null): void {
    this.overlay = o;
    this.recolorAll();
  }

  recolorAll(): void {
    for (let i = 0; i < this.chunks.length; i++) if (this.chunks[i]) this.colorDirty.add(i);
  }

  setGridVisible(v: boolean): void {
    this.gridVisible = v;
    for (const c of this.chunks) if (c) c.grid.visible = v;
  }

  get pending(): number {
    return this.dirty.size + this.colorDirty.size;
  }

  /** Rebuild dirty chunks within a time budget (ms). Returns number of chunks processed. */
  update(budgetMs = 6): number {
    const m = this.map;
    if (!m) return 0;
    const t0 = performance.now();
    let n = 0;
    for (const ci of this.dirty) {
      this.dirty.delete(ci);
      this.colorDirty.delete(ci);
      this.rebuild(m, ci);
      n++;
      if (performance.now() - t0 > budgetMs) return n;
    }
    for (const ci of this.colorDirty) {
      this.colorDirty.delete(ci);
      const c = this.chunks[ci];
      if (!c) continue;
      const attr = c.mesh.geometry.getAttribute("color") as BufferAttribute;
      colorChunk(m, c.geo, attr.array as Float32Array, this.overlay);
      attr.needsUpdate = true;
      n++;
      if (performance.now() - t0 > budgetMs) return n;
    }
    return n;
  }

  private rebuild(m: FaultlineMap, ci: number): void {
    const cx = ci % this.cw;
    const cy = (ci - cx) / this.cw;
    const geo = buildChunkGeometry(m, cx, cy);
    const old = this.chunks[ci];
    if (old) this.disposeChunk(old);
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(geo.positions, 3));
    const colors = new Float32Array(geo.positions.length);
    colorChunk(m, geo, colors, this.overlay);
    g.setAttribute("color", new BufferAttribute(colors, 3));
    g.setIndex(new BufferAttribute(geo.indices, 1));
    g.computeBoundingSphere();
    const mesh = new Mesh(g, this.material);
    mesh.matrixAutoUpdate = false;
    const lg = new BufferGeometry();
    lg.setAttribute("position", new BufferAttribute(geo.grid, 3));
    const grid = new LineSegments(lg, this.gridMaterial);
    grid.visible = this.gridVisible;
    grid.matrixAutoUpdate = false;
    grid.renderOrder = 1;
    this.group.add(mesh, grid);
    this.chunks[ci] = { mesh, grid, geo };
  }

  private disposeChunk(c: Chunk): void {
    this.group.remove(c.mesh, c.grid);
    c.mesh.geometry.dispose();
    c.grid.geometry.dispose();
  }

  dispose(): void {
    for (const c of this.chunks) if (c) this.disposeChunk(c);
    this.chunks = [];
    this.material.dispose();
    this.gridMaterial.dispose();
  }
}

/** Top-surface height (world units) at a continuous cell-space point; used for picking and cursor rings. */
export function surfaceY(m: FaultlineMap, cx: number, cy: number): number {
  const x = Math.max(0, Math.min(m.width - 1, Math.floor(cx)));
  const y = Math.max(0, Math.min(m.height - 1, Math.floor(cy)));
  const ch = cornerHeights(m, x, y);
  const fx = Math.max(0, Math.min(1, cx - x));
  const fy = Math.max(0, Math.min(1, cy - y));
  const top = ch[0] + (ch[1] - ch[0]) * fx;
  const bot = ch[3] + (ch[2] - ch[3]) * fx;
  return (top + (bot - top) * fy) * LEVEL_H;
}

/**
 * Ray → heightfield intersection by marching in cell space (no mesh raycast; independent of meshing state).
 * Returns the continuous cell-space hit point or null.
 */
export function pickHeightfield(
  m: FaultlineMap,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDist = 4000,
): { cx: number; cy: number; wy: number } | null {
  const step = CELL * 0.25;
  let prevT = 0;
  // Fast-forward to the top of the terrain slab.
  const topY = 8 * LEVEL_H;
  let t = 0;
  if (oy > topY && dy < 0) t = (oy - topY) / -dy;
  for (; t < maxDist; t += step) {
    const px = ox + dx * t;
    const py = oy + dy * t;
    const pz = oz + dz * t;
    const cx = px / CELL;
    const cy = pz / CELL;
    if (cx < -2 || cy < -2 || cx > m.width + 2 || cy > m.height + 2) {
      if (dy >= 0 && py > topY) return null;
      prevT = t;
      continue;
    }
    if (py <= surfaceY(m, cx, cy)) {
      // refine by bisection
      let a = prevT;
      let b = t;
      for (let k = 0; k < 8; k++) {
        const mid = (a + b) / 2;
        const qx = (ox + dx * mid) / CELL;
        const qz = (oz + dz * mid) / CELL;
        if (oy + dy * mid <= surfaceY(m, qx, qz)) b = mid;
        else a = mid;
      }
      const hx = (ox + dx * b) / CELL;
      const hz = (oz + dz * b) / CELL;
      if (hx < 0 || hz < 0 || hx >= m.width || hz >= m.height) return null;
      return { cx: hx, cy: hz, wy: oy + dy * b };
    }
    prevT = t;
  }
  return null;
}
