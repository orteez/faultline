/**
 * Shared client frame-stats ring buffer (FL-034, ADR-0024).
 *
 * Pure (DOM/three-free) so unit tests, the `?perf` / `F3` Perf HUD overlay, future ADR-0015
 * quality-tier adaptation, and ADR-0018 telemetry all read the exact same numbers.
 */
import { SIM_VERSION } from "@faultline/sim";

export interface FrameSample {
  /** Total CPU time spent updating & submitting this frame (ms). */
  frameMs: number;
  /** Wall-clock delta since previous rAF (ms). */
  intervalMs: number;
  /** Latest worker sim tick duration (ms). */
  simStepMs: number;
  /** Dirty terrain chunk remesh duration on this frame (ms). */
  remeshMs: number;
  drawCalls: number;
  triangles: number;
  unitDrawCalls: number;
  entities: number;
}

export interface PerfSummary {
  samples: number;
  fpsP50: number;
  frameP50Ms: number;
  frameP95Ms: number;
  frameP99Ms: number;
  ewmaFrameMs: number;
  simTickP50Ms: number;
  simTickP95Ms: number;
  remeshP95Ms: number;
  longTasks: number;
  drawCalls: number;
  triangles: number;
  unitDrawCalls: number;
  entities: number;
  backend: string;
  transport: string;
  tier: string;
}

export interface PerfExportReport extends PerfSummary {
  schemaVersion: 1;
  simVersion: number;
  exportedAt: string;
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

export class FrameStats {
  readonly capacity: number;
  readonly frameHistory: Float32Array;
  private readonly intervalBuf: Float32Array;
  private readonly simBuf: Float32Array;
  private readonly remeshBuf: Float32Array;
  private writeIdx = 0;
  private count = 0;

  ewmaFrameMs = 0;
  longTasks = 0;
  drawCalls = 0;
  triangles = 0;
  unitDrawCalls = 0;
  entities = 0;
  backend = "unknown";
  transport = "unknown";
  tier = "high";

  constructor(capacity = 300) {
    this.capacity = Math.max(16, capacity);
    this.frameHistory = new Float32Array(this.capacity);
    this.intervalBuf = new Float32Array(this.capacity);
    this.simBuf = new Float32Array(this.capacity);
    this.remeshBuf = new Float32Array(this.capacity);
  }

  record(s: FrameSample): void {
    const i = this.writeIdx;
    this.frameHistory[i] = s.frameMs;
    this.intervalBuf[i] = s.intervalMs;
    this.simBuf[i] = s.simStepMs;
    this.remeshBuf[i] = s.remeshMs;
    this.writeIdx = (i + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;

    this.ewmaFrameMs = this.count === 1 ? s.frameMs : this.ewmaFrameMs * 0.9 + s.frameMs * 0.1;
    if (s.frameMs > 50 || s.intervalMs > 50) this.longTasks++;
    this.drawCalls = s.drawCalls;
    this.triangles = s.triangles;
    this.unitDrawCalls = s.unitDrawCalls;
    this.entities = s.entities;
  }

  /** Ordered frame-time history (oldest → newest) for sparkline rendering. */
  recentFrameMs(limit = this.count): number[] {
    const n = Math.min(this.count, limit);
    const out = new Array<number>(n);
    const start = (this.writeIdx - n + this.capacity) % this.capacity;
    for (let k = 0; k < n; k++) out[k] = this.frameHistory[(start + k) % this.capacity] as number;
    return out;
  }

  /** Latest frame-to-frame times (oldest → newest): what a player sees, GPU time included. */
  recentIntervalMs(limit: number): number[] {
    const n = Math.min(this.count, limit);
    const out = new Array<number>(n);
    const start = (this.writeIdx - n + this.capacity) % this.capacity;
    for (let k = 0; k < n; k++) out[k] = this.intervalBuf[(start + k) % this.capacity] as number;
    return out;
  }

  summary(): PerfSummary {
    const n = this.count;
    const frames = new Array<number>(n);
    const intervals = new Array<number>(n);
    const sims = new Array<number>(n);
    const remeshes = new Array<number>(n);
    for (let k = 0; k < n; k++) {
      frames[k] = this.frameHistory[k] as number;
      intervals[k] = this.intervalBuf[k] as number;
      sims[k] = this.simBuf[k] as number;
      remeshes[k] = this.remeshBuf[k] as number;
    }
    const intervalP50 = percentile(intervals, 50);
    return {
      samples: n,
      fpsP50: intervalP50 > 0 ? Math.round(1000 / intervalP50) : 0,
      frameP50Ms: round2(percentile(frames, 50)),
      frameP95Ms: round2(percentile(frames, 95)),
      frameP99Ms: round2(percentile(frames, 99)),
      ewmaFrameMs: round2(this.ewmaFrameMs),
      simTickP50Ms: round2(percentile(sims, 50)),
      simTickP95Ms: round2(percentile(sims, 95)),
      remeshP95Ms: round2(percentile(remeshes, 95)),
      longTasks: this.longTasks,
      drawCalls: this.drawCalls,
      triangles: this.triangles,
      unitDrawCalls: this.unitDrawCalls,
      entities: this.entities,
      backend: this.backend,
      transport: this.transport,
      tier: this.tier,
    };
  }

  exportReport(): PerfExportReport {
    return {
      schemaVersion: 1,
      simVersion: SIM_VERSION,
      exportedAt: new Date().toISOString(),
      ...this.summary(),
    };
  }

  exportJson(): string {
    return JSON.stringify(this.exportReport(), null, 2);
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
