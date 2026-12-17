/**
 * Analysis overlays computed from the map (pure functions; main-thread, O(cells), run on a debounce).
 * Each returns an RGBA-per-cell Float32Array (alpha 0 = no tint) that both the 3D chunks and the minimap blend in.
 */
import { edgePassable, type FaultlineMap, type MapObject, TerrainType } from "@faultline/map";
import { hex, type RGB } from "./palette.ts";

export type OverlayMode = "none" | "passability" | "connectivity" | "contours" | "zones" | "disasters";

export const OVERLAYS: readonly { mode: OverlayMode; label: string }[] = [
  { mode: "none", label: "No overlay" },
  { mode: "passability", label: "Passability" },
  { mode: "connectivity", label: "Hub connectivity" },
  { mode: "contours", label: "Height contours" },
  { mode: "zones", label: "Build / anchor zones" },
  { mode: "disasters", label: "Disaster zones" },
];

/** 1 cell = 2 m. */
export const CELL_M = 2;
/** No terraforming within 15 m of an enemy hub / anchor turret (GDD). */
export const ANCHOR_RADIUS_CELLS = 15 / CELL_M;
/** No disaster lands within 20 m of a main base hub (GDD). */
export const DISASTER_EXCLUSION_CELLS = 20 / CELL_M;

/**
 * Sim passability rule (must match @faultline/sim and validateMap): a unit can step between 4-neighbours
 * when |dh| <= 1, or |dh| <= 2 if either cell is a Ramp; Crystal cells are impassable.
 */
export function canStep(m: FaultlineMap, a: number, b: number): boolean {
  return edgePassable(m, a, b);
}

function put(out: Float32Array, i: number, c: RGB, a: number): void {
  out[i * 4] = c[0];
  out[i * 4 + 1] = c[1];
  out[i * 4 + 2] = c[2];
  out[i * 4 + 3] = a;
}

/** Per cell: number of blocked 4-neighbour steps (0..4), 255 for impassable cells. */
export function blockedSteps(m: FaultlineMap): Uint8Array {
  const { width: W, height: H } = m;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (m.terrain[i] === TerrainType.Crystal) {
        out[i] = 255;
        continue;
      }
      let n = 0;
      if (x > 0 && !canStep(m, i, i - 1)) n++;
      if (x < W - 1 && !canStep(m, i, i + 1)) n++;
      if (y > 0 && !canStep(m, i, i - W)) n++;
      if (y < H - 1 && !canStep(m, i, i + W)) n++;
      out[i] = n;
    }
  }
  return out;
}

/**
 * Connected components under the passability rule. Returns a label per cell (0 = impassable,
 * 1.. = component id) and the component count.
 */
export function components(m: FaultlineMap): { label: Int32Array; count: number } {
  const { width: W, height: H } = m;
  const label = new Int32Array(W * H);
  const queue = new Int32Array(W * H);
  let count = 0;
  for (let s = 0; s < W * H; s++) {
    if (label[s] !== 0 || m.terrain[s] === TerrainType.Crystal) continue;
    count++;
    let qh = 0;
    let qt = 0;
    queue[qt++] = s;
    label[s] = count;
    while (qh < qt) {
      const i = queue[qh++];
      const x = i % W;
      const y = (i - x) / W;
      const nb = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1];
      for (const j of nb) {
        if (j < 0 || label[j] !== 0) continue;
        if (!canStep(m, i, j)) continue;
        label[j] = count;
        queue[qt++] = j;
      }
    }
  }
  return { label, count };
}

const HUB_COLORS: RGB[] = [0x2f8cff, 0xff4d4d, 0x3ddc84, 0xffc233, 0xb36bff, 0xff8a3d].map(hex);

function hubs(m: FaultlineMap): Extract<MapObject, { kind: "startHub" }>[] {
  return m.objects.filter((o): o is Extract<MapObject, { kind: "startHub" }> => o.kind === "startHub");
}

function disc(m: FaultlineMap, cx: number, cy: number, r: number, f: (i: number, d: number) => void): void {
  const r2 = r * r;
  for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(m.height - 1, Math.ceil(cy + r)); y++) {
    for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(m.width - 1, Math.ceil(cx + r)); x++) {
      const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
      if (d2 <= r2) f(y * m.width + x, Math.sqrt(d2));
    }
  }
}

const DISASTER_COLORS: Record<string, RGB> = {
  flash_flood: hex(0x37b8ff),
  earthquake: hex(0xc58b4a),
  volcano: hex(0xff4a1c),
  meteor_shower: hex(0xffd23a),
  storm: hex(0xb0b8d0),
};

export function computeOverlay(mode: OverlayMode, m: FaultlineMap): Float32Array | null {
  if (mode === "none") return null;
  const n = m.width * m.height;
  const out = new Float32Array(n * 4);
  switch (mode) {
    case "passability": {
      const b = blockedSteps(m);
      const red = hex(0xff2d2d);
      const amber = hex(0xffa12d);
      for (let i = 0; i < n; i++) {
        if (b[i] === 255) put(out, i, red, 0.85);
        else if (b[i] >= 3) put(out, i, red, 0.65);
        else if (b[i] > 0) put(out, i, amber, 0.35 + 0.1 * b[i]);
        else if (m.terrain[i] === TerrainType.Water) put(out, i, hex(0x3fa0ff), 0.25);
        else if (m.terrain[i] === TerrainType.Mud) put(out, i, hex(0xc08040), 0.2);
      }
      return out;
    }
    case "connectivity": {
      const { label } = components(m);
      const hubComp = new Map<number, number>();
      for (const h of hubs(m)) {
        const c = label[h.pos.y * m.width + h.pos.x];
        if (c > 0 && !hubComp.has(c)) hubComp.set(c, h.slot);
      }
      // Main component = the one holding the most hubs (all of them, on a valid map).
      const counts = new Map<number, number>();
      for (const h of hubs(m)) {
        const c = label[h.pos.y * m.width + h.pos.x];
        counts.set(c, (counts.get(c) ?? 0) + 1);
      }
      let main = -1;
      let best = 0;
      for (const [c, k] of counts)
        if (k > best) {
          best = k;
          main = c;
        }
      const green = hex(0x3ddc84);
      const dead = hex(0x30303a);
      for (let i = 0; i < n; i++) {
        const c = label[i];
        if (c === 0) put(out, i, hex(0xff2d2d), 0.8);
        else if (c === main) put(out, i, green, 0.3);
        else if (hubComp.has(c)) put(out, i, HUB_COLORS[(hubComp.get(c) as number) % HUB_COLORS.length], 0.6);
        else put(out, i, dead, 0.7); // pocket unreachable from any hub
      }
      return out;
    }
    case "contours": {
      const W = m.width;
      for (let i = 0; i < n; i++) {
        const h = m.heights[i];
        const t = h / 7;
        // cool → warm hypsometric ramp
        const c: RGB = [0.15 + 0.85 * t, 0.35 + 0.5 * Math.sin(t * Math.PI), 1 - 0.85 * t];
        const x = i % W;
        const edge = (x < W - 1 && m.heights[i + 1] !== h) || (i + W < n && m.heights[i + W] !== h);
        put(out, i, edge ? [0.05, 0.05, 0.08] : c, edge ? 0.8 : 0.45);
      }
      return out;
    }
    case "zones": {
      for (const o of m.objects) {
        if (o.kind === "startHub" || o.kind === "expansionPad") {
          const c = o.kind === "startHub" ? hex(0x2f8cff) : hex(0x7fd1ff);
          disc(m, o.pos.x, o.pos.y, ANCHOR_RADIUS_CELLS, (i) => put(out, i, c, 0.45));
        } else if (o.kind === "resourceNode") {
          disc(m, o.pos.x, o.pos.y, 2, (i) => put(out, i, hex(0xffd23a), 0.6));
        } else if (o.kind === "controlPoint") {
          disc(m, o.pos.x, o.pos.y, o.radius, (i) => put(out, i, hex(0xff6ad5), 0.35));
        }
      }
      return out;
    }
    case "disasters": {
      for (const o of m.objects) {
        if (o.kind !== "disasterZone") continue;
        const c = DISASTER_COLORS[o.disasters[0] ?? "storm"] ?? hex(0xff4a1c);
        disc(m, o.pos.x, o.pos.y, o.radius, (i, d) => put(out, i, c, 0.25 + 0.35 * (1 - d / Math.max(1, o.radius))));
      }
      for (const h of hubs(m)) {
        disc(m, h.pos.x, h.pos.y, DISASTER_EXCLUSION_CELLS, (i) => put(out, i, hex(0xffffff), 0.55));
      }
      return out;
    }
  }
}
