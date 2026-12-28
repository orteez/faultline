/**
 * Selection (FL-030): pure, allocation-light hit-testing against projected entity positions.
 *
 * The controller projects every visible entity to screen space once per selection action
 * (`projectPoints`) and the functions here work on those flat arrays, so selecting 300 units
 * is a few microseconds of arithmetic. Nothing here touches three.js or the DOM.
 */
import { EntityType, MAX_ENTITIES, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField } from "@faultline/sim";

/** Snapshot entity view in flat SoA form: what selection needs, nothing more. */
export interface EntityTable {
  count: number;
  id: Int32Array;
  type: Int32Array;
  owner: Int32Array;
  /** World metres (x, ground y, z), 3 floats per entity. */
  pos: Float32Array;
  /** id → row, -1 if absent. Valid for ids < MAX_ENTITIES. */
  row: Int32Array;
}

export function createEntityTable(capacity = MAX_ENTITIES): EntityTable {
  return {
    count: 0,
    id: new Int32Array(capacity),
    type: new Int32Array(capacity),
    owner: new Int32Array(capacity),
    pos: new Float32Array(capacity * 3),
    row: new Int32Array(MAX_ENTITIES).fill(-1),
  };
}

/**
 * Fills `t` from a render snapshot. `groundAt(x, z)` gives the terrain height in metres.
 */
export function fillEntityTable(t: EntityTable, snap: Int32Array, groundAt: (x: number, z: number) => number): void {
  for (let i = 0; i < t.count; i++) t.row[t.id[i]] = -1;
  const n = Math.min(snap[1], t.id.length);
  for (let i = 0; i < n; i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    const id = snap[o + SnapField.Id];
    const x = snap[o + SnapField.X] / 65536;
    const z = snap[o + SnapField.Y] / 65536;
    t.id[i] = id;
    t.type[i] = snap[o + SnapField.Type];
    t.owner[i] = snap[o + SnapField.Owner];
    t.pos[i * 3] = x;
    t.pos[i * 3 + 1] = groundAt(x, z);
    t.pos[i * 3 + 2] = z;
    if (id >= 0 && id < t.row.length) t.row[id] = i;
  }
  t.count = n;
}

/** Mobile, orderable entity types. */
export function isMobile(type: number): boolean {
  return type === EntityType.Unit || type === EntityType.Dozer;
}

/** Screen-space pick radius (px) per type at the default zoom; scaled by projected size in practice. */
export function pickRadiusPx(type: number): number {
  return type === EntityType.Hub ? 40 : type === EntityType.Building ? 26 : 14;
}

/**
 * Projects `n` world points through a column-major 4×4 view-projection matrix into CSS pixels.
 * Writes (sx, sy) to `out[2i..]`; points behind the camera get NaN.
 */
export function projectPoints(
  m: ArrayLike<number>,
  pos: Float32Array,
  n: number,
  width: number,
  height: number,
  out: Float32Array,
): void {
  const m0 = m[0];
  const m1 = m[1];
  const m3 = m[3];
  const m4 = m[4];
  const m5 = m[5];
  const m7 = m[7];
  const m8 = m[8];
  const m9 = m[9];
  const m11 = m[11];
  const m12 = m[12];
  const m13 = m[13];
  const m15 = m[15];
  const hw = width / 2;
  const hh = height / 2;
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3];
    const y = pos[i * 3 + 1];
    const z = pos[i * 3 + 2];
    const w = m3 * x + m7 * y + m11 * z + m15;
    if (w <= 1e-6) {
      out[i * 2] = Number.NaN;
      out[i * 2 + 1] = Number.NaN;
      continue;
    }
    const cx = (m0 * x + m4 * y + m8 * z + m12) / w;
    const cy = (m1 * x + m5 * y + m9 * z + m13) / w;
    out[i * 2] = (cx + 1) * hw;
    out[i * 2 + 1] = (1 - cy) * hh;
  }
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function normalizeRect(ax: number, ay: number, bx: number, by: number): Rect {
  return { x0: Math.min(ax, bx), y0: Math.min(ay, by), x1: Math.max(ax, bx), y1: Math.max(ay, by) };
}

/**
 * Box select: ids of `owner`'s entities whose projected point lies in `rect`, ascending by id.
 * If any mobile unit is inside, buildings are dropped (RTS convention: boxes grab the army).
 */
export function boxSelect(t: EntityTable, screen: Float32Array, rect: Rect, owner: number): number[] {
  const units: number[] = [];
  const other: number[] = [];
  for (let i = 0; i < t.count; i++) {
    if (t.owner[i] !== owner) continue;
    const sx = screen[i * 2];
    const sy = screen[i * 2 + 1];
    if (!(sx >= rect.x0 && sx <= rect.x1 && sy >= rect.y0 && sy <= rect.y1)) continue;
    (isMobile(t.type[i]) ? units : other).push(t.id[i]);
  }
  const out = units.length > 0 ? units : other;
  return out.sort((a, b) => a - b);
}

/**
 * Click pick: the entity whose projected point is nearest to (px, py) within its pick radius
 * (`scale` multiplies radii, e.g. to account for zoom). Mobile units win ties against buildings.
 * Returns the table row or -1. `owner` < 0 picks any owner.
 */
export function pickAt(t: EntityTable, screen: Float32Array, px: number, py: number, scale = 1, owner = -1): number {
  let best = -1;
  let bestD = Number.POSITIVE_INFINITY;
  for (let i = 0; i < t.count; i++) {
    if (owner >= 0 && t.owner[i] !== owner) continue;
    const dx = screen[i * 2] - px;
    const dy = screen[i * 2 + 1] - py;
    const d2 = dx * dx + dy * dy;
    const r = pickRadiusPx(t.type[i]) * scale;
    if (!(d2 <= r * r)) continue;
    // Prefer units over the hub they stand next to: compare normalised distance.
    const d = d2 / (r * r) + (isMobile(t.type[i]) ? 0 : 0.5);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/** All of `owner`'s entities of `type` whose projection is inside the viewport (double-click / ctrl+click). */
export function selectTypeOnScreen(
  t: EntityTable,
  screen: Float32Array,
  type: number,
  owner: number,
  width: number,
  height: number,
): number[] {
  const out: number[] = [];
  for (let i = 0; i < t.count; i++) {
    if (t.owner[i] !== owner || t.type[i] !== type) continue;
    const sx = screen[i * 2];
    const sy = screen[i * 2 + 1];
    if (sx >= 0 && sx <= width && sy >= 0 && sy <= height) out.push(t.id[i]);
  }
  return out.sort((a, b) => a - b);
}

/** The current selection: ascending id list plus an O(1) membership bitmap. */
export class Selection {
  private readonly member = new Uint8Array(MAX_ENTITIES);
  private list: number[] = [];
  /** Bumped on every change (renderers can skip work when unchanged). */
  version = 0;
  /** Optional listener invoked synchronously whenever selection membership changes. */
  onChange: (() => void) | null = null;

  get ids(): readonly number[] {
    return this.list;
  }

  get size(): number {
    return this.list.length;
  }

  has(id: number): boolean {
    return this.member[id] === 1;
  }

  set(ids: readonly number[]): void {
    for (const id of this.list) this.member[id] = 0;
    this.list = [];
    for (const id of ids) {
      if (id < 0 || id >= MAX_ENTITIES || this.member[id]) continue;
      this.member[id] = 1;
      this.list.push(id);
    }
    this.list.sort((a, b) => a - b);
    this.version++;
    this.onChange?.();
  }

  clear(): void {
    this.set([]);
  }

  addAll(ids: readonly number[]): void {
    let changed = false;
    for (const id of ids) {
      if (id < 0 || id >= MAX_ENTITIES || this.member[id]) continue;
      this.member[id] = 1;
      this.list.push(id);
      changed = true;
    }
    if (changed) {
      this.list.sort((a, b) => a - b);
      this.version++;
      this.onChange?.();
    }
  }

  /** Shift-click semantics: remove if present, add otherwise. */
  toggle(id: number): void {
    if (this.has(id)) this.removeWhere((x) => x === id);
    else this.addAll([id]);
  }

  /** Drops ids for which `keep` is false (dead / no longer ours). */
  retain(keep: (id: number) => boolean): void {
    this.removeWhere((id) => !keep(id));
  }

  private removeWhere(drop: (id: number) => boolean): void {
    const next: number[] = [];
    for (const id of this.list) {
      if (drop(id)) this.member[id] = 0;
      else next.push(id);
    }
    if (next.length !== this.list.length) {
      this.list = next;
      this.version++;
      this.onChange?.();
    }
  }
}
