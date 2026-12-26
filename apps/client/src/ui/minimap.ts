/**
 * Tactical bottom-left minimap rendered onto a 2D `<canvas>` with an offscreen terrain buffer.
 * Coordinate conversion helpers are exported separately so unit tests stay DOM-free.
 */
import {
  BIOMES,
  type BiomeId,
  hexToRgb,
  RELATION_COLORS,
  type Rgb,
  TEAM_COLORS,
  type TeamPaletteId,
  UI,
} from "@faultline/art-tokens";
import {
  EntityType,
  type MatchStatePayload,
  NEUTRAL_PLAYER,
  NO_ENTITY,
  SNAPSHOT_HEADER,
  SNAPSHOT_STRIDE,
  SnapField,
} from "@faultline/sim";
import type { FogView } from "../render/fog-view.ts";
import { CELL_SIZE } from "../terrain-mesh.ts";

export const DEFAULT_MINIMAP_SIZE_PX = 188;

const NEUTRAL_TEAM = 255;
const FLAG_BEDROCK = 1;
const FLAG_RAMP = 2;
const MAX_LEVEL = 7;
const TERRAIN_KEYS = ["grass", "forest", "water", "mud", "bedrock", "crystal"] as const;
const RAMP_HEX = "#c9a35d";
const MIN_RENDER_INTERVAL_MS = 33;

export interface MinimapOptions {
  width: number;
  height: number;
  heights: Uint8Array;
  terrain: Uint8Array;
  flags: Uint8Array;
  biome?: BiomeId;
  localPlayer: number;
  sizePx?: number;
  teamPalette?: TeamPaletteId;
  onPan: (wx: number, wz: number) => void;
  onOrder: (wx: number, wz: number, attackMove: boolean) => void;
}

// ------------------------------------------------------------------ pure helpers

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** The colour of an owner's dot: slots beyond the palette wrap, and what nobody owns is neutral. */
export function ownerColor(palette: readonly string[], owner: number): string {
  return owner === NEUTRAL_PLAYER ? RELATION_COLORS.neutral : (palette[owner % palette.length] ?? UI.text);
}

/** Projects world coordinates (metres) onto minimap pixel coordinates, clamped to `[0, sizePx]`. */
export function worldToMinimap(
  wx: number,
  wz: number,
  worldW: number,
  worldH: number,
  sizePx: number,
): [number, number] {
  if (worldW <= 0 || worldH <= 0 || sizePx <= 0) return [0, 0];
  return [clamp((wx / worldW) * sizePx, 0, sizePx), clamp((wz / worldH) * sizePx, 0, sizePx)];
}

/** Converts minimap pixel coordinates back to world coordinates (metres), clamped to map bounds. */
export function minimapToWorld(
  mx: number,
  my: number,
  worldW: number,
  worldH: number,
  sizePx: number,
): [number, number] {
  if (sizePx <= 0 || worldW <= 0 || worldH <= 0) return [0, 0];
  return [clamp((mx / sizePx) * worldW, 0, worldW), clamp((my / sizePx) * worldH, 0, worldH)];
}

// ------------------------------------------------------------------ minimap widget

export class Minimap {
  private readonly width: number;
  private readonly height: number;
  private readonly worldW: number;
  private readonly worldH: number;
  private readonly sizePx: number;
  private readonly biome: BiomeId;
  private readonly localPlayer: number;
  private teamPaletteId: TeamPaletteId;
  private readonly onPan: (wx: number, wz: number) => void;
  private readonly onOrder: (wx: number, wz: number, attackMove: boolean) => void;

  private readonly root: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly terrainCanvas: HTMLCanvasElement;
  private readonly terrainCtx: CanvasRenderingContext2D | null;
  private readonly terrainImage: ImageData | null;
  private readonly fogCanvas: HTMLCanvasElement;
  private fogged = false;
  private readonly events = new AbortController();

  private heights: Uint8Array;
  private terrain: Uint8Array;
  private flags: Uint8Array;
  private dragging = false;
  private lastRenderMs = Number.NEGATIVE_INFINITY;

  constructor(opts: MinimapOptions) {
    this.width = opts.width;
    this.height = opts.height;
    this.worldW = opts.width * CELL_SIZE;
    this.worldH = opts.height * CELL_SIZE;
    this.sizePx = opts.sizePx ?? DEFAULT_MINIMAP_SIZE_PX;
    this.biome = opts.biome ?? "canyon";
    this.localPlayer = opts.localPlayer;
    this.teamPaletteId = opts.teamPalette ?? "default";
    this.onPan = opts.onPan;
    this.onOrder = opts.onOrder;
    this.heights = opts.heights;
    this.terrain = opts.terrain;
    this.flags = opts.flags;

    const root = document.createElement("div");
    root.id = "hud-minimap";
    Object.assign(root.style, {
      position: "fixed",
      left: "8px",
      bottom: "8px",
      zIndex: "20",
      padding: "4px",
      borderRadius: "8px",
      background: `${UI.panel}f0`,
      border: `1px solid ${UI.panelBorder}`,
      boxShadow: "0 8px 24px rgb(0 0 0 / 50%)",
      pointerEvents: "auto",
      lineHeight: "0",
    });

    const canvas = document.createElement("canvas");
    canvas.width = this.sizePx;
    canvas.height = this.sizePx;
    Object.assign(canvas.style, {
      width: `${this.sizePx}px`,
      height: `${this.sizePx}px`,
      display: "block",
      borderRadius: "4px",
      background: UI.bg,
      cursor: "crosshair",
    });
    root.appendChild(canvas);
    document.body.appendChild(root);

    this.root = root;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");

    this.terrainCanvas = document.createElement("canvas");
    this.terrainCanvas.width = Math.max(1, this.width);
    this.terrainCanvas.height = Math.max(1, this.height);
    this.terrainCtx = this.terrainCanvas.getContext("2d");
    this.terrainImage =
      this.terrainCtx && this.width > 0 && this.height > 0
        ? this.terrainCtx.createImageData(this.width, this.height)
        : null;

    this.fogCanvas = document.createElement("canvas");
    this.fogCanvas.width = this.terrainCanvas.width;
    this.fogCanvas.height = this.terrainCanvas.height;

    this.refreshTerrain(opts.heights, opts.terrain, opts.flags);
    this.bindEvents();
  }

  setTeamPalette(palette: TeamPaletteId): void {
    this.teamPaletteId = palette;
  }

  /** Darkens the cells the local team cannot see. */
  setFog(fog: FogView): void {
    this.fogged = fog.active;
    const ctx = this.fogCanvas.getContext("2d");
    if (!fog.active || !ctx || this.width <= 0 || this.height <= 0) return;
    const shade = new Uint8Array(this.width * this.height);
    fog.shade(shade);
    const img = ctx.createImageData(this.width, this.height);
    for (let i = 0; i < shade.length; i++) img.data[i * 4 + 3] = 255 - (shade[i] as number);
    ctx.putImageData(img, 0, 0);
    this.lastRenderMs = Number.NEGATIVE_INFINITY;
  }

  /** Rebuilds the offscreen terrain texture after chunk edits. */
  refreshTerrain(heights: Uint8Array, terrain: Uint8Array, flags: Uint8Array): void {
    this.heights = heights;
    this.terrain = terrain;
    this.flags = flags;
    const tCtx = this.terrainCtx;
    const img = this.terrainImage;
    if (!tCtx || !img) return;

    const palette = BIOMES[this.biome];
    const terrainRgbs = TERRAIN_KEYS.map((key) => hexToRgb(palette.terrain[key]));
    const strataRgbs = palette.strata.map((s) => hexToRgb(s));
    const bedrockRgb = hexToRgb(palette.terrain.bedrock);
    const rampRgb = hexToRgb(RAMP_HEX);
    const data = img.data;
    const count = this.width * this.height;
    for (let i = 0; i < count; i++) {
      const level = clamp(this.heights[i] ?? 0, 0, MAX_LEVEL);
      const tIdx = clamp(this.terrain[i] ?? 0, 0, TERRAIN_KEYS.length - 1);
      const cellFlags = this.flags[i] ?? 0;

      const base = terrainRgbs[tIdx] ?? terrainRgbs[0] ?? ([0, 0, 0] as Rgb);
      let rgb: Rgb = base;
      if (tIdx !== 2) {
        rgb = mixRgb(rgb, strataRgbs[level] ?? base, 0.24);
      }
      if ((cellFlags & FLAG_RAMP) !== 0) {
        rgb = mixRgb(rgb, rampRgb, 0.5);
      } else if (tIdx === 0 && (cellFlags & FLAG_BEDROCK) !== 0) {
        rgb = mixRgb(rgb, bedrockRgb, 0.35);
      }

      const shade = 0.78 + (0.34 * level) / MAX_LEVEL;
      const p = i * 4;
      data[p] = clamp(Math.round(rgb[0] * 255 * shade), 0, 255);
      data[p + 1] = clamp(Math.round(rgb[1] * 255 * shade), 0, 255);
      data[p + 2] = clamp(Math.round(rgb[2] * 255 * shade), 0, 255);
      data[p + 3] = 255;
    }
    tCtx.putImageData(img, 0, 0);
    this.lastRenderMs = Number.NEGATIVE_INFINITY;
  }

  /** Renders terrain, objectives, entities, pending powers, and the camera viewport box. */
  render(
    snapshot: Int32Array,
    matchState: MatchStatePayload | null,
    camX: number,
    camZ: number,
    viewRadius: number,
    nowMs = performance.now(),
  ): void {
    const ctx = this.ctx;
    if (!ctx || nowMs - this.lastRenderMs < MIN_RENDER_INTERVAL_MS) return;
    this.lastRenderMs = nowMs;

    const size = this.sizePx;
    ctx.clearRect(0, 0, size, size);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.terrainCanvas, 0, 0, size, size);
    if (this.fogged) ctx.drawImage(this.fogCanvas, 0, 0, size, size);

    const teamPalette = TEAM_COLORS[this.teamPaletteId];
    const scaleX = this.worldW > 0 ? size / this.worldW : 1;

    if (matchState) {
      // Unclaimed expansion pads
      for (const pad of matchState.pads) {
        if (pad.hubId !== NO_ENTITY) continue;
        const [px, py] = worldToMinimap(pad.x, pad.y, this.worldW, this.worldH, size);
        ctx.fillStyle = `${UI.supply}aa`;
        ctx.strokeStyle = UI.bg;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(px, py, 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      // Control points
      for (const cp of matchState.controlPoints) {
        const [px, py] = worldToMinimap(cp.x, cp.y, this.worldW, this.worldH, size);
        const ownerColor =
          cp.ownerTeam === NEUTRAL_TEAM ? "#cbd5e1" : (teamPalette[cp.ownerTeam % teamPalette.length] ?? "#cbd5e1");
        const ringR = Math.max(4.5, cp.radius * scaleX);
        ctx.fillStyle = cp.ownerTeam === NEUTRAL_TEAM ? "rgb(203 213 225 / 18%)" : `${ownerColor}38`;
        ctx.strokeStyle = ownerColor;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(px, py, ringR, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        if (cp.capTeam !== NEUTRAL_TEAM && cp.progressPct > 0 && cp.progressPct < 100) {
          const capColor = teamPalette[cp.capTeam % teamPalette.length] ?? UI.accent;
          ctx.strokeStyle = capColor;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(px, py, ringR + 1.5, -Math.PI / 2, -Math.PI / 2 + (cp.progressPct / 100) * Math.PI * 2);
          ctx.stroke();
        }
      }

      // Pending power telegraphs
      const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.012);
      for (const pp of matchState.pendingPowers) {
        const [px, py] = worldToMinimap(pp.x, pp.y, this.worldW, this.worldH, size);
        const r = Math.max(4, pp.radiusM * scaleX);
        const color = teamPalette[pp.team % teamPalette.length] ?? UI.accent;
        ctx.save();
        ctx.globalAlpha = 0.35 + pulse * 0.45;
        ctx.strokeStyle = color;
        ctx.fillStyle = `${color}30`;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }

    // Entities from render snapshot
    const count = snapshot[1] ?? 0;
    for (let i = 0; i < count; i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      const type = snapshot[o + SnapField.Type] ?? 0;
      const owner = snapshot[o + SnapField.Owner] ?? 0;
      const wx = (snapshot[o + SnapField.X] ?? 0) / 65536;
      const wz = (snapshot[o + SnapField.Y] ?? 0) / 65536;
      const [px, py] = worldToMinimap(wx, wz, this.worldW, this.worldH, size);
      const color = ownerColor(teamPalette, owner);

      if (type === EntityType.Hub) {
        ctx.fillStyle = color;
        ctx.strokeStyle = UI.text;
        ctx.lineWidth = 1;
        ctx.fillRect(px - 3.5, py - 3.5, 7, 7);
        ctx.strokeRect(px - 3.5, py - 3.5, 7, 7);
      } else if (type === EntityType.Building) {
        ctx.fillStyle = color;
        ctx.fillRect(px - 2, py - 2, 4, 4);
      } else if (type === EntityType.Dozer) {
        ctx.fillStyle = color;
        ctx.strokeStyle = owner === this.localPlayer ? UI.accent : UI.bg;
        ctx.lineWidth = 0.8;
        ctx.beginPath();
        ctx.arc(px, py, 2.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillStyle = color;
        ctx.fillRect(px - 1.25, py - 1.25, 2.5, 2.5);
      }
    }

    // Camera viewport box
    const [cx, cy] = worldToMinimap(camX, camZ, this.worldW, this.worldH, size);
    const halfW = Math.max(4, viewRadius * scaleX);
    const halfH = Math.max(3, viewRadius * 0.72 * scaleX);
    const bx = clamp(cx - halfW, 0, Math.max(0, size - halfW * 2));
    const by = clamp(cy - halfH, 0, Math.max(0, size - halfH * 2));
    ctx.strokeStyle = "rgb(238 242 255 / 92%)";
    ctx.lineWidth = 1.25;
    ctx.strokeRect(bx + 0.5, by + 0.5, Math.min(size - 1, halfW * 2), Math.min(size - 1, halfH * 2));
  }

  dispose(): void {
    this.events.abort();
    this.root.remove();
  }

  private bindEvents(): void {
    const signal = this.events.signal;
    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault(), { signal });
    this.canvas.addEventListener(
      "pointerdown",
      (e) => {
        const [wx, wz] = this.eventToWorld(e);
        if (e.button === 0) {
          this.dragging = true;
          this.canvas.setPointerCapture(e.pointerId);
          this.onPan(wx, wz);
        } else if (e.button === 2) {
          this.onOrder(wx, wz, e.ctrlKey || e.metaKey);
        }
      },
      { signal },
    );
    this.canvas.addEventListener(
      "pointermove",
      (e) => {
        if (!this.dragging) return;
        const [wx, wz] = this.eventToWorld(e);
        this.onPan(wx, wz);
      },
      { signal },
    );
    const stopDrag = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      if (this.canvas.hasPointerCapture(e.pointerId)) {
        this.canvas.releasePointerCapture(e.pointerId);
      }
    };
    this.canvas.addEventListener("pointerup", stopDrag, { signal });
    this.canvas.addEventListener("pointercancel", stopDrag, { signal });
  }

  private eventToWorld(e: PointerEvent): [number, number] {
    const rect = this.canvas.getBoundingClientRect();
    const rx = rect.width > 0 ? (e.clientX - rect.left) * (this.sizePx / rect.width) : 0;
    const ry = rect.height > 0 ? (e.clientY - rect.top) * (this.sizePx / rect.height) : 0;
    return minimapToWorld(rx, ry, this.worldW, this.worldH, this.sizePx);
  }
}
