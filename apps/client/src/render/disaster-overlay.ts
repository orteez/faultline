/**
 * The disaster's zone in the 3D world (ADR-0041 §4), from the same `DisasterScene` the minimap draws.
 *
 * One mesh with quads on top of the zone's cells, at the height the terrain mesh shows:
 * - a border 2 m wide inside the zone, 1 m of bone outside and 1 m of ink inside, and no tint;
 * - ink diagonals on the cells that will turn to water.
 *
 * Nothing moves or blinks. The geometry is built again only when the zone changes or a chunk under it is remeshed.
 */
import { hexToRgb, type Rgb, toLinear, VFX } from "@faultline/art-tokens";
import { CHUNK } from "@faultline/sim";
import { BufferAttribute, BufferGeometry, Mesh, MeshBasicNodeMaterial, type Object3D } from "three/webgpu";
import { CELL_SIZE, LEVEL_HEIGHT } from "../terrain-mesh.ts";
import type { DisasterScene, DisasterZone } from "./disaster-zone.ts";

/** Metres above the cell's top. */
export const ZONE_LIFT = 0.12;
/** Width of each of the two border bands, in metres: half a cell. */
export const BAND_M = CELL_SIZE / 2;
/** The diagonals' width and spacing, measured across them, and their opacity. */
export const STRIPE_M = 0.5;
export const STRIPE_EVERY_M = 6;
export const STRIPE_ALPHA = 0.35;

const LIGHT: Rgb = toLinear(hexToRgb(VFX.hazard.light));
const DARK: Rgb = toLinear(hexToRgb(VFX.hazard.dark));
/** A diagonal is a band of constant x + z. */
const STRIPE_SPAN = STRIPE_M * Math.SQRT2;
const STRIPE_PERIOD = STRIPE_EVERY_M * Math.SQRT2;
const FIRST_CAPACITY = 8192;

export interface OverlayGrid {
  width: number;
  height: number;
  /** Heights as the terrain mesh shows them, not as last reported. */
  heights: Uint8Array;
}

export class DisasterOverlay {
  readonly mesh: Mesh<BufferGeometry, MeshBasicNodeMaterial>;
  /** Times the geometry was built, and the main-thread ms of the latest build. */
  readonly stats = { builds: 0, ms: 0 };
  private readonly grid: OverlayGrid;
  private readonly inZone: Uint8Array;
  private positions = new Float32Array(0);
  private colors = new Float32Array(0);
  private count = 0;
  private built: DisasterZone | null = null;
  private stale = false;
  /**
   * Until the first frame has been drawn the mesh is visible with one triangle of no size, so that its shader is
   * compiled while the game loads rather than at the first warning.
   */
  private warming = true;

  constructor(parent: Object3D, grid: OverlayGrid) {
    this.grid = grid;
    this.inZone = new Uint8Array(grid.width * grid.height);
    const material = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, vertexColors: true });
    // The tokens as they are: the scene's haze would wash them out at the farthest zoom.
    material.fog = false;
    this.mesh = new Mesh(new BufferGeometry(), material);
    this.mesh.name = "disaster-zone";
    // Before the other transparent things (the Dozer ghost and the unit discs are at 0).
    this.mesh.renderOrder = -1;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.grow(FIRST_CAPACITY);
    this.mesh.geometry.setDrawRange(0, 3);
    parent.add(this.mesh);
  }

  /** The zone on screen, or null. */
  get zone(): DisasterZone | null {
    return this.mesh.visible ? this.built : null;
  }

  /** Vertices drawn for the zone. */
  get vertexCount(): number {
    return this.count;
  }

  /** A terrain chunk's mesh was rebuilt: the quads on it may have to move. */
  remeshed(chunk: number): void {
    const bounds = this.built?.bounds;
    if (!bounds) return;
    const across = Math.ceil(this.grid.width / CHUNK);
    const x = (chunk % across) * CHUNK;
    const y = Math.floor(chunk / across) * CHUNK;
    if (x <= bounds.x1 && x + CHUNK > bounds.x0 && y <= bounds.y1 && y + CHUNK > bounds.y0) this.stale = true;
  }

  /** Every frame, with what the tracker says. */
  update(scene: DisasterScene | null): void {
    const zone = scene && scene.zoneAlpha > 0 && scene.zone.hit.length > 0 ? scene.zone : null;
    if (!scene || !zone) {
      this.mesh.visible = this.warming;
      this.warming = false;
      return;
    }
    this.warming = false;
    if (zone !== this.built || this.stale) this.build(zone);
    this.mesh.visible = true;
    this.mesh.material.opacity = scene.zoneAlpha;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }

  private grow(vertices: number): void {
    const positions = new Float32Array(vertices * 3);
    const colors = new Float32Array(vertices * 4);
    positions.set(this.positions.subarray(0, this.count * 3));
    colors.set(this.colors.subarray(0, this.count * 4));
    this.positions = positions;
    this.colors = colors;
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(positions, 3));
    geometry.setAttribute("color", new BufferAttribute(colors, 4));
    this.mesh.geometry.dispose();
    this.mesh.geometry = geometry;
  }

  private build(zone: DisasterZone): void {
    const started = performance.now();
    this.built = zone;
    this.stale = false;
    this.count = 0;
    const { width, height, heights } = this.grid;
    const inZone = this.inZone;
    for (const c of zone.hit) inZone[c] = 1;
    /** By half cells, the size of a band. Off the map is outside the zone. */
    const outside = (hx: number, hz: number): boolean => {
      if (hx < 0 || hz < 0 || hx >= width * 2 || hz >= height * 2) return true;
      return inZone[(hz >> 1) * width + (hx >> 1)] === 0;
    };
    const touchesOutside = (hx: number, hz: number): boolean => {
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) if (outside(hx + dx, hz + dz)) return true;
      }
      return false;
    };
    const top = (c: number): number => (heights[c] as number) * LEVEL_HEIGHT + ZONE_LIFT;

    for (const c of zone.hit) {
      const x = c % width;
      const z = (c - x) / width;
      // A cell with all eight neighbours in the zone is more than a border away from the outside.
      if (!touchesEdge(inZone, width, height, x, z)) continue;
      const y = top(c);
      for (let q = 0; q < 4; q++) {
        const hx = x * 2 + (q & 1);
        const hz = z * 2 + (q >> 1);
        const color = touchesOutside(hx, hz) ? LIGHT : DARK;
        const x0 = hx * BAND_M;
        const z0 = hz * BAND_M;
        this.polygon([x0, z0, x0, z0 + BAND_M, x0 + BAND_M, z0 + BAND_M, x0 + BAND_M, z0], y, color, 1);
      }
    }
    for (const c of zone.low) {
      const x = c % width;
      const z = (c - x) / width;
      const x0 = x * CELL_SIZE;
      const z0 = z * CELL_SIZE;
      const square = [x0, z0, x0, z0 + CELL_SIZE, x0 + CELL_SIZE, z0 + CELL_SIZE, x0 + CELL_SIZE, z0];
      const last = Math.floor((x0 + z0 + CELL_SIZE * 2) / STRIPE_PERIOD);
      for (let k = Math.floor((x0 + z0) / STRIPE_PERIOD); k <= last; k++) {
        const from = k * STRIPE_PERIOD;
        const band = clip(clip(square, from, 1), from + STRIPE_SPAN, -1);
        if (band.length >= 6) this.polygon(band, top(c), DARK, STRIPE_ALPHA);
      }
    }
    for (const c of zone.hit) inZone[c] = 0;

    const geometry = this.mesh.geometry;
    geometry.setDrawRange(0, this.count);
    for (const [name, size] of [
      ["position", 3],
      ["color", 4],
    ] as const) {
      const attribute = geometry.getAttribute(name) as BufferAttribute;
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, this.count * size);
      attribute.needsUpdate = true;
    }
    this.stats.builds++;
    this.stats.ms = performance.now() - started;
  }

  /** A flat convex polygon given as x, z pairs, wound to face up, as a fan of triangles. */
  private polygon(points: readonly number[], y: number, color: Rgb, alpha: number): void {
    const corners = points.length / 2;
    const vertices = (corners - 2) * 3;
    const capacity = this.positions.length / 3;
    if (this.count + vertices > capacity) this.grow(capacity * 2);
    for (let t = 1; t < corners - 1; t++) {
      for (const i of [0, t, t + 1]) {
        const p = this.count * 3;
        this.positions[p] = points[i * 2] as number;
        this.positions[p + 1] = y;
        this.positions[p + 2] = points[i * 2 + 1] as number;
        const k = this.count * 4;
        this.colors[k] = color[0];
        this.colors[k + 1] = color[1];
        this.colors[k + 2] = color[2];
        this.colors[k + 3] = alpha;
        this.count++;
      }
    }
  }
}

/** True when the cell or one of its eight neighbours lies outside the zone. */
function touchesEdge(inZone: Uint8Array, width: number, height: number, x: number, z: number): boolean {
  if (x === 0 || z === 0 || x === width - 1 || z === height - 1) return true;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) if (inZone[(z + dz) * width + x + dx] === 0) return true;
  }
  return false;
}

/** The part of a polygon (x, z pairs) with `side * (x + z - line) >= 0`. */
function clip(points: readonly number[], line: number, side: 1 | -1): number[] {
  const out: number[] = [];
  for (let i = 0; i < points.length; i += 2) {
    const ax = points[i] as number;
    const az = points[i + 1] as number;
    const bx = points[(i + 2) % points.length] as number;
    const bz = points[(i + 3) % points.length] as number;
    const da = side * (ax + az - line);
    const db = side * (bx + bz - line);
    if (da >= 0) out.push(ax, az);
    if ((da > 0 && db < 0) || (da < 0 && db > 0)) {
      const t = da / (da - db);
      out.push(ax + (bx - ax) * t, az + (bz - az) * t);
    }
  }
  return out;
}
