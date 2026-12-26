/**
 * Toggleable Perf HUD overlay (FL-034, ADR-0024).
 *
 * Shown automatically when `?perf` is in the URL or toggled at any time with `F3`.
 * Displays a sparkline of the intervals between frames, live percentiles with CPU time beside them, a reduced-motion
 * toggle (FL-036), and one-click JSON export buttons for perf and opt-in telemetry (FL-038).
 */
import type { Drawn } from "../render/quality.ts";
import { SHADOW_MAP_SIZE } from "../render/shadow-quality.ts";
import type { FrameStats, PerfSummary } from "./frame-stats.ts";

export interface PerfHudOptions {
  stats: FrameStats;
  initialVisible: boolean;
  getReducedMotion: () => boolean;
  setReducedMotion: (enabled: boolean) => void;
  exportTelemetryJson?: () => string;
  /** What is drawn now, and the GPU. Shown only: the GPU's name goes into no export. */
  quality?: () => QualityReadout;
}

export interface QualityReadout {
  drawn: Drawn;
  gpu: string;
}

const SPARK_W = 196;
const SPARK_H = 38;
const BUDGET_MS = 16.7;
/** ADR-0015's "over budget". Intervals at 60 Hz sit a little to both sides of 16.7. */
const OVER_BUDGET_MS = 18;
const MAX_GRAPH_MS = 33.4;

const ratio = (n: number): number => Math.round(n * 100) / 100;

/** The panel's lines about the quality drawn (ADR-0040 §6). */
export function qualityText({ drawn: d, gpu }: QualityReadout): string {
  const shadows = d.shadows === "off" ? "off" : SHADOW_MAP_SIZE[d.shadows];
  return (
    `quality   ${d.setting === "auto" ? "auto" : "fixed"} · ${d.tier} (rung ${d.rung} of 4)\n` +
    `          ratio ${ratio(d.ratio)} of ${ratio(d.screenRatio)} · shadows ${shadows}\n` +
    `          ground ${d.ground}\n` +
    `gpu       ${gpu || "not told"}`
  );
}

/** The panel's text. */
export function perfText(s: PerfSummary): string {
  return (
    `FPS p50   ${s.fpsP50}\n` +
    `frame     mean ${s.frameMeanMs.toFixed(1)}  p90 ${s.frameP90Ms.toFixed(1)}\n` +
    `          p95 ${s.frameP95Ms.toFixed(1)} ms\n` +
    `cpu       p50 ${s.cpuP50Ms.toFixed(1)}  p95 ${s.cpuP95Ms.toFixed(1)} ms\n` +
    `sim tick  p50 ${s.simTickP50Ms.toFixed(2)}  p95 ${s.simTickP95Ms.toFixed(2)} ms\n` +
    `remesh    p95 ${s.remeshP95Ms.toFixed(2)} ms\n` +
    `draws     ${s.drawCalls} (units ${s.unitDrawCalls})  tris ${s.triangles}\n` +
    `entities  ${s.entities}  long>50ms ${s.longTasks}\n` +
    `mode      ${s.backend} · ${s.transport}`
  );
}

export class PerfHud {
  private readonly stats: FrameStats;
  private readonly quality: (() => QualityReadout) | undefined;
  private readonly root: HTMLElement;
  private readonly pre: HTMLPreElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private visible: boolean;
  private lastDrawMs = 0;

  constructor(opts: PerfHudOptions) {
    this.stats = opts.stats;
    this.quality = opts.quality;
    this.visible = opts.initialVisible;

    const root = document.createElement("aside");
    root.id = "perf-hud";
    Object.assign(root.style, {
      position: "fixed",
      top: "8px",
      right: "8px",
      zIndex: "25",
      width: "216px",
      padding: "8px 10px",
      borderRadius: "8px",
      background: "rgb(10 14 22 / 84%)",
      border: "1px solid rgb(76 98 138 / 55%)",
      color: "#e8eef7",
      font: "11px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace",
      display: this.visible ? "flex" : "none",
      flexDirection: "column",
      gap: "6px",
      userSelect: "none",
    });

    const header = document.createElement("div");
    Object.assign(header.style, { display: "flex", justifyContent: "space-between", fontWeight: "700" });
    header.innerHTML = '<span>PERF HUD (F3)</span><span style="color:#9aa6c4">60 fps = 16.7 ms</span>';
    root.appendChild(header);

    const canvas = document.createElement("canvas");
    canvas.width = SPARK_W;
    canvas.height = SPARK_H;
    Object.assign(canvas.style, {
      width: `${SPARK_W}px`,
      height: `${SPARK_H}px`,
      borderRadius: "4px",
      background: "#0b101b",
    });
    root.appendChild(canvas);

    const pre = document.createElement("pre");
    Object.assign(pre.style, { margin: "0", whiteSpace: "pre-wrap" });
    root.appendChild(pre);

    // Reduced motion toggle (FL-036 accessibility).
    const label = document.createElement("label");
    Object.assign(label.style, { display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" });
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = opts.getReducedMotion();
    checkbox.addEventListener("change", () => opts.setReducedMotion(checkbox.checked));
    label.append(checkbox, document.createTextNode("Reduced motion (no nudge)"));
    root.appendChild(label);

    const actions = document.createElement("div");
    Object.assign(actions.style, { display: "flex", gap: "6px" });

    const btnPerf = makeButton("Export Perf");
    btnPerf.addEventListener("click", () => downloadJson("faultline-perf.json", this.stats.exportJson()));
    actions.appendChild(btnPerf);

    if (opts.exportTelemetryJson) {
      const getTelem = opts.exportTelemetryJson;
      const btnTelem = makeButton("Export Log");
      btnTelem.addEventListener("click", () => downloadJson("faultline-telemetry.json", getTelem()));
      actions.appendChild(btnTelem);
    }
    root.appendChild(actions);

    document.body.appendChild(root);
    this.root = root;
    this.pre = pre;
    this.ctx = canvas.getContext("2d");

    window.addEventListener("keydown", (e) => {
      if (e.code === "F3") {
        e.preventDefault();
        this.toggle();
      }
    });
  }

  get isVisible(): boolean {
    return this.visible;
  }

  toggle(force?: boolean): void {
    this.visible = force ?? !this.visible;
    this.root.style.display = this.visible ? "flex" : "none";
  }

  /** Throttled UI repaint (~10 Hz per EXPERIENCE §7). */
  render(nowMs: number): void {
    if (!this.visible || nowMs - this.lastDrawMs < 100) return;
    this.lastDrawMs = nowMs;
    const quality = this.quality ? `\n${qualityText(this.quality())}` : "";
    this.pre.textContent = perfText(this.stats.summary()) + quality;
    this.drawSparkline();
  }

  private drawSparkline(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, SPARK_W, SPARK_H);

    // 16.7 ms (60 fps) budget guide line.
    const budgetY = SPARK_H - (BUDGET_MS / MAX_GRAPH_MS) * SPARK_H;
    ctx.strokeStyle = "rgba(61, 220, 132, 0.45)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, budgetY);
    ctx.lineTo(SPARK_W, budgetY);
    ctx.stroke();

    const samples = this.stats.recentIntervalMs(SPARK_W);
    const n = samples.length;
    if (n === 0) return;
    const xOffset = SPARK_W - n;
    for (let i = 0; i < n; i++) {
      const ms = samples[i] as number;
      const h = Math.min(SPARK_H, Math.max(1, (ms / MAX_GRAPH_MS) * SPARK_H));
      ctx.fillStyle = ms <= OVER_BUDGET_MS ? "#3ddc84" : ms <= 25 ? "#ffd166" : "#ff4d4d";
      ctx.fillRect(xOffset + i, SPARK_H - h, 1, h);
    }
  }

  dispose(): void {
    this.root.remove();
  }
}

function makeButton(text: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  Object.assign(b.style, {
    flex: "1",
    padding: "4px 6px",
    borderRadius: "4px",
    border: "1px solid #3d5178",
    background: "#1c263b",
    color: "#e8eef7",
    font: "inherit",
    cursor: "pointer",
  });
  return b;
}

function downloadJson(filename: string, content: string): void {
  const blob = new Blob([content], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
