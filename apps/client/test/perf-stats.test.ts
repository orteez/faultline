import { describe, expect, it } from "vitest";
import { FrameStats } from "../src/perf/frame-stats.ts";

describe("FL-034 FrameStats (ring buffer, percentiles, JSON export)", () => {
  it("tracks p50/p95/p99, EWMA, long tasks, and ring-buffer wraparound", () => {
    const stats = new FrameStats(20);
    stats.backend = "WebGPU";
    stats.transport = "SharedArrayBuffer";

    // Push 30 samples (> capacity 20) so the ring buffer wraps cleanly.
    for (let i = 1; i <= 30; i++) {
      stats.record({
        frameMs: i === 30 ? 55 : 4 + (i % 10),
        intervalMs: 16.67,
        simStepMs: 0.8 + (i % 4) * 0.2,
        remeshMs: i % 5 === 0 ? 1.4 : 0,
        drawCalls: 12,
        triangles: 18500,
        unitDrawCalls: 3,
        entities: 300,
      });
    }

    const s = stats.summary();
    expect(s.samples).toBe(20);
    expect(s.fpsP50).toBe(60);
    expect(s.frameP95Ms).toBeGreaterThanOrEqual(s.frameP50Ms);
    expect(s.frameP99Ms).toBe(55);
    expect(s.longTasks).toBe(1);
    expect(s.drawCalls).toBe(12);
    expect(s.triangles).toBe(18500);
    expect(s.entities).toBe(300);
    expect(s.backend).toBe("WebGPU");
    expect(s.transport).toBe("SharedArrayBuffer");

    // Recent frame history is ordered oldest → newest.
    const hist = stats.recentFrameMs(5);
    expect(hist.length).toBe(5);
    expect(hist[hist.length - 1]).toBe(55);

    const report = JSON.parse(stats.exportJson()) as {
      schemaVersion: number;
      frameP95Ms: number;
      simTickP95Ms: number;
    };
    expect(report.schemaVersion).toBe(1);
    expect(report.frameP95Ms).toBe(s.frameP95Ms);
    expect(report.simTickP95Ms).toBe(s.simTickP95Ms);
  });
});
