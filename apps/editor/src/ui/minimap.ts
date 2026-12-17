/**
 * Clickable 2D minimap: 1 px per cell base image (repainted incrementally for dirty cells), object glyphs,
 * camera footprint and brush ghosts. Click / drag jumps the camera.
 */
import type { FaultlineMap } from "@faultline/map";
import { drawObjects, paintCells } from "../render/topdown.ts";
import { h } from "./dom.ts";

export class Minimap {
  readonly el: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly base = document.createElement("canvas");
  private baseCtx: CanvasRenderingContext2D;
  private img: ImageData | null = null;
  private map: FaultlineMap | null = null;
  private overlay: Float32Array | null = null;
  private dirtyRect: [number, number, number, number] | null = null;
  private footprint: { x: number; y: number }[] = [];
  private ghosts: { x: number; y: number }[] = [];
  private selectedId: string | null = null;
  private scheduled = false;
  private readonly onJump: (x: number, y: number) => void;

  constructor(onJump: (x: number, y: number) => void) {
    this.onJump = onJump;
    this.canvas = h("canvas.minimap-canvas", { width: 220, height: 220, title: "Click or drag to move the camera" });
    this.ctx = this.canvas.getContext("2d") as CanvasRenderingContext2D;
    this.baseCtx = this.base.getContext("2d") as CanvasRenderingContext2D;
    this.el = h("div.minimap", null, this.canvas);
    let dragging = false;
    const jump = (e: PointerEvent): void => {
      const m = this.map;
      if (!m) return;
      const r = this.canvas.getBoundingClientRect();
      const { s, ox, oy } = this.fit();
      const x = ((e.clientX - r.left) * (this.canvas.width / r.width) - ox) / s;
      const y = ((e.clientY - r.top) * (this.canvas.height / r.height) - oy) / s;
      this.onJump(Math.max(0, Math.min(m.width, x)), Math.max(0, Math.min(m.height, y)));
    };
    this.canvas.addEventListener("pointerdown", (e) => {
      dragging = true;
      this.canvas.setPointerCapture(e.pointerId);
      jump(e);
    });
    this.canvas.addEventListener("pointermove", (e) => {
      if (dragging) jump(e);
    });
    this.canvas.addEventListener("pointerup", () => {
      dragging = false;
    });
  }

  setMap(m: FaultlineMap): void {
    this.map = m;
    this.base.width = m.width;
    this.base.height = m.height;
    this.baseCtx = this.base.getContext("2d") as CanvasRenderingContext2D;
    this.img = this.baseCtx.createImageData(m.width, m.height);
    this.dirtyRect = [0, 0, m.width, m.height];
    this.schedule();
  }

  setOverlay(o: Float32Array | null): void {
    this.overlay = o;
    if (this.map) this.dirtyRect = [0, 0, this.map.width, this.map.height];
    this.schedule();
  }

  cellsChanged(indices: Iterable<number>): void {
    const m = this.map;
    if (!m) return;
    let [x0, y0, x1, y1] = this.dirtyRect ?? [m.width, m.height, 0, 0];
    for (const i of indices) {
      const x = i % m.width;
      const y = (i - x) / m.width;
      // hillshade reads ±1 neighbours
      x0 = Math.min(x0, x - 1);
      y0 = Math.min(y0, y - 1);
      x1 = Math.max(x1, x + 2);
      y1 = Math.max(y1, y + 2);
    }
    this.dirtyRect = [x0, y0, x1, y1];
    this.schedule();
  }

  /** Full repaint (biome change). */
  repaint(): void {
    if (this.map) this.dirtyRect = [0, 0, this.map.width, this.map.height];
    this.schedule();
  }

  setCamera(footprint: { x: number; y: number }[]): void {
    this.footprint = footprint;
    this.schedule();
  }

  setGhosts(points: { x: number; y: number }[]): void {
    this.ghosts = points;
    this.schedule();
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
    this.schedule();
  }

  objectsChanged(): void {
    this.schedule();
  }

  private fit(): { s: number; ox: number; oy: number } {
    const m = this.map as FaultlineMap;
    const s = Math.min(this.canvas.width / m.width, this.canvas.height / m.height);
    return { s, ox: (this.canvas.width - m.width * s) / 2, oy: (this.canvas.height - m.height * s) / 2 };
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.draw();
    });
  }

  private draw(): void {
    const m = this.map;
    const img = this.img;
    if (!m || !img) return;
    if (this.dirtyRect) {
      const [x0, y0, x1, y1] = this.dirtyRect;
      const ax = Math.max(0, x0);
      const ay = Math.max(0, y0);
      const bx = Math.min(m.width, x1);
      const by = Math.min(m.height, y1);
      paintCells(m, img.data, this.overlay, ax, ay, bx, by);
      if (bx > ax && by > ay) this.baseCtx.putImageData(img, 0, 0, ax, ay, bx - ax, by - ay);
      this.dirtyRect = null;
    }
    const ctx = this.ctx;
    const { s, ox, oy } = this.fit();
    ctx.fillStyle = "#0b0e13";
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.base, ox, oy, m.width * s, m.height * s);
    ctx.save();
    ctx.translate(ox, oy);
    drawObjects(ctx, m.objects, s, this.selectedId);
    if (this.footprint.length === 4) {
      ctx.beginPath();
      ctx.strokeStyle = "rgba(255,255,255,0.9)";
      ctx.lineWidth = 1.5;
      this.footprint.forEach((p, i) => {
        const x = Math.max(-2, Math.min(m.width + 2, p.x)) * s;
        const y = Math.max(-2, Math.min(m.height + 2, p.y)) * s;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.stroke();
    }
    for (let i = 0; i < this.ghosts.length; i++) {
      const g = this.ghosts[i];
      ctx.beginPath();
      ctx.fillStyle = i === 0 ? "#ffffff" : "#9fd8ff";
      ctx.arc(g.x * s, g.y * s, 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }
}
