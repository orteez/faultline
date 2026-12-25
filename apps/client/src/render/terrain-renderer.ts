/**
 * Terrain chunk meshes (FL-026, ADR-0007): one mesh per 16×16 chunk, remeshed only when
 * dirty, with strata colouring by height level and a fading fresh-dirt tint.
 *
 * - `onTerrain` diffs the worker's touched chunks against what we meshed (`DirtyChunks`) and
 *   queues only chunks whose geometry changes; changed cells start a fresh-dirt fade.
 * - `update` remeshes queued chunks within a per-frame budget (≤ 4 chunks, ≤ 2 ms after the
 *   first) and re-uploads the 1-byte-per-cell fresh-dirt texture while anything is fading.
 * - The material mixes vertex colour toward the biome's `dugEarth` by the sampled freshness,
 *   so the fade costs no remeshing.
 */

import { BIOMES, hexToRgb, TOON_RAMPS, toLinear } from "@faultline/art-tokens";
import {
  abs,
  attribute,
  clamp,
  color,
  float,
  fract,
  mix,
  normalWorld,
  positionWorld,
  sin,
  smoothstep,
  texture,
  vec2,
  vec3,
} from "three/tsl";
import {
  BufferAttribute,
  BufferGeometry,
  DataTexture,
  Mesh,
  type MeshToonNodeMaterial,
  NearestFilter,
  type Object3D,
  RedFormat,
  UnsignedByteType,
} from "three/webgpu";
import {
  buildChunkGeometry,
  CELL_SIZE,
  defaultTerrainPalette,
  LEVEL_HEIGHT,
  type TerrainPalette,
  type TerrainView,
} from "../terrain-mesh.ts";
import { DirtyChunks } from "./dirty-chunks.ts";
import { FOG_SHADE, type FogView } from "./fog-view.ts";
import { FreshDirtField } from "./fresh-dirt.ts";
import { biomeLight, type ToonLight, toonMaterial } from "./toon-material.ts";

/** Peak mix toward fresh earth for a just-edited cell. */
const FRESH_TINT_STRENGTH = 0.7;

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
  private readonly material: MeshToonNodeMaterial;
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

    this.freshTex = new DataTexture(this.fresh.data, view.width, view.height, RedFormat, UnsignedByteType);
    this.freshTex.magFilter = NearestFilter;
    this.freshTex.minFilter = NearestFilter;
    this.freshTex.generateMipmaps = false;
    this.freshTex.needsUpdate = true;

    this.fogData = new Uint8Array(view.width * view.height).fill(FOG_SHADE.visible);
    this.fogTex = new DataTexture(this.fogData, view.width, view.height, RedFormat, UnsignedByteType);
    this.fogTex.magFilter = NearestFilter;
    this.fogTex.minFilter = NearestFilter;
    this.fogTex.generateMipmaps = false;
    this.fogTex.needsUpdate = true;

    // Sample the cell that owns the fragment: nudge walls (which lie on cell borders) back
    // into the higher cell they belong to.
    const cellPos = positionWorld.xz.sub(normalWorld.xz.mul(0.05));
    const uv = cellPos.div(vec2(view.width * CELL_SIZE, view.height * CELL_SIZE));
    const light = texture(this.fogTex, uv).r;
    // Fresh dirt shows only in sight: an edit in fog is not announced.
    const freshAmount = texture(this.freshTex, uv)
      .r.mul(FRESH_TINT_STRENGTH)
      .mul(smoothstep(0.9, 1.0, light));
    const dug = this.palette.dugEarth;
    const baseColor = mix(attribute("color", "vec3"), color(dug[0], dug[1], dug[2]), freshAmount);

    // Cliff-strata banding & shoulder contrast (style target: cliff-strata-canyon.png).
    // Vertical walls (abs(normalWorld.y) < 0.5) carry subtle geological bands along world Y;
    // flat tops (normalWorld.y > 0.85) pick up a crisp warm shoulder rim from TOON_RAMPS.vanguard.
    const up = normalWorld.y;
    const cliffMask = float(1.0).sub(smoothstep(0.35, 0.5, abs(up)));
    const topMask = smoothstep(0.85, 0.96, up);

    const strataCoord = positionWorld.y.div(LEVEL_HEIGHT);
    const strataPhase = fract(strataCoord);
    const primaryBand = sin(strataCoord.mul(Math.PI * 2.0)).mul(0.55);
    const subBand = sin(strataCoord.mul(Math.PI * 6.0).add(0.8)).mul(0.25);
    const topLip = smoothstep(0.84, 0.97, strataPhase).mul(0.35);
    const baseCrease = float(1.0)
      .sub(smoothstep(0.0, 0.14, strataPhase))
      .mul(0.25);
    const strataWave = clamp(primaryBand.add(subBand).add(topLip).sub(baseCrease), -1.0, 1.0);

    // ~±8.5% brightness modulation with slightly cooler, richer contrast on steep cliff faces.
    const strataFactor = float(1.0).add(strataWave.mul(0.085).mul(cliffMask));
    const cliffTint = mix(vec3(1.0, 1.0, 1.0), vec3(0.96, 0.97, 1.02), cliffMask);

    const rimLinear = toLinear(hexToRgb(TOON_RAMPS.vanguard.rim.color));
    const topRimColor = color(rimLinear[0], rimLinear[1], rimLinear[2]);
    const topWarmBoost = mix(vec3(1.0, 1.0, 1.0), vec3(1.03, 1.015, 0.985), topMask);

    const shadedBase = baseColor.mul(strataFactor).mul(cliffTint).mul(topWarmBoost);
    this.material = toonMaterial(opts.light ?? biomeLight(BIOMES[this.palette.biome]), "terrain");
    this.material.colorNode = mix(shadedBase, topRimColor, topMask.mul(0.045).mul(float(1.0).sub(freshAmount))).mul(
      light,
    );

    for (let ch = 0; ch < opts.chunksX * opts.chunksY; ch++) this.buildChunk(ch);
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

  /** Per-frame: remesh within budget and advance the fresh-dirt fade. */
  update(nowMs: number): void {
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

  private buildChunk(ch: number): void {
    const { chunksX, chunk } = this.opts;
    const g = buildChunkGeometry(this.view, ch % chunksX, Math.floor(ch / chunksX), chunk, this.palette);
    const geo = new BufferGeometry();
    geo.setAttribute("position", new BufferAttribute(g.positions, 3));
    geo.setAttribute("normal", new BufferAttribute(g.normals, 3));
    geo.setAttribute("color", new BufferAttribute(g.colors, 3));
    geo.setIndex(new BufferAttribute(g.indices, 1));
    geo.computeBoundingSphere();
    const old = this.meshes[ch];
    if (old) {
      old.geometry.dispose();
      old.geometry = geo;
    } else {
      const mesh = new Mesh(geo, this.material);
      mesh.userData.chunk = ch;
      mesh.name = `terrain:${ch}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.meshes[ch] = mesh;
      this.parent.add(mesh);
    }
  }

  dispose(): void {
    for (const m of this.meshes) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.material.dispose();
    this.freshTex.dispose();
    this.fogTex.dispose();
  }
}
