/**
 * Shared client frame-stats ring buffer (FL-034, ADR-0024).
 *
 * Two times are kept apart (ADR-0040 §6). `frame…` is the interval between drawn frames, which is what the player
 * sees. `cpu…` is the main thread's share of it, without the GPU.
 *
 * Pure (DOM/three-free) so unit tests, the `?perf` / `F3` Perf HUD overlay, future ADR-0015
 * quality-tier adaptation, and ADR-0018 telemetry all read the exact same numbers.
 */
import { SIM_VERSION } from "@faultline/sim";

export interface FrameSample {
  /** Total CPU time spent updating & submitting this frame (ms). */
  cpuMs: number;
  /** Time since the drawn frame before, by rAF timestamps (ms); null after a break in drawing. */
  intervalMs: number | null;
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
  frameMeanMs: number;
  frameP50Ms: number;
  frameP90Ms: number;
  frameP95Ms: number;
  frameP99Ms: number;
  ewmaFrameMs: number;
  cpuP50Ms: number;
  cpuP95Ms: number;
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
  /** The shadow level drawn: off, low or high. */
  shadows: string;
}

export interface PerfExportReport extends PerfSummary {
  /** 2: `frame…` became the interval between frames; CPU time moved to `cpu…`. */
  schemaVersion: 2;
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
  private readonly cpuBuf: Float32Array;
  private readonly intervalBuf: Float32Array;
  private readonly simBuf: Float32Array;
  private readonly remeshBuf: Float32Array;
  private writeIdx = 0;
  private count = 0;
  /** The intervals have a ring of their own: not every frame has one. */
  private intervalIdx = 0;
  private intervalCount = 0;

  ewmaFrameMs = 0;
  longTasks = 0;
  drawCalls = 0;
  triangles = 0;
  unitDrawCalls = 0;
  entities = 0;
  backend = "unknown";
  transport = "unknown";
  tier = "high";
  shadows = "unknown";

  constructor(capacity = 300) {
    this.capacity = Math.max(16, capacity);
    this.cpuBuf = new Float32Array(this.capacity);
    this.intervalBuf = new Float32Array(this.capacity);
    this.simBuf = new Float32Array(this.capacity);
    this.remeshBuf = new Float32Array(this.capacity);
  }

  record(s: FrameSample): void {
    const i = this.writeIdx;
    this.cpuBuf[i] = s.cpuMs;
    this.simBuf[i] = s.simStepMs;
    this.remeshBuf[i] = s.remeshMs;
    this.writeIdx = (i + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;

    if (s.intervalMs !== null) {
      this.intervalBuf[this.intervalIdx] = s.intervalMs;
      this.intervalIdx = (this.intervalIdx + 1) % this.capacity;
      if (this.intervalCount < this.capacity) this.intervalCount++;
      this.ewmaFrameMs = this.intervalCount === 1 ? s.intervalMs : this.ewmaFrameMs * 0.9 + s.intervalMs * 0.1;
    }
    if (s.cpuMs > 50 || (s.intervalMs ?? 0) > 50) this.longTasks++;
    this.drawCalls = s.drawCalls;
    this.triangles = s.triangles;
    this.unitDrawCalls = s.unitDrawCalls;
    this.entities = s.entities;
  }

  /** Latest intervals between drawn frames (oldest → newest): what a player sees, GPU time included. */
  recentIntervalMs(limit = this.intervalCount): number[] {
    const n = Math.min(this.intervalCount, limit);
    const out = new Array<number>(n);
    const start = (this.intervalIdx - n + this.capacity) % this.capacity;
    for (let k = 0; k < n; k++) out[k] = this.intervalBuf[(start + k) % this.capacity] as number;
    return out;
  }

  summary(): PerfSummary {
    const n = this.count;
    const cpu = new Array<number>(n);
    const intervals = this.recentIntervalMs();
    const sims = new Array<number>(n);
    const remeshes = new Array<number>(n);
    for (let k = 0; k < n; k++) {
      cpu[k] = this.cpuBuf[k] as number;
      sims[k] = this.simBuf[k] as number;
      remeshes[k] = this.remeshBuf[k] as number;
    }
    const intervalP50 = percentile(intervals, 50);
    const intervalSum = intervals.reduce((a, b) => a + b, 0);
    return {
      samples: n,
      fpsP50: intervalP50 > 0 ? Math.round(1000 / intervalP50) : 0,
      frameMeanMs: round2(intervals.length > 0 ? intervalSum / intervals.length : 0),
      frameP50Ms: round2(intervalP50),
      frameP90Ms: round2(percentile(intervals, 90)),
      frameP95Ms: round2(percentile(intervals, 95)),
      frameP99Ms: round2(percentile(intervals, 99)),
      ewmaFrameMs: round2(this.ewmaFrameMs),
      cpuP50Ms: round2(percentile(cpu, 50)),
      cpuP95Ms: round2(percentile(cpu, 95)),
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
      shadows: this.shadows,
    };
  }

  /** What the local log's `perf` event takes from a summary (ADR-0018). */
  perfEvent() {
    const s = this.summary();
    return {
      fpsP50: s.fpsP50,
      frameMeanMs: s.frameMeanMs,
      frameP90Ms: s.frameP90Ms,
      frameP95Ms: s.frameP95Ms,
      cpuP95Ms: s.cpuP95Ms,
      simTickP95Ms: s.simTickP95Ms,
      remeshP95Ms: s.remeshP95Ms,
      entities: s.entities,
      longTasks: s.longTasks,
      shadows: s.shadows,
    };
  }

  exportReport(): PerfExportReport {
    return {
      schemaVersion: 2,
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
