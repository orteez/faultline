import { describe, expect, it } from "vitest";
import { FrameClock } from "../src/perf/frame-clock.ts";
import { FrameStats } from "../src/perf/frame-stats.ts";
import { perfText, qualityText } from "../src/perf/perf-hud.ts";
import { Quality } from "../src/render/quality.ts";

describe("FL-034 FrameStats (ring buffer, percentiles, JSON export)", () => {
  it("tracks p50/p95/p99, EWMA, long tasks, and ring-buffer wraparound", () => {
    const stats = new FrameStats(20);
    stats.backend = "WebGPU";
    stats.transport = "SharedArrayBuffer";

    // Push 30 samples (> capacity 20) so the ring buffer wraps cleanly.
    for (let i = 1; i <= 30; i++) {
      stats.record({
        cpuMs: i === 30 ? 55 : 4 + (i % 10),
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
    expect(s.frameP95Ms).toBe(16.67);
    expect(s.cpuP95Ms).toBeGreaterThanOrEqual(s.cpuP50Ms);
    expect(s.longTasks).toBe(1);
    expect(s.drawCalls).toBe(12);
    expect(s.triangles).toBe(18500);
    expect(s.entities).toBe(300);
    expect(s.backend).toBe("WebGPU");
    expect(s.transport).toBe("SharedArrayBuffer");

    const report = JSON.parse(stats.exportJson()) as {
      schemaVersion: number;
      frameP95Ms: number;
      simTickP95Ms: number;
    };
    expect(report.schemaVersion).toBe(2);
    expect(report.frameP95Ms).toBe(s.frameP95Ms);
    expect(report.simTickP95Ms).toBe(s.simTickP95Ms);
  });
});

/** A frame that took the CPU 4 ms. */
const frame = (stats: FrameStats, intervalMs: number | null) =>
  stats.record({
    cpuMs: 4,
    intervalMs,
    simStepMs: 1,
    remeshMs: 0,
    drawCalls: 1,
    triangles: 1,
    unitDrawCalls: 1,
    entities: 1,
  });

describe("ADR-0040 §6 honest numbers", () => {
  it("reports the intervals between frames, with CPU time beside them", () => {
    const stats = new FrameStats(100);
    for (let i = 0; i < 100; i++) frame(stats, i < 80 ? 20 : i < 90 ? 40 : 50);
    const s = stats.summary();
    expect([s.frameMeanMs, s.frameP50Ms, s.frameP90Ms, s.frameP95Ms, s.fpsP50]).toEqual([25, 20, 40, 50, 50]);
    expect([s.cpuP50Ms, s.cpuP95Ms]).toEqual([4, 4]);
  });

  it("leaves a frame without an interval out of the intervals, and keeps its CPU time", () => {
    const stats = new FrameStats(16);
    for (let i = 0; i < 30; i++) frame(stats, i % 2 === 0 ? 20 : null);
    expect(stats.recentIntervalMs()).toEqual(new Array(15).fill(20));
    expect(stats.summary()).toMatchObject({ samples: 16, frameMeanMs: 20, ewmaFrameMs: 20, cpuP50Ms: 4, longTasks: 0 });
  });

  it("gives the log's perf event the intervals, the CPU time and the shadow level", () => {
    const stats = new FrameStats(16);
    stats.shadows = "low";
    frame(stats, 30);
    expect(stats.perfEvent()).toMatchObject({
      frameMeanMs: 30,
      frameP90Ms: 30,
      frameP95Ms: 30,
      cpuP95Ms: 4,
      shadows: "low",
    });
  });

  it("shows both in the panel", () => {
    const stats = new FrameStats(16);
    frame(stats, 33.3);
    const text = perfText(stats.summary());
    expect(text).toContain("frame     mean 33.3  p90 33.3\n          p95 33.3 ms");
    expect(text).toContain("cpu       p50 4.0  p95 4.0 ms");
  });
});

describe("FrameClock", () => {
  it("gives the time between drawn frames", () => {
    const clock = new FrameClock();
    expect(clock.frame(undefined)).toBeNull();
    expect(clock.frame(1000)).toBeNull();
    expect(clock.frame(1016)).toBe(16);
    expect(clock.frame(1049)).toBe(33);
    expect(clock.frame(1049)).toBeNull();
  });

  it("gives none for the frame after a break, however long", () => {
    const clock = new FrameClock();
    clock.frame(1000);
    clock.reset();
    expect(clock.frame(61_000)).toBeNull();
    expect(clock.frame(61_016)).toBe(16);
  });
});

describe("the panel's quality lines (ADR-0040 §6)", () => {
  it("say what is drawn and on what GPU, and the export never holds the GPU's name", () => {
    const quality = new Quality({ name: "amd rdna-2", fallback: false }, "auto", "auto");
    expect(qualityText({ drawn: quality.drawn(1.5), gpu: "amd rdna-2" })).toBe(
      "quality   auto · med (rung 1 of 4)\n          ratio 1.5 of 1.5 · shadows 1024\n          ground lite\ngpu       amd rdna-2",
    );
    quality.set("low", "auto");
    expect(qualityText({ drawn: quality.drawn(2), gpu: "" })).toBe(
      "quality   fixed · low (rung 4 of 4)\n          ratio 1 of 2 · shadows off\n          ground lite\ngpu       not told",
    );
    const stats = new FrameStats(16);
    frame(stats, 16.7);
    expect(stats.exportJson()).not.toContain("rdna");
  });
});
