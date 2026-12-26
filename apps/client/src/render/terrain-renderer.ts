/**
 * Terrain chunk meshes (FL-026, ADR-0007): one mesh per 16×16 chunk, remeshed only when dirty, with a ground
 * and cliff material, a water material for the sim's water cells, and a fading fresh-dirt tint.
 *
 * - `onTerrain` diffs the worker's touched chunks against what we meshed (`DirtyChunks`) and
 *   queues only chunks whose geometry changes; changed cells start a fresh-dirt fade.
 * - `update` remeshes queued chunks within a per-frame budget (≤ 4 chunks, ≤ 2 ms after the
 *   first), rewrites their cells' texels, re-uploads the fresh-dirt texture while anything is
 *   fading, and moves the water.
 */

import { BIOMES } from "@faultline/art-tokens";
import { uniform } from "three/tsl";
import {
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  LinearFilter,
  Mesh,
  type MeshToonNodeMaterial,
  NearestFilter,
  type Object3D,
  RedFormat,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
} from "three/webgpu";
import { buildChunkGeometry, defaultTerrainPalette, type TerrainPalette, type TerrainView } from "../terrain-mesh.ts";
import { DirtyChunks } from "./dirty-chunks.ts";
import { FOG_SHADE, type FogView } from "./fog-view.ts";
import { FreshDirtField } from "./fresh-dirt.ts";
import { bakeCells, type CellTexels, createCellTexels, shoreField } from "./terrain-cells.ts";
import { decalTexture, strataTexture } from "./terrain-decals.ts";
import { terrainMaterial } from "./terrain-material.ts";
import { noiseTexture } from "./terrain-noise.ts";
import { biomeLight, type ToonLight } from "./toon-material.ts";
import { waterMaterial } from "./water-material.ts";

export interface TerrainRendererOptions {
  chunk: number;
  chunksX: number;
  chunksY: number;
  palette?: TerrainPalette;
  /** Max chunks remeshed per frame (ADR-0007: ≤ 4 uploads per frame). */
  maxChunksPerFrame?: number;
  /** Stop remeshing for this frame once this much main-thread time is spent (ms). */
  frameBudgetMs?: number;
  light?: ToonLight;
}

export interface RemeshStats {
  /** Chunks rebuilt by the most recent `update` that rebuilt anything. */
  chunks: number;
  /** Main-thread ms spent by that update (mesh build + geometry swap). */
  ms: number;
  /** Worst `ms` seen so far. */
  maxMs: number;
  /** Total chunks rebuilt since start (excluding the initial build). */
  total: number;
}

export class TerrainRenderer {
  readonly meshes: Mesh[] = [];
  readonly dirty: DirtyChunks;
  readonly fresh: FreshDirtField;
  readonly stats: RemeshStats = { chunks: 0, ms: 0, maxMs: 0, total: 0 };
  /** Heights as the meshes show them: a reported edit counts once its chunk is remeshed. */
  readonly shownHeights: Uint8Array;
  /** Called after a chunk's mesh is rebuilt. */
  onRemesh: ((chunk: number) => void) | null = null;
  /** Land, then water: the two groups of every chunk. */
  readonly materials: MeshToonNodeMaterial[];
  private readonly landMaterials: { full: MeshToonNodeMaterial; lite: MeshToonNodeMaterial };
  readonly cells: CellTexels;
  readonly shore: Uint8Array;
  readonly waterTime = uniform(0);
  private readonly infoTex: DataTexture;
  private readonly colorTex: DataTexture;
  private readonly shoreTex: DataTexture;
  private readonly noiseTex: DataTexture;
  private readonly decalTex = decalTexture();
  private readonly strataTex: DataTexture;
  private waterChanged = true;
  private lastMs: number | null = null;
  private readonly freshTex: DataTexture;
  /** One brightness byte per cell; all visible unless `setFog` says otherwise. */
  private readonly fogData: Uint8Array;
  private readonly fogTex: DataTexture;
  private readonly palette: TerrainPalette;
  private readonly maxChunksPerFrame: number;
  private readonly frameBudgetMs: number;

  private readonly parent: Object3D;
  private readonly view: TerrainView;
  private readonly opts: TerrainRendererOptions;

  constructor(parent: Object3D, view: TerrainView, opts: TerrainRendererOptions) {
    this.parent = parent;
    this.view = view;
    this.opts = opts;
    this.palette = opts.palette ?? defaultTerrainPalette();
    this.maxChunksPerFrame = opts.maxChunksPerFrame ?? 4;
    this.frameBudgetMs = opts.frameBudgetMs ?? 2;
    this.dirty = new DirtyChunks(
      { width: view.width, height: view.height, chunk: opts.chunk, chunksX: opts.chunksX, chunksY: opts.chunksY },
      view.heights,
      view.terrain,
    );
    this.fresh = new FreshDirtField(view.width, view.height);
    this.shownHeights = view.heights.slice();

    const { width, height } = view;
    const byteTex = (data: Uint8Array, filter: typeof NearestFilter | typeof LinearFilter, red = true) => {
      const tex = new DataTexture(data, width, height, red ? RedFormat : RGBAFormat, UnsignedByteType);
      tex.magFilter = filter;
      tex.minFilter = filter;
      tex.generateMipmaps = false;
      tex.needsUpdate = true;
      return tex;
    };
    this.freshTex = byteTex(this.fresh.data, NearestFilter);
    this.fogData = new Uint8Array(width * height).fill(FOG_SHADE.visible);
    this.fogTex = byteTex(this.fogData, NearestFilter);
    this.cells = createCellTexels(view);
    bakeCells(this.cells, view, 0, 0, width, height, this.palette);
    this.infoTex = byteTex(this.cells.info, NearestFilter, false);
    this.colorTex = byteTex(this.cells.color, LinearFilter, false);
    this.colorTex.colorSpace = SRGBColorSpace;
    this.shore = new Uint8Array(width * height);
    this.shoreTex = byteTex(this.shore, LinearFilter);
    this.noiseTex = noiseTexture();
    this.strataTex = strataTexture(this.palette.biome);
    this.refreshShore();

    const light = opts.light ?? biomeLight(BIOMES[this.palette.biome]);
    const shared = { biome: this.palette.biome, light, width, height };
    const land = (detail: boolean) =>
      terrainMaterial({
        ...shared,
        detail,
        textures: {
          info: this.infoTex,
          color: this.colorTex,
          noise: this.noiseTex,
          fresh: this.freshTex,
          fog: this.fogTex,
          decals: this.decalTex,
          strata: this.strataTex,
        },
      });
    this.landMaterials = { full: land(true), lite: land(false) };
    this.materials = [
      this.landMaterials.full,
      waterMaterial({ ...shared, noise: this.noiseTex, shore: this.shoreTex, fog: this.fogTex, time: this.waterTime }),
    ];

    for (let ch = 0; ch < opts.chunksX * opts.chunksY; ch++) this.buildChunk(ch);
  }

  /** Decoration on the ground and cliffs, for GPUs that can afford it (ADR-0015). */
  setDetail(full: boolean): void {
    // Every chunk shares this array, so the swap reaches them all.
    this.materials[0] = full ? this.landMaterials.full : this.landMaterials.lite;
  }

  get detail(): boolean {
    return this.materials[0] === this.landMaterials.full;
  }

  /** Dims what the local team cannot see. The mesh still shows the true terrain (ADR-0033 §7). */
  setFog(fog: FogView): void {
    fog.shade(this.fogData);
    this.fogTex.needsUpdate = true;
  }

  /** Worker reported touched chunks (heights/terrain arrays already updated in place). */
  onTerrain(chunks: Iterable<number>, nowMs: number): void {
    const changed = this.dirty.ingest(chunks, this.view.heights, this.view.terrain);
    if (changed.length > 0) this.fresh.mark(changed, nowMs);
  }

  /** Per-frame: remesh within budget, advance the fresh-dirt fade and, unless `still`, move the water. */
  update(nowMs: number, still = false): void {
    if (!still && this.lastMs !== null) this.waterTime.value += Math.min(100, nowMs - this.lastMs) / 1000;
    this.lastMs = nowMs;
    if (this.dirty.pending > 0) {
      const t0 = performance.now();
      let built = 0;
      while (built < this.maxChunksPerFrame) {
        if (built > 0 && performance.now() - t0 >= this.frameBudgetMs) break;
        const ch = this.dirty.next();
        if (ch < 0) break;
        this.buildChunk(ch);
        built++;
      }
      const ms = performance.now() - t0;
      this.stats.chunks = built;
      this.stats.ms = ms;
      this.stats.maxMs = Math.max(this.stats.maxMs, ms);
      this.stats.total += built;
    }
    this.refreshShore();
    if (this.fresh.update(nowMs)) this.freshTex.needsUpdate = true;
  }

  /**
   * Remeshes everything queued, past the frame budget, and drops the fresh-dirt tint: for the first frame after a
   * catch-up, whose edits are old news.
   */
  settle(nowMs: number): void {
    for (let ch = this.dirty.next(); ch >= 0; ch = this.dirty.next()) this.buildChunk(ch);
    this.fresh.clear();
    this.update(nowMs);
  }

  private refreshShore(): void {
    if (!this.waterChanged) return;
    this.waterChanged = false;
    shoreField(this.view.terrain, this.view.width, this.view.height, this.shore);
    this.shoreTex.needsUpdate = true;
  }

  /** Rewrites a chunk's texels and those bordering it, whose edges and blending depend on it. */
  private bakeChunk(ch: number): void {
    const { chunksX, chunk } = this.opts;
    const x = (ch % chunksX) * chunk;
    const y = Math.floor(ch / chunksX) * chunk;
    if (bakeCells(this.cells, this.view, x - 1, y - 1, x + chunk + 1, y + chunk + 1, this.palette)) {
      this.waterChanged = true;
    }
    this.infoTex.needsUpdate = true;
    this.colorTex.needsUpdate = true;
  }

  private buildChunk(ch: number): void {
    const { chunksX, chunk } = this.opts;
    this.copyShownHeights(ch);
    const g = buildChunkGeometry(this.view, ch % chunksX, Math.floor(ch / chunksX), chunk, this.palette);
    const geo = new BufferGeometry();
    geo.setAttribute("position", new BufferAttribute(g.positions, 3));
    geo.setAttribute("normal", new BufferAttribute(g.normals, 3));
    geo.setIndex(new BufferAttribute(g.indices, 1));
    geo.addGroup(0, g.waterStart, 0);
    if (g.waterStart < g.indices.length) geo.addGroup(g.waterStart, g.indices.length - g.waterStart, 1);
    geo.computeBoundingSphere();
    // At start everything is baked at once, before the first chunk.
    if (this.meshes[ch]) this.bakeChunk(ch);
    const old = this.meshes[ch];
    if (old) {
      old.geometry.dispose();
      old.geometry = geo;
    } else {
      const mesh = new Mesh(geo, this.materials);
      mesh.userData.chunk = ch;
      mesh.name = `terrain:${ch}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.meshes[ch] = mesh;
      this.parent.add(mesh);
    }
    this.onRemesh?.(ch);
  }

  private copyShownHeights(ch: number): void {
    const { chunksX, chunk } = this.opts;
    const { width, height, heights } = this.view;
    const x0 = (ch % chunksX) * chunk;
    const y0 = Math.floor(ch / chunksX) * chunk;
    for (let y = y0; y < Math.min(height, y0 + chunk); y++) {
      const row = y * width;
      this.shownHeights.set(heights.subarray(row + x0, row + Math.min(width, x0 + chunk)), row + x0);
    }
  }

  dispose(): void {
    for (const m of this.meshes) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    for (const m of [...Object.values(this.landMaterials), this.materials[1]]) m?.dispose();
    for (const tex of [this.infoTex, this.colorTex, this.shoreTex, this.noiseTex, this.decalTex, this.strataTex])
      tex.dispose();
    this.freshTex.dispose();
    this.fogTex.dispose();
  }
}
