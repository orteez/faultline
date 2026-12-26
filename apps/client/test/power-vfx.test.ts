import { VFX } from "@faultline/art-tokens";
import { POWERS } from "@faultline/content";
import type { MatchStatePayload } from "@faultline/sim";
import { PerspectiveCamera, Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";
import {
  POWER_VFX_CAPACITY,
  PowerVfx,
  type PowerVfxFamily,
  PowerVfxSim,
  powerVfxTheme,
} from "../src/render/power-vfx.ts";

function seeded(seed = 1337): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const EXPECTED_FAMILIES: Readonly<Record<string, PowerVfxFamily>> = {
  terra_raise_ridge: "seismic",
  terra_sinkhole: "seismic",
  terra_quake: "seismic",
  terra_tectonic_shift: "seismic",
  rook_airstrike: "ordnance",
  rook_breach_charges: "ordnance",
  rook_drop_bunker: "ordnance",
  rook_orbital_lance: "ordnance",
  kade_rally: "tactical",
  kade_reinforce: "tactical",
  kade_overwatch: "tactical",
  kade_blitzkrieg: "tactical",
  sylva_grow_forest: "canopy",
  sylva_root_snare: "canopy",
  sylva_seed_pod: "canopy",
  sylva_wildwood: "canopy",
  mara_flood: "tidal",
  mara_freeze: "frost",
  mara_riptide: "tidal",
  mara_deluge: "tidal",
  vex_tunnel: "rupture",
  vex_collapse: "rupture",
  vex_hive_spawn: "rupture",
  vex_undermine: "rupture",
};

describe("powerVfxTheme coverage for all 24 leader powers", () => {
  it("resolves bespoke leader family, colours, geometry, and camera shake for every shipped power", () => {
    expect(POWERS).toHaveLength(24);
    for (const power of POWERS) {
      const theme = powerVfxTheme(power.id);
      expect(theme.powerId).toBe(power.id);
      expect(theme.leader).toBe(power.leader);
      expect(theme.family).toBe(EXPECTED_FAMILIES[power.id]);
      expect(theme.telegraphTicks).toBe(power.telegraphTicks);
      expect(theme.isGlobal).toBe(power.targeting === "global");
      expect(theme.isLine).toBe(power.targeting === "line");
      expect(theme.isTunnel).toBe(power.id === "vex_tunnel");
      expect(theme.isUltimate).toBe(power.slot === 3);
      expect(theme.radiusM).toBeGreaterThan(0);

      for (const rgb of [theme.primary, theme.secondary, theme.core, theme.plume]) {
        expect(rgb).toHaveLength(3);
        expect(rgb[0] + rgb[1] + rgb[2]).toBeGreaterThan(0);
      }

      // Every power produces visible 3D particles when detonated.
      const sim = new PowerVfxSim(seeded());
      sim.detonate(theme, 20, 20, 32, 24, () => 0, 50, 50);
      expect(sim.rings.count).toBeGreaterThan(0);
      expect(sim.shards.count).toBeGreaterThan(0);
      expect(sim.plumes.count).toBeGreaterThan(0);
    }

    // Strong camera shakes on heavy impact powers.
    expect(powerVfxTheme("terra_quake").shake).toBeGreaterThanOrEqual(0.7);
    expect(powerVfxTheme("terra_tectonic_shift").shake).toBeGreaterThanOrEqual(0.9);
    expect(powerVfxTheme("rook_airstrike").shake).toBeGreaterThanOrEqual(0.65);
    expect(powerVfxTheme("rook_orbital_lance").shake).toBeGreaterThanOrEqual(0.8);
    expect(powerVfxTheme("vex_collapse").shake).toBeGreaterThanOrEqual(0.5);
    expect(powerVfxTheme("vex_undermine").shake).toBeGreaterThanOrEqual(0.8);

    // Safe fallback for unknown power ids.
    expect(powerVfxTheme("mara_unknown_prototype").leader).toBe("mara");
    expect(powerVfxTheme("completely_unknown").leader).toBe("terra");
  });
});

describe("PowerVfxSim lifecycle, telegraph completion, line endpoints, fog, and reducedMotion", () => {
  const flatGround = () => 0;

  it("detonates immediate powers right away and telegraphed powers on telegraph completion", () => {
    const sim = new PowerVfxSim(seeded());
    const shakes: number[] = [];

    // 1. Immediate power (`kade_rally`, telegraphTicks = 0) bursts immediately at tick 100.
    sim.triggerPowerEvent({ player: 0, power: "kade_rally", cx: 20, cy: 20 }, 100, {
      groundAt: flatGround,
      focusX: 40,
      focusZ: 40,
      gridWidth: 64,
      gridHeight: 64,
      canSee: () => true,
      onShake: (intensity) => shakes.push(intensity),
    });
    expect(sim.pendingCount).toBe(0);
    expect(sim.rings.count).toBeGreaterThanOrEqual(2);
    expect(sim.shimmers.count).toBeGreaterThan(0);

    // 2. Telegraphed power (`terra_quake`, telegraphTicks = 20): ignition pulse now, detonation at tick 120.
    sim.reset();
    sim.triggerPowerEvent({ player: 0, power: "terra_quake", cx: 25, cy: 25 }, 100, {
      groundAt: flatGround,
      focusX: 50,
      focusZ: 50,
      gridWidth: 64,
      gridHeight: 64,
      canSee: () => true,
      onShake: (intensity) => shakes.push(intensity),
    });
    expect(sim.pendingCount).toBe(1);
    expect(shakes).toHaveLength(0);
    const ignitionCount = sim.liveCount;
    expect(ignitionCount).toBeGreaterThan(0);

    // Before readyTick (tick 119): still waiting.
    sim.update(
      0.05,
      119,
      flatGround,
      50,
      50,
      () => true,
      (intensity) => shakes.push(intensity),
    );
    expect(sim.pendingCount).toBe(1);
    expect(shakes).toHaveLength(0);

    // At readyTick (tick 120): seismic detonation + strong camera shake!
    sim.update(
      0.05,
      120,
      flatGround,
      50,
      50,
      () => true,
      (intensity) => shakes.push(intensity),
    );
    expect(sim.pendingCount).toBe(0);
    expect(shakes).toHaveLength(1);
    expect(shakes[0]).toBeGreaterThanOrEqual(0.7);
    expect(sim.liveCount).toBeGreaterThan(ignitionCount);
  });

  it("distributes line-power bursts along aimed (cx, cy) -> (cx2, cy2) and both vex_tunnel mouths", () => {
    const sim = new PowerVfxSim(seeded());

    // Record local line cast aimed south: (10, 10) -> (10, 25).
    sim.recordLocalLineCast(0, "mara_freeze", 10, 10, 10, 25, 48);
    sim.triggerPowerEvent({ player: 0, power: "mara_freeze", cx: 10, cy: 10 }, 50, {
      groundAt: flatGround,
      focusX: 21,
      focusZ: 21,
      gridWidth: 64,
      gridHeight: 64,
      canSee: () => true,
    });
    // Rings should span south (+Z) beyond z = 40 m rather than defaulting east (+X).
    const maxRingZ = Math.max(...sim.rings.z.subarray(0, sim.rings.count));
    expect(maxRingZ).toBeGreaterThan(45);

    // Vex tunnel detonates at BOTH tunnel mouths (10, 10) and (10, 30).
    sim.reset();
    sim.recordLocalLineCast(0, "vex_tunnel", 10, 10, 10, 30, 80);
    sim.triggerPowerEvent({ player: 0, power: "vex_tunnel", cx: 10, cy: 10 }, 82, {
      groundAt: flatGround,
      focusX: 21,
      focusZ: 40,
      gridWidth: 64,
      gridHeight: 64,
      canSee: () => true,
    });
    sim.update(0.05, 102, flatGround, 21, 40, () => true);
    const ringZs = Array.from(sim.rings.z.subarray(0, sim.rings.count));
    expect(ringZs.some((z) => Math.abs(z - 21) < 1)).toBe(true);
    expect(ringZs.some((z) => Math.abs(z - 61) < 1)).toBe(true);
  });

  it("picks up enemy telegraphs entering vision via syncMatchState without duplicating known casts", () => {
    const sim = new PowerVfxSim(seeded());
    const state: MatchStatePayload = {
      tick: 200,
      holdSince: [-1, -1],
      outcome: null,
      players: [],
      hubs: [],
      controlPoints: [],
      pads: [],
      activeDisaster: null,
      sweeps: [
        {
          powerId: "rook_orbital_lance",
          player: 1,
          cx: 15,
          cy: 15,
          cx2: 15,
          cy2: 55,
          lengthM: 200,
          startTick: 220,
          totalTicks: 120,
        },
      ],
      pendingPowers: [
        {
          powerId: "rook_orbital_lance",
          leaderId: "rook",
          player: 1,
          team: 1,
          cx: 15,
          cy: 15,
          x: 31,
          y: 31,
          radiusM: 8,
          remainingTicks: 20,
          totalTicks: 60,
        },
      ],
    };
    const firstPending = state.pendingPowers[0];
    if (!firstPending) throw new Error("missing pending power");

    sim.syncMatchState(state, 64, 64);
    // Duplicate sync on nearby tick does not double-queue.
    sim.syncMatchState({ ...state, tick: 204, pendingPowers: [{ ...firstPending, remainingTicks: 16 }] }, 64, 64);
    expect(sim.pendingCount).toBe(1);

    let shook = 0;
    sim.update(
      0.05,
      220,
      flatGround,
      31,
      31,
      () => true,
      (s) => {
        shook = s;
      },
    );
    expect(sim.pendingCount).toBe(0);
    expect(shook).toBeGreaterThanOrEqual(0.8);
    expect(sim.liveCount).toBeGreaterThan(0);
  });

  it("respects fog of war for enemy casts while always showing global powers", () => {
    const sim = new PowerVfxSim(seeded());
    // Enemy immediate power in dark fog -> nothing spawned.
    sim.triggerPowerEvent({ player: 1, power: "sylva_grow_forest", cx: 30, cy: 30 }, 10, {
      groundAt: flatGround,
      focusX: 20,
      focusZ: 20,
      gridWidth: 64,
      gridHeight: 64,
      canSee: () => false,
    });
    expect(sim.liveCount).toBe(0);

    // Enemy global ultimate (`mara_deluge`) -> always visible around camera focus even when canSee is false!
    sim.triggerPowerEvent({ player: 1, power: "mara_deluge", cx: 32, cy: 32 }, 10, {
      groundAt: flatGround,
      focusX: 24,
      focusZ: 28,
      gridWidth: 64,
      gridHeight: 64,
      canSee: () => false,
    });
    expect(sim.liveCount).toBeGreaterThan(0);
    sim.update(0.05, 70, flatGround, 24, 28, () => false);
    expect(sim.rings.count).toBeGreaterThan(1);
  });

  it("caps pool capacities via oldest-slot overwrite, keeps plume alpha readable, and expires to 0", () => {
    const sim = new PowerVfxSim(seeded());
    const ult = powerVfxTheme("terra_tectonic_shift");
    for (let i = 0; i < 60; i++) {
      sim.detonate(ult, 20 + (i % 8), 20, 20, 20, flatGround, 40, 40);
      sim.update(0.01, i, flatGround, 40, 40, () => true);
    }

    expect(sim.rings.count).toBeLessThanOrEqual(POWER_VFX_CAPACITY.rings);
    expect(sim.shards.count).toBeLessThanOrEqual(POWER_VFX_CAPACITY.shards);
    expect(sim.plumes.count).toBeLessThanOrEqual(POWER_VFX_CAPACITY.plumes);
    expect(sim.shimmers.count).toBeLessThanOrEqual(POWER_VFX_CAPACITY.shimmers);
    expect(sim.rings.count).toBe(POWER_VFX_CAPACITY.rings);
    expect(sim.shards.count).toBe(POWER_VFX_CAPACITY.shards);

    for (let i = 0; i < sim.plumes.count; i++) {
      expect(sim.plumes.alpha[i]).toBeLessThanOrEqual(Math.fround(VFX.maxAlphaOverUnits));
    }

    // Advance clock until every particle and ring expires.
    for (let i = 0; i < 80; i++) {
      sim.update(0.05, 100 + i, flatGround, 40, 40, () => true);
    }
    expect(sim.liveCount).toBe(0);
  });

  it("respects reducedMotion by skipping camera shake, omitting shimmers, and toning down counts & speed", () => {
    const run = (reducedMotion: boolean) => {
      const sim = new PowerVfxSim(seeded());
      sim.reducedMotion = reducedMotion;
      let shakes = 0;
      sim.detonate(powerVfxTheme("terra_tectonic_shift"), 20, 20, 20, 20, flatGround, 41, 41, () => {
        shakes++;
      });
      const maxVy = Math.max(...sim.shards.vy.subarray(0, sim.shards.count));
      return { sim, shakes, maxVy };
    };

    const full = run(false);
    const calm = run(true);

    expect(full.shakes).toBe(1);
    expect(calm.shakes).toBe(0);
    expect(full.sim.shimmers.count).toBeGreaterThan(0);
    expect(calm.sim.shimmers.count).toBe(0);
    expect(calm.sim.liveCount).toBeLessThan(full.sim.liveCount * 0.6);
    expect(calm.maxVy).toBeLessThan(full.maxVy * 0.7);
  });
});

describe("PowerVfx Three.js pooled renderer", () => {
  it("draws 0 meshes when idle, activates instanced meshes on burst, and resets/disposes cleanly", () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera();
    let shakeCalls = 0;
    const vfx = new PowerVfx(scene, {
      rand: seeded(),
      onShake: () => {
        shakeCalls++;
      },
    });

    expect(scene.children).toHaveLength(4);
    expect(vfx.meshes.filter((m) => m.visible)).toHaveLength(0);

    vfx.onPowerEvent({ player: 0, power: "rook_breach_charges", cx: 10, cy: 10 }, 10, {
      groundAt: () => 2,
      focusX: 21,
      focusZ: 21,
      gridWidth: 64,
      gridHeight: 64,
      reducedMotion: false,
      canSee: () => true,
    });
    vfx.update({
      dt: 0.05,
      drawnTick: 30,
      ground: () => 2,
      camera,
      focusX: 21,
      focusZ: 21,
      reducedMotion: false,
      canSee: () => true,
    });

    expect(shakeCalls).toBe(1);
    expect(vfx.meshes.filter((m) => m.visible).length).toBeGreaterThanOrEqual(3);

    vfx.reset();
    expect(vfx.sim.liveCount).toBe(0);
    expect(vfx.meshes.filter((m) => m.visible)).toHaveLength(0);

    vfx.dispose();
    expect(scene.children).toHaveLength(0);
  });
});
