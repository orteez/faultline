import { VFX } from "@faultline/art-tokens";
import { DISASTERS, type DisasterDef } from "@faultline/content";
import type { MatchStatePayload } from "@faultline/sim";
import { PerspectiveCamera, Scene } from "three/webgpu";
import { describe, expect, it, vi } from "vitest";
import {
  attenuateDisasterRumble,
  DISASTER_RUMBLE_MAX,
  DISASTER_VFX_CAPACITY,
  DisasterVfx,
  type DisasterVfxScene,
  DisasterVfxSim,
  disasterVfxProfile,
  StreakKind,
} from "../src/render/disaster-vfx.ts";
import { type DisasterGrid, DisasterTracker, disasterZone } from "../src/render/disaster-zone.ts";
import { CELL_SIZE } from "../src/terrain-mesh.ts";

function seeded(seed = 20261226): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const SIZE = 64;

function makeGrid(defaultHeight = 4): DisasterGrid {
  const heights = new Uint8Array(SIZE * SIZE).fill(defaultHeight);
  return {
    width: SIZE,
    height: SIZE,
    heights,
    terrain: new Uint8Array(SIZE * SIZE),
    flags: new Uint8Array(SIZE * SIZE),
  };
}

function getDef(id: string): DisasterDef {
  const found = DISASTERS.find((d) => d.id === id);
  if (!found) throw new Error(`Missing disaster def: ${id}`);
  return found;
}

function makeScene(
  id: string,
  stage: "warning" | "struck" | "lasting" | "over",
  overrides: Partial<DisasterVfxScene> = {},
  grid = makeGrid(1),
): DisasterVfxScene {
  const def = DISASTERS.find((d) => d.id === id) ?? getDef("earthquake");
  const at = overrides.at ?? { cx: 24, cy: 24, cx2: 40, cy2: 24 };
  const zone = overrides.zone ?? disasterZone(def, at, grid, []);
  return {
    id,
    stage,
    key: `${id}:1000`,
    seconds: stage === "warning" ? 3 : stage === "over" ? 0 : 15,
    progressPct: stage === "warning" ? 80 : 50,
    zone,
    moving: true,
    at,
    ...overrides,
  };
}

const flatGround = () => 2;

describe("disasterVfxProfile coverage for all 5 DISASTERS + fallback", () => {
  it("resolves distinct art-token profiles for every disaster in DISASTERS plus unknown fallback", () => {
    const ids = DISASTERS.map((d) => d.id);
    expect(ids).toEqual(expect.arrayContaining(["earthquake", "sandstorm", "meteor_shower", "flash_flood", "volcano"]));
    expect(DISASTERS).toHaveLength(5);

    for (const def of DISASTERS) {
      const profile = disasterVfxProfile(def.id);
      expect(profile.id).toBe(def.id);
      expect(profile.maxAlpha).toBeGreaterThan(0);
      expect(profile.maxAlpha).toBeLessThanOrEqual(VFX.maxAlphaOverUnits);
      expect(profile.warningRate).toBeGreaterThan(0);
      expect(profile.activeRate).toBeGreaterThan(profile.warningRate);

      for (const rgb of [profile.primary, profile.secondary, profile.accent, profile.plume]) {
        expect(rgb).toHaveLength(3);
        expect(rgb[0] + rgb[1] + rgb[2]).toBeGreaterThan(0);
      }
    }

    // Seismic vs non-seismic rumble configuration.
    const quake = disasterVfxProfile("earthquake");
    const volcano = disasterVfxProfile("volcano");
    const meteor = disasterVfxProfile("meteor_shower");
    const sand = disasterVfxProfile("sandstorm");
    const flood = disasterVfxProfile("flash_flood");

    expect(quake.rumbleIntensity).toBeGreaterThan(volcano.rumbleIntensity);
    expect(quake.rumbleIntervalS).toBeGreaterThan(0);
    expect(volcano.rumbleIntensity).toBeGreaterThan(0);
    expect(volcano.rumbleIntervalS).toBeGreaterThan(quake.rumbleIntervalS);
    expect(meteor.rumbleIntensity).toBeGreaterThan(0);
    expect(sand.rumbleIntensity).toBe(0);
    expect(flood.rumbleIntensity).toBe(0);
    expect(Math.hypot(sand.windX, sand.windZ)).toBeGreaterThan(25);

    // Unknown fallback profile is safe, readable, and non-throwing.
    const unknown = disasterVfxProfile("magnetic_anomaly");
    expect(unknown.id).toBe("magnetic_anomaly");
    expect(unknown.maxAlpha).toBeLessThanOrEqual(VFX.maxAlphaOverUnits);
    const sim = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded() });
    const fallbackScene = makeScene("magnetic_anomaly", "lasting");
    sim.update(fallbackScene, flatGround, 0.1, { focusX: 50, focusZ: 50 });
    expect(sim.liveCount).toBeGreaterThan(0);
  });
});

describe("DisasterVfxSim warning vs active emission, idle cleanup, pause, and reset", () => {
  it("Stays zero-cost when idle, emits subtle warning cues, ramps up strongly when active, and decays back to 0", () => {
    const sim = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(11) });

    // Idle produces 0 instances.
    for (let i = 0; i < 10; i++) {
      sim.update(null, flatGround, 0.05, { focusX: 64, focusZ: 64 });
    }
    expect(sim.liveCount).toBe(0);
    expect(sim.isIdle).toBe(true);

    // Late warning phase: gentle anticipation cues, zero camera rumble.
    let warnRumbles = 0;
    const warnScene = makeScene("earthquake", "warning", { seconds: 3, progressPct: 82 });
    for (let i = 0; i < 20; i++) {
      sim.update(warnScene, flatGround, 0.05, {
        focusX: 64,
        focusZ: 48,
        onRumble: () => {
          warnRumbles++;
        },
      });
    }
    const warningPeak = sim.liveCount;
    expect(warningPeak).toBeGreaterThan(0);
    expect(warnRumbles).toBe(0);

    // Active phase over the same 1.0 s window produces dramatically higher density + seismic rumbles.
    const activeSim = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(11) });
    let activeRumbles = 0;
    const activeScene = makeScene("earthquake", "lasting", { seconds: 3, progressPct: 30 });
    for (let i = 0; i < 20; i++) {
      activeSim.update(activeScene, flatGround, 0.05, {
        focusX: 64,
        focusZ: 48,
        onRumble: () => {
          activeRumbles++;
        },
      });
    }
    expect(activeSim.liveCount).toBeGreaterThan(warningPeak * 3);
    expect(activeRumbles).toBeGreaterThanOrEqual(2);

    // Once the disaster ends (`null`), residual particles decay naturally to 0.
    for (let i = 0; i < 60; i++) {
      activeSim.update(null, flatGround, 0.05, { focusX: 64, focusZ: 48 });
    }
    expect(activeSim.liveCount).toBe(0);
    expect(activeSim.isIdle).toBe(true);
  });

  it("freezes motion when the match is paused (moving: false) and clears immediately on reset()", () => {
    const sim = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(42) });
    const active = makeScene("volcano", "lasting");
    sim.update(active, flatGround, 0.05, { focusX: 64, focusZ: 48 });
    expect(sim.liveCount).toBeGreaterThan(0);

    const beforeCount = sim.liveCount;
    const beforeShimmerY = sim.shimmers.y[0];
    let rumblesWhilePaused = 0;
    for (let i = 0; i < 15; i++) {
      sim.update({ ...active, moving: false }, flatGround, 0.05, {
        focusX: 64,
        focusZ: 48,
        onRumble: () => {
          rumblesWhilePaused++;
        },
      });
    }
    expect(sim.liveCount).toBe(beforeCount);
    expect(sim.shimmers.y[0]).toBe(beforeShimmerY);
    expect(rumblesWhilePaused).toBe(0);

    sim.reset();
    expect(sim.liveCount).toBe(0);
    expect(sim.rumbleCount).toBe(0);
    expect(sim.impactCount).toBe(0);
  });
});

describe("Bespoke per-disaster atmosphere behaviours", () => {
  it("meteor_shower streaks fiery bolts down to ground contact, detonates flash rings/debris, and swirls crystal core shimmers", () => {
    const sim = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(99) });
    const at = { cx: 30, cy: 32, cx2: 30, cy2: 32 };
    const meteorScene = makeScene("meteor_shower", "struck", { at, seconds: 20 });

    const rumbles: Array<{ intensity: number; x: number; z: number }> = [];
    // Frame 1 spawns high-altitude falling meteor bolts (`StreakKind.MeteorBolt`) + core crystal shimmers.
    sim.update(meteorScene, () => 4, 0.04, {
      focusX: 61,
      focusZ: 65,
      onRumble: (intensity, x, z) => rumbles.push({ intensity, x, z }),
    });

    let activeBolts = 0;
    for (let i = 0; i < sim.streaks.count; i++) {
      if (sim.streaks.kind[i] === StreakKind.MeteorBolt) {
        activeBolts++;
        expect(sim.streaks.y[i]).toBeGreaterThan(20);
        expect(sim.streaks.vy[i]).toBeLessThan(-40);
      }
    }
    expect(activeBolts).toBeGreaterThan(0);

    // Step through bolt descent until ground contact at y = 4.
    for (let i = 0; i < 16; i++) {
      sim.update(
        // After the first second (`struck`), `DisasterTracker` reports `stage: "over"` with `seconds > 0` for 19 s.
        { ...meteorScene, stage: "over", seconds: 19 },
        () => 4,
        0.04,
        {
          focusX: 61,
          focusZ: 65,
          onRumble: (intensity, x, z) => rumbles.push({ intensity, x, z }),
        },
      );
    }

    expect(sim.impactCount).toBeGreaterThan(0);
    expect(sim.rings.count).toBeGreaterThan(0);
    expect(sim.plumes.count).toBeGreaterThan(0);
    expect(sim.shimmers.count).toBeGreaterThan(0);
    expect(rumbles.length).toBeGreaterThan(0);

    // Crystal core shimmers cluster around `(at.cx + 0.5) * CELL_SIZE, (at.cy + 0.5) * CELL_SIZE`.
    const coreX = (at.cx + 0.5) * CELL_SIZE;
    const coreZ = (at.cy + 0.5) * CELL_SIZE;
    let nearCore = 0;
    for (let i = 0; i < sim.shimmers.count; i++) {
      const d = Math.hypot((sim.shimmers.x[i] as number) - coreX, (sim.shimmers.z[i] as number) - coreZ);
      if (d <= 4.5) nearCore++;
    }
    expect(nearCore).toBeGreaterThan(0);
  });

  it("earthquake and volcano fire periodic seismic micro-rumbles while sandstorm and flash_flood stay rumble-free", () => {
    const stepForTwoSeconds = (id: string) => {
      const sim = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(7) });
      const rumbles: number[] = [];
      const scene = makeScene(id, "lasting");
      for (let i = 0; i < 40; i++) {
        sim.update(scene, flatGround, 0.05, {
          focusX: 64,
          focusZ: 48,
          onRumble: (amp) => rumbles.push(amp),
        });
      }
      return { sim, rumbles };
    };

    const quake = stepForTwoSeconds("earthquake");
    const volcano = stepForTwoSeconds("volcano");
    const sandstorm = stepForTwoSeconds("sandstorm");
    const flood = stepForTwoSeconds("flash_flood");

    // Earthquake rumbles more frequently and stronger than Volcano (~0.42 s vs ~0.85 s + onset).
    expect(quake.rumbles.length).toBeGreaterThanOrEqual(4);
    expect(volcano.rumbles.length).toBeGreaterThanOrEqual(2);
    expect(quake.rumbles.length).toBeGreaterThan(volcano.rumbles.length);
    expect(Math.max(...quake.rumbles)).toBeGreaterThan(Math.max(...volcano.rumbles));

    expect(sandstorm.rumbles).toHaveLength(0);
    expect(flood.rumbles).toHaveLength(0);

    // Sandstorm spawns wind-stretched horizontal streaks even though `zone.global === true` and `zone.hit` is empty.
    expect(sandstorm.sim.streaks.count).toBeGreaterThan(15);
    expect(sandstorm.sim.streaks.stretch[0]).toBeGreaterThan(4);
  });

  it("flash_flood targets zone.low cells when present and falls back to zone.hit when no low ground exists", () => {
    // Half the map is low ground (x < 20, height 1), half is high plateau (x >= 20, height 5).
    const halfLowGrid = makeGrid(5);
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < 20; x++) halfLowGrid.heights[y * SIZE + x] = 1;
    }
    const at = { cx: 20, cy: 24, cx2: 20, cy2: 24 };
    const lowZone = disasterZone(getDef("flash_flood"), at, halfLowGrid, []);
    expect(lowZone.low.length).toBeGreaterThan(20);
    expect(lowZone.low.length).toBeLessThan(lowZone.hit.length);

    const simLow = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(123) });
    const sceneLow = makeScene("flash_flood", "lasting", { at, zone: lowZone }, halfLowGrid);
    simLow.update(sceneLow, flatGround, 0.05, { focusX: 40, focusZ: 48 });
    expect(simLow.rings.count).toBeGreaterThan(0);
    expect(simLow.plumes.count).toBeGreaterThan(0);
    // All flood ripples spawn on `zone.low` (x < 20 * CELL_SIZE = 40 m).
    for (let i = 0; i < simLow.rings.count; i++) {
      expect(simLow.rings.x[i]).toBeLessThan(20 * CELL_SIZE);
    }

    // High plateau everywhere -> `zone.low` is empty, falls back cleanly to `zone.hit`.
    const highGrid = makeGrid(6);
    const highZone = disasterZone(getDef("flash_flood"), at, highGrid, []);
    expect(highZone.low.length).toBe(0);
    expect(highZone.hit.length).toBeGreaterThan(100);

    const simFallback = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(123) });
    const sceneFallback = makeScene("flash_flood", "lasting", { at, zone: highZone }, highGrid);
    simFallback.update(sceneFallback, flatGround, 0.05, { focusX: 40, focusZ: 48 });
    expect(simFallback.rings.count).toBeGreaterThan(0);
    expect(simFallback.plumes.count).toBeGreaterThan(0);
  });
});

describe("reducedMotion, rumble attenuation, and VFX.maxAlphaOverUnits readability cap", () => {
  it("disables all rumbles, slows velocity, and cuts emission density under reducedMotion while staying visible", () => {
    for (const id of ["earthquake", "volcano", "meteor_shower", "sandstorm"] as const) {
      const fullSim = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(55) });
      const reducedSim = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(55) });
      let fullRumbles = 0;
      let reducedRumbles = 0;

      const stage = id === "meteor_shower" ? "struck" : "lasting";
      const scene = makeScene(id, stage, { seconds: 15 });
      for (let i = 0; i < 24; i++) {
        fullSim.update(scene, flatGround, 0.05, {
          focusX: 64,
          focusZ: 48,
          reducedMotion: false,
          onRumble: () => {
            fullRumbles++;
          },
        });
        reducedSim.update(scene, flatGround, 0.05, {
          focusX: 64,
          focusZ: 48,
          reducedMotion: true,
          onRumble: () => {
            reducedRumbles++;
          },
        });
      }

      expect(reducedRumbles, `${id} reducedMotion rumbles`).toBe(0);
      expect(reducedSim.rumbleCount).toBe(0);
      if (id !== "sandstorm") expect(fullRumbles).toBeGreaterThan(0);
      expect(reducedSim.liveCount).toBeGreaterThan(0);
      expect(reducedSim.liveCount).toBeLessThan(fullSim.liveCount);
    }

    // Sandstorm horizontal streak velocity is slower under reducedMotion.
    const fullStorm = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(88) });
    const calmStorm = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(88) });
    const stormScene = makeScene("sandstorm", "lasting");
    fullStorm.update(stormScene, flatGround, 0.05, { focusX: 64, focusZ: 64, reducedMotion: false });
    calmStorm.update(stormScene, flatGround, 0.05, { focusX: 64, focusZ: 64, reducedMotion: true });
    const fullSpeed = Math.hypot(fullStorm.streaks.vx[0] as number, fullStorm.streaks.vz[0] as number);
    const calmSpeed = Math.hypot(calmStorm.streaks.vx[0] as number, calmStorm.streaks.vz[0] as number);
    expect(calmSpeed).toBeLessThan(fullSpeed * 0.75);

    // Distance attenuation & clamping helper.
    expect(attenuateDisasterRumble(0.45, 50, 50, 50, 50, 95, false)).toBeCloseTo(0.45, 5);
    expect(attenuateDisasterRumble(5.0, 50, 50, 50, 50, 95, false)).toBe(DISASTER_RUMBLE_MAX);
    expect(attenuateDisasterRumble(0.45, 50, 50, 120, 50, 95, false)).toBeLessThan(0.45);
    expect(attenuateDisasterRumble(0.45, 50, 50, 500, 500, 95, false)).toBe(0);
    expect(attenuateDisasterRumble(0.45, 50, 50, 50, 50, 95, true)).toBe(0);
  });

  it("never exceeds VFX.maxAlphaOverUnits or pool capacities under heavy multi-disaster saturation", () => {
    const sim = new DisasterVfxSim({ width: SIZE, height: SIZE, rand: seeded(314) });

    for (const def of DISASTERS) {
      const scene = makeScene(def.id, def.id === "meteor_shower" ? "struck" : "lasting", {
        key: `${def.id}:${def.warningTicks}`,
      });
      for (let step = 0; step < 30; step++) {
        sim.update(scene, flatGround, 0.05, { focusX: 64, focusZ: 48 });
      }

      expect(sim.rings.count).toBeLessThanOrEqual(DISASTER_VFX_CAPACITY.rings);
      expect(sim.streaks.count).toBeLessThanOrEqual(DISASTER_VFX_CAPACITY.streaks);
      expect(sim.plumes.count).toBeLessThanOrEqual(DISASTER_VFX_CAPACITY.plumes);
      expect(sim.shimmers.count).toBeLessThanOrEqual(DISASTER_VFX_CAPACITY.shimmers);

      for (let i = 0; i < sim.rings.count; i++) {
        expect(sim.rings.alpha[i]).toBeLessThanOrEqual(VFX.maxAlphaOverUnits);
        expect(sim.rings.alphaAt(i)).toBeLessThanOrEqual(VFX.maxAlphaOverUnits);
      }
      for (const pool of [sim.streaks, sim.plumes, sim.shimmers]) {
        for (let i = 0; i < pool.count; i++) {
          expect(pool.alpha[i]).toBeLessThanOrEqual(VFX.maxAlphaOverUnits);
          expect(pool.alphaAt(i)).toBeLessThanOrEqual(VFX.maxAlphaOverUnits);
        }
      }
    }
  });
});

describe("DisasterVfx Three.js pooled renderer smoke test", () => {
  it("renders 0 draws when idle, uploads instanced attributes through DisasterTracker, resets, and disposes cleanly", () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(50, 16 / 9, 0.5, 2000);
    camera.position.set(64, 70, 120);
    camera.lookAt(64, 0, 64);

    const rumbles = vi.fn();
    const vfx = new DisasterVfx(scene, {
      width: SIZE,
      height: SIZE,
      camera,
      rand: seeded(777),
      onRumble: rumbles,
    });

    expect(vfx.meshes).toHaveLength(4);
    expect(vfx.visibleInstanceCount).toBe(0);
    expect(vfx.activeDrawCalls).toBe(0);
    for (const mesh of vfx.meshes) {
      expect(scene.children).toContain(mesh);
      expect(mesh.visible).toBe(false);
      expect(mesh.count).toBe(0);
    }

    // Drive directly from a real `DisasterTracker` lifecycle (warning -> active -> null).
    const grid = makeGrid(1);
    const tracker = new DisasterTracker(grid);
    const emptySnap = new Int32Array(8);
    const warningState = {
      tick: 100,
      outcome: null,
      activeDisaster: {
        disasterId: "volcano",
        name: "Volcano",
        phase: "warning",
        cx: 20,
        cy: 30,
        cx2: 44,
        cy2: 30,
        x: 41,
        y: 61,
        radiusM: 50,
        remainingTicks: 40,
        totalTicks: 600,
      },
    } as unknown as MatchStatePayload;

    for (let t = 0; t < 10; t++) {
      const dScene = tracker.update(warningState, 100 + t, emptySnap, t * 50, false);
      vfx.update(dScene, flatGround, 0.05, { focusX: 64, focusZ: 61, reducedMotion: false });
    }
    expect(vfx.visibleInstanceCount).toBeGreaterThan(0);
    expect(rumbles).not.toHaveBeenCalled();

    // Strike (`drawnTick >= 140`) triggers active eruption + rumble.
    const activeScene = tracker.update(warningState, 145, emptySnap, 600, false);
    expect(activeScene?.stage).toBe("struck");
    expect(activeScene?.at).toEqual({ cx: 20, cy: 30, cx2: 44, cy2: 30 });
    vfx.update(activeScene, flatGround, 0.05, { focusX: 64, focusZ: 61, reducedMotion: false });
    vfx.update(tracker.update(warningState, 146, emptySnap, 650, false), flatGround, 0.05, {
      focusX: 64,
      focusZ: 61,
      reducedMotion: false,
    });

    expect(vfx.visibleInstanceCount).toBeGreaterThan(5);
    expect(vfx.activeDrawCalls).toBeGreaterThan(0);
    expect(vfx.activeDrawCalls).toBeLessThanOrEqual(4);
    expect(rumbles).toHaveBeenCalled();

    // Check uploaded matrices contain finite transforms.
    for (const mesh of vfx.meshes) {
      if (!mesh.visible) continue;
      for (let k = 0; k < mesh.count * 16; k++) {
        expect(Number.isFinite(mesh.instanceMatrix.array[k])).toBe(true);
      }
    }

    // Reset clears everything back to 0 visible instances / 0 draws.
    vfx.reset();
    expect(vfx.visibleInstanceCount).toBe(0);
    expect(vfx.activeDrawCalls).toBe(0);
    for (const mesh of vfx.meshes) {
      expect(mesh.visible).toBe(false);
      expect(mesh.count).toBe(0);
    }

    // Dispose detaches all meshes and disposes geometries & materials cleanly.
    const geomDisposeCount = vi.fn();
    const matDisposeCount = vi.fn();
    for (const mesh of vfx.meshes) {
      mesh.geometry.addEventListener("dispose", geomDisposeCount);
      (mesh.material as { addEventListener: (t: string, cb: () => void) => void }).addEventListener(
        "dispose",
        matDisposeCount,
      );
    }

    vfx.dispose();
    expect(geomDisposeCount).toHaveBeenCalledTimes(4);
    expect(matDisposeCount).toHaveBeenCalledTimes(4);
    for (const mesh of vfx.meshes) {
      expect(scene.children).not.toContain(mesh);
    }

    // Trailing update after dispose is a safe no-op.
    vfx.update(activeScene, flatGround, 0.05, { focusX: 64, focusZ: 61, reducedMotion: false });
    expect(vfx.visibleInstanceCount).toBe(0);
  });
});
