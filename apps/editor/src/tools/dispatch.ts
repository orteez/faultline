/**
 * Tool → brush dispatch (pure; unit-tested with a fake BrushImpl).
 *
 * The editor never mutates cells itself for terrain tools: it resolves the symmetric images of a stamp,
 * tells the StrokeRecorder which area is about to change (so undo has the originals), and calls the
 * @faultline/map brushes through the BrushImpl adapter (see brushes.ts).
 */
import { CellFlag, type CellPos, type FaultlineMap, type Symmetry, type TerrainType } from "@faultline/map";
import type { StrokeRecorder } from "../state/history.ts";
import { type Dims, imageCell, imageCells, imageCount } from "./symmetry.ts";
import type { ToolId } from "./tools.ts";

/** Adapter over @faultline/map brushes. Every function returns changed cell indices. */
export interface BrushImpl {
  raise(m: FaultlineMap, c: CellPos, radius: number, amount: number): number[];
  lower(m: FaultlineMap, c: CellPos, radius: number, amount: number): number[];
  flatten(m: FaultlineMap, c: CellPos, radius: number, height: number): number[];
  smooth(m: FaultlineMap, c: CellPos, radius: number, strength: number): number[];
  ramp(m: FaultlineMap, from: CellPos, to: CellPos, radius: number): number[];
  paint(m: FaultlineMap, c: CellPos, radius: number, type: TerrainType): number[];
  flag(m: FaultlineMap, c: CellPos, radius: number, flag: number, on: boolean): number[];
}

export interface BrushSettings {
  radius: number; // cells, 0 = single cell
  strength: number; // levels (raise/lower) or smoothing passes
  terrain: TerrainType;
  flatHeight: number;
  /** Erase instead of paint for the Bedrock flag tool. */
  erase: boolean;
}

export const RADIUS_MIN = 0;
export const RADIUS_MAX = 32;
export const STRENGTH_MIN = 1;
export const STRENGTH_MAX = 7;

export const STAMP_TOOLS: ReadonlySet<ToolId> = new Set(["raise", "lower", "flatten", "smooth", "paint", "bedrock"]);

export function isStampTool(t: ToolId): boolean {
  return STAMP_TOOLS.has(t);
}

/** Radius steps used by [ and ]: fine at small sizes, coarse at big ones. */
export function stepRadius(r: number, dir: 1 | -1): number {
  const step = r < 4 ? 1 : r < 12 ? 2 : 4;
  return Math.max(RADIUS_MIN, Math.min(RADIUS_MAX, r + dir * step));
}

export function stepStrength(s: number, dir: 1 | -1): number {
  return Math.max(STRENGTH_MIN, Math.min(STRENGTH_MAX, s + dir));
}

/** Brush centres for a stamp at `center` with the given symmetry. */
export function stampCenters(center: CellPos, sym: Symmetry, d: Dims, radius: number): CellPos[] {
  // Two images whose discs would coincide almost entirely are merged into one (mirror line edits).
  return imageCells(sym, center, d, Math.max(1, Math.ceil(radius / 2)));
}

/**
 * Applies one stamp of a terrain tool at every symmetric image. Returns the union of changed indices
 * (sorted, unique). Non-terrain tools return [].
 */
export function dispatchStamp(
  tool: ToolId,
  m: FaultlineMap,
  center: CellPos,
  s: BrushSettings,
  sym: Symmetry,
  impl: BrushImpl,
  rec?: StrokeRecorder,
): number[] {
  if (!isStampTool(tool)) return [];
  const centers = stampCenters(center, sym, m, s.radius);
  const changed = new Set<number>();
  for (const c of centers) {
    rec?.touchRect(c.x - s.radius - 2, c.y - s.radius - 2, c.x + s.radius + 2, c.y + s.radius + 2);
    let out: number[];
    switch (tool) {
      case "raise":
        out = impl.raise(m, c, s.radius, s.strength);
        break;
      case "lower":
        out = impl.lower(m, c, s.radius, s.strength);
        break;
      case "flatten":
        out = impl.flatten(m, c, s.radius, s.flatHeight);
        break;
      case "smooth":
        out = impl.smooth(m, c, s.radius, s.strength);
        break;
      case "paint":
        out = impl.paint(m, c, s.radius, s.terrain);
        break;
      case "bedrock":
        out = impl.flag(m, c, s.radius, CellFlag.Bedrock, !s.erase);
        break;
      default:
        out = [];
    }
    for (const i of out) changed.add(i);
  }
  return [...changed].sort((a, b) => a - b);
}

/** Applies a ramp from → to at every symmetric image (both endpoints mapped by the same image). */
export function dispatchRamp(
  m: FaultlineMap,
  from: CellPos,
  to: CellPos,
  s: BrushSettings,
  sym: Symmetry,
  impl: BrushImpl,
  rec?: StrokeRecorder,
): number[] {
  const n = imageCount(sym);
  const changed = new Set<number>();
  const done = new Set<string>();
  for (let k = 0; k < n; k++) {
    const f = imageCell(sym, k, from, m);
    const t = imageCell(sym, k, to, m);
    const key = `${f.x},${f.y},${t.x},${t.y}`;
    if (done.has(key)) continue;
    done.add(key);
    const pad = s.radius + 2;
    rec?.touchRect(
      Math.min(f.x, t.x) - pad,
      Math.min(f.y, t.y) - pad,
      Math.max(f.x, t.x) + pad,
      Math.max(f.y, t.y) + pad,
    );
    for (const i of impl.ramp(m, f, t, s.radius)) changed.add(i);
  }
  return [...changed].sort((a, b) => a - b);
}

/**
 * Once-per-stroke cap for Raise/Lower: a cell may move at most `strength` levels away from its value at
 * stroke start, so dragging over the same spot doesn't stack. Returns indices it had to clamp.
 */
export function capStrokeDelta(
  m: FaultlineMap,
  rec: StrokeRecorder,
  changed: readonly number[],
  tool: ToolId,
  strength: number,
): number[] {
  if (tool !== "raise" && tool !== "lower") return [];
  const clamped: number[] = [];
  for (const i of changed) {
    const o = rec.original(i);
    if (o === undefined) continue;
    const h0 = o & 0xff;
    const lim = tool === "raise" ? h0 + strength : h0 - strength;
    const h = m.heights[i];
    if ((tool === "raise" && h > lim) || (tool === "lower" && h < lim)) {
      m.heights[i] = lim;
      clamped.push(i);
    }
  }
  return clamped;
}

/** Indices of chunks (MAP_CHUNK-sized) containing the given cell indices. */
export function chunksOf(indices: Iterable<number>, width: number, chunk = 16): Set<number> {
  const cw = Math.ceil(width / chunk);
  const out = new Set<number>();
  for (const i of indices) {
    const x = i % width;
    const y = (i - x) / width;
    out.add(Math.floor(y / chunk) * cw + Math.floor(x / chunk));
  }
  return out;
}

/** Points along a stroke segment, spaced so stamps overlap by ~half a radius (no gaps when dragging fast). */
export function strokePoints(a: CellPos, b: CellPos, radius: number): CellPos[] {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.max(Math.abs(dx), Math.abs(dy));
  const spacing = Math.max(1, Math.floor(radius / 2));
  const n = Math.max(1, Math.ceil(dist / spacing));
  const out: CellPos[] = [];
  for (let i = 1; i <= n; i++) out.push({ x: Math.round(a.x + (dx * i) / n), y: Math.round(a.y + (dy * i) / n) });
  return out;
}
