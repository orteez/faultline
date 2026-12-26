import { LEADERS, VFX } from "@faultline/art-tokens";
import {
  EntityType,
  MAX_PLAYERS,
  type MatchStatePayload,
  NO_ENTITY,
  SNAPSHOT_HEADER,
  SNAPSHOT_INTS,
  SNAPSHOT_STRIDE,
  SnapEntityFlag,
  SnapField,
} from "@faultline/sim";
import { Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";
import {
  beamFront,
  CombatVfx,
  leaderSignatureHex,
  MAX_CONTROL_POINTS,
  TRACER_FIRE_INTERVAL_S,
  TRACER_LIFETIME_S,
  TracerPool,
  telegraphOpacity,
} from "../src/render/combat-vfx.ts";
import { EntityInterpolator } from "../src/render/interpolation.ts";

interface CombatSnapEntity {
  id: number;
  type: number;
  owner?: number;
  x: number;
  z: number;
  flags?: number;
  targetId?: number;
}

function makeCombatSnapshot(tick: number, entities: CombatSnapEntity[]): Int32Array {
  const s = new Int32Array(SNAPSHOT_INTS);
  s[0] = tick;
  s[1] = entities.length;
  for (let p = 0; p < MAX_PLAYERS; p++) s[4 + p] = 0;
  entities.forEach((e, i) => {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    s[o + SnapField.Id] = e.id;
    s[o + SnapField.Type] = e.type;
    s[o + SnapField.Owner] = e.owner ?? 0;
    s[o + SnapField.X] = Math.round(e.x * 65536);
    s[o + SnapField.Y] = Math.round(e.z * 65536);
    s[o + SnapField.Hp] = 100;
    s[o + SnapField.MaxHp] = 100;
    s[o + SnapField.Flags] = e.flags ?? 0;
    s[o + SnapField.TargetId] = e.targetId ?? NO_ENTITY;
  });
  return s;
}

describe("combat-vfx pure helpers", () => {
  it("pulses telegraphOpacity smoothly within VFX.telegraph bounds", () => {
    const { minAlpha, maxAlpha, pulseHz } = VFX.telegraph;
    for (let i = 0; i <= 40; i++) {
      const a = telegraphOpacity(i * 0.05);
      expect(a).toBeGreaterThanOrEqual(minAlpha - 1e-6);
      expect(a).toBeLessThanOrEqual(maxAlpha + 1e-6);
    }
    const peak = telegraphOpacity(0.25 / pulseHz);
    const trough = telegraphOpacity(0.75 / pulseHz);
    expect(peak).toBeCloseTo(maxAlpha, 5);
    expect(trough).toBeCloseTo(minAlpha, 5);
  });

  it("returns leader signature colors and falls back safely for unknown ids", () => {
    expect(leaderSignatureHex("terra")).toBe(LEADERS.terra.signature);
    expect(leaderSignatureHex("mara")).toBe(LEADERS.mara.signature);
    expect(leaderSignatureHex("unknown_leader")).toBe("#ffb020");
    expect(leaderSignatureHex("toString")).toBe("#ffb020");
  });

  it("throttles tracers per attacker and expires them after lifetime", () => {
    const pool = new TracerPool({
      capacity: 4,
      fireIntervalSec: TRACER_FIRE_INTERVAL_S,
      lifetimeSec: TRACER_LIFETIME_S,
    });
    expect(pool.tryFire(1, 0, 1, 0, 10, 1, 0, 0)).toBe(true);
    expect(pool.activeCount).toBe(1);
    // Immediate refire from same attacker is throttled.
    pool.advance(0.1);
    expect(pool.tryFire(1, 0, 1, 0, 10, 1, 0, 0)).toBe(false);
    // Different attacker fires immediately.
    expect(pool.tryFire(2, 2, 1, 0, 12, 1, 0, 1)).toBe(true);
    expect(pool.activeCount).toBe(2);

    // First tracer expires after TRACER_LIFETIME_S.
    pool.advance(0.1);
    expect(pool.activeCount).toBe(1);

    // After full fire interval, attacker 1 can fire again.
    pool.advance(0.2);
    expect(pool.activeCount).toBe(0);
    expect(pool.tryFire(1, 0, 1, 0, 10, 1, 0, 0)).toBe(true);
    expect(pool.activeCount).toBe(1);

    pool.clear();
    expect(pool.activeCount).toBe(0);
  });
});

describe("CombatVfx", () => {
  it("spawns tracers for engaged entities and updates control points, pads, and telegraphs", () => {
    const scene = new Scene();
    const vfx = new CombatVfx(scene);
    expect(vfx.controlPoints).toHaveLength(MAX_CONTROL_POINTS);

    const snap = makeCombatSnapshot(10, [
      { id: 1, type: EntityType.Unit, owner: 0, x: 10, z: 10, flags: SnapEntityFlag.Engaged, targetId: 2 },
      { id: 2, type: EntityType.Unit, owner: 1, x: 24, z: 10 },
      { id: 3, type: EntityType.Unit, owner: 1, x: 5, z: 5, flags: SnapEntityFlag.Engaged, targetId: NO_ENTITY },
    ]);
    const interp = new EntityInterpolator();
    interp.update(snap, snap, 1);

    const matchState: MatchStatePayload = {
      tick: 10,
      holdSince: [-1, -1],
      outcome: null,
      players: [],
      hubs: [],
      controlPoints: [
        { index: 0, x: 64, y: 64, radius: 12, ownerTeam: 255, capTeam: 0, progressPct: 50 },
        { index: 1, x: 32, y: 96, radius: 10, ownerTeam: 1, capTeam: 255, progressPct: 0 },
      ],
      pads: [
        { index: 0, x: 20, y: 20, hubId: NO_ENTITY },
        { index: 1, x: 100, y: 100, hubId: 7 },
      ],
      activeDisaster: null,
      sweeps: [],
      pendingPowers: [
        {
          powerId: "seismic_slam",
          leaderId: "terra",
          player: 0,
          team: 0,
          cx: 25,
          cy: 25,
          x: 51,
          y: 51,
          radiusM: 14,
          remainingTicks: 30,
          totalTicks: 60,
        },
      ],
    };

    vfx.update(0.05, snap, interp, () => 4, matchState, "default");

    // 1 active tracer from entity 1 -> 2.
    expect(vfx.tracerMesh.visible).toBe(true);
    expect(vfx.tracerMesh.count).toBe(1);

    // 2 visible control points (rest hidden); progress ring visible only on CP 0.
    expect(vfx.controlPoints[0]?.ring.visible).toBe(true);
    expect(vfx.controlPoints[0]?.spire.visible).toBe(true);
    expect(vfx.controlPoints[0]?.progress.visible).toBe(true);
    expect(vfx.controlPoints[1]?.ring.visible).toBe(true);
    expect(vfx.controlPoints[1]?.progress.visible).toBe(false);
    expect(vfx.controlPoints[2]?.ring.visible).toBe(false);

    // 1 visible expansion pad (pad 1 is claimed by hub 7).
    expect(vfx.padMesh.visible).toBe(true);
    expect(vfx.padMesh.count).toBe(1);

    // 1 visible power telegraph colored with terra's signature hex.
    expect(vfx.telegraphs[0]?.ring.visible).toBe(true);
    expect(vfx.telegraphs[0]?.fill.visible).toBe(true);
    expect(`#${vfx.telegraphs[0]?.ringMat.color.getHexString()}`).toBe(LEADERS.terra.signature);
    expect(vfx.telegraphs[1]?.ring.visible).toBe(false);

    // Advance past tracer lifetime without refire window expiring.
    vfx.update(TRACER_LIFETIME_S + 0.02, snap, interp, () => 4, null);
    expect(vfx.tracerMesh.visible).toBe(false);
    expect(vfx.padMesh.visible).toBe(false);
    expect(vfx.controlPoints[0]?.ring.visible).toBe(false);
    expect(vfx.telegraphs[0]?.ring.visible).toBe(false);

    vfx.dispose();
    expect(scene.children).toHaveLength(0);
  });
});

describe("Orbital Lance beam", () => {
  const sweep = {
    powerId: "rook_orbital_lance",
    player: 0,
    cx: 10,
    cy: 10,
    cx2: 10,
    cy2: 90,
    lengthM: 200,
    startTick: 100,
    totalTicks: 120,
  };

  it("walks the line from the first point toward the second, and is nowhere before and after", () => {
    expect(beamFront(sweep, 99.9)).toBeNull();
    expect(beamFront(sweep, 100)).toEqual({ x: 21, z: 21 + 200 / 30 });
    expect(beamFront(sweep, 156)).toEqual({ x: 21, z: 121 });
    expect(beamFront(sweep, 219)).toEqual({ x: 21, z: 221 });
    expect(beamFront(sweep, 220)).toBeNull();
  });

  it("shows only what the viewer may see, and hides when the sweep is gone", () => {
    const vfx = new CombatVfx(new Scene());
    const flat = () => 0;
    vfx.updateBeams([sweep], 150, flat, () => false, false);
    expect(vfx.beams.filter((b) => b.visible)).toHaveLength(0);
    vfx.updateBeams([sweep], 150, flat, () => true, true);
    expect(vfx.beams.filter((b) => b.visible)).toHaveLength(1);
    vfx.updateBeams([], 150, flat, () => true, true);
    expect(vfx.beams.filter((b) => b.visible)).toHaveLength(0);
  });
});
