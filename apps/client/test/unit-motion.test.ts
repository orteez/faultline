import { UNITS } from "@faultline/content";
import { EntityType, NO_ENTITY } from "@faultline/sim";
import { PerspectiveCamera, Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";
import { CombatFx } from "../src/render/combat-fx.ts";
import { CombatVfx, TracerPool } from "../src/render/combat-vfx.ts";
import { FogView } from "../src/render/fog-view.ts";
import { projectileFor } from "../src/render/projectiles.ts";
import { type ImpactEvent, type ShotEvent, ShotFeed, STALE_SHOT_TICKS } from "../src/render/shot-feed.ts";
import { MotionClass, motionClass, type Pose, UnitMotion } from "../src/render/unit-motion.ts";
import { writeModelMatrix, writePoseMatrix } from "../src/render/units-renderer.ts";
import { MAX_WRECKS, type WreckPose, Wrecks } from "../src/render/wrecks.ts";

const unit = (id: string) => UNITS.findIndex((u) => u.id === id);
const flat = () => 0;
const pose = (): Pose => ({ x: 0, y: 0, z: 0, pitch: 0, roll: 0, flash: 0 });

describe("writePoseMatrix", () => {
  it("matches the yaw-only matrix when level", () => {
    const a = new Float32Array(16);
    const b = new Float32Array(16);
    writeModelMatrix(a, 0, 0.7, 2, 0.5, 1, 2, 3);
    writePoseMatrix(b, 0, 0.7, 0, 0, 2, 0.5, 1, 2, 3);
    for (let i = 0; i < 16; i++) expect(b[i]).toBeCloseTo(a[i] as number);
  });

  it("puts the nose down with positive pitch and lifts +X with positive roll", () => {
    const m = new Float32Array(16);
    writePoseMatrix(m, 0, 0, 0.3, 0, 1, 1, 0, 0, 0);
    expect(m[9]).toBeLessThan(0);
    writePoseMatrix(m, 0, 0, 0, 0.3, 1, 1, 0, 0, 0);
    expect(m[1]).toBeGreaterThan(0);
  });
});

describe("UnitMotion", () => {
  const tank = MotionClass.Vehicle;

  it("classes units by how they move", () => {
    expect(motionClass(EntityType.Unit, unit("vg_rifle_squad"))).toBe(MotionClass.Infantry);
    expect(motionClass(EntityType.Unit, unit("vg_hammer_tank"))).toBe(tank);
    expect(motionClass(EntityType.Unit, unit("vg_gunship"))).toBe(MotionClass.Air);
    expect(motionClass(EntityType.Unit, unit("vg_titan"))).toBe(MotionClass.Walker);
    expect(motionClass(EntityType.Hub, 0)).toBe(MotionClass.Static);
  });

  it("noses up on a slope facing uphill and banks across one", () => {
    const slope = (_x: number, z: number) => z * 0.3;
    const m = new UnitMotion();
    expect(m.pose(pose(), 1, 1, tank, 10, 10, 0, 100, slope, 0.016).pitch).toBeLessThan(-0.2);
    const side = m.pose(pose(), 2, 1, tank, 10, 10, Math.PI / 2, 100, slope, 0.016);
    expect(side.pitch).toBeCloseTo(0);
    expect(Math.abs(side.roll)).toBeGreaterThan(0.2);
  });

  it("bobs while walking, settles when it stops, and holds still under reduced motion", () => {
    for (const calm of [false, true]) {
      const m = new UnitMotion();
      m.reducedMotion = calm;
      let highest = 0;
      let z = 0;
      for (let i = 0; i < 60; i++) {
        z += 0.07;
        highest = Math.max(highest, m.pose(pose(), 1, 1, MotionClass.Infantry, 0, z, 0, 100, flat, 0.016).y);
      }
      expect(highest > 0.05).toBe(!calm);
      const out = pose();
      for (let i = 0; i < 90; i++) m.pose(out, 1, 1, MotionClass.Infantry, 0, z, 0, 100, flat, 0.016);
      expect(out.y).toBeCloseTo(0);
    }
  });

  it("recoils backwards from where it faces and recovers", () => {
    const m = new UnitMotion();
    const out = pose();
    m.pose(out, 1, 1, tank, 5, 5, 0, 100, flat, 0.016);
    m.fire(1);
    m.pose(out, 1, 1, tank, 5, 5, 0, 100, flat, 0.016);
    expect(out.z).toBeLessThan(4.8);
    expect(out.pitch).toBeLessThan(0);
    for (let i = 0; i < 60; i++) m.pose(out, 1, 1, tank, 5, 5, 0, 100, flat, 0.016);
    expect(out.z).toBeCloseTo(5);
  });

  it("flashes on damage, at most three times a second, and not for a recycled id", () => {
    const m = new UnitMotion();
    const out = pose();
    let hp = 1000;
    let flashes = 0;
    let lit = false;
    for (let i = 0; i < 100; i++) {
      m.pose(out, 1, 1, tank, 0, 0, 0, hp--, flat, 0.01);
      if (out.flash > 0.9 && !lit) flashes++;
      lit = out.flash > 0.9;
    }
    expect(flashes).toBeGreaterThan(0);
    expect(flashes).toBeLessThanOrEqual(3);
    expect(m.pose(out, 1, 2, tank, 0, 0, 0, 1, flat, 0.01).flash).toBe(0);
  });
});

describe("wrecks", () => {
  const out = (): WreckPose => ({ drop: 0, pitch: 0, roll: 0, shade: 1 });

  it("sinks and darkens, then goes", () => {
    const w = new Wrecks();
    w.add(MotionClass.Static, EntityType.Building, 0, 0, 10, 10, 0, false);
    const first = w.list[0] as Wrecks["list"][number];
    w.advance(1);
    const p = w.pose(out(), first, 4, 0);
    expect(p.drop).toBeLessThan(-1);
    expect(p.shade).toBeLessThan(0.5);
    w.advance(1);
    expect(first.active).toBe(false);
  });

  it("does not topple under reduced motion, and reuses its slots", () => {
    const w = new Wrecks();
    w.reducedMotion = true;
    for (let i = 0; i < MAX_WRECKS + 3; i++) w.add(MotionClass.Vehicle, EntityType.Unit, 0, 0, i, 0, 0, false);
    expect(w.list).toHaveLength(MAX_WRECKS);
    w.advance(0.4);
    expect(w.pose(out(), w.list[0] as Wrecks["list"][number], 2, 0).roll).toBe(0);
  });
});

const IMPACT: ImpactEvent = {
  type: "impact",
  attackerType: EntityType.Unit,
  def: 0,
  player: 0,
  x: 0,
  y: 0,
  air: false,
  lobbed: false,
};
const SHOT: ShotEvent = {
  type: "shot",
  attacker: 1,
  attackerType: EntityType.Unit,
  def: 0,
  player: 0,
  x: 0,
  y: 0,
  toX: 65536,
  toY: 0,
  target: 2,
  lobbed: false,
  flightTicks: 2,
};

describe("projectiles", () => {
  it("lobs artillery in an arc, over the burst the sim gives it", () => {
    const rifle = projectileFor(EntityType.Unit, unit("vg_rifle_squad"));
    const mortar = projectileFor(EntityType.Unit, unit("vg_mortar_crawler"));
    expect(mortar.arc).toBeGreaterThan(rifle.arc);
    expect(mortar.splash).toBe(UNITS[unit("vg_mortar_crawler")]?.splashRadiusM);

    const pool = new TracerPool();
    pool.add(0, 0, 0, 40, 0, 0, 10, 30, 0, NO_ENTITY, mortar);
    expect(pool.arc[0]).toBeGreaterThan(5);
  });

  it("land without a trace in fog", () => {
    const scene = new Scene();
    const fx = new CombatFx(scene, { factionOf: () => 0, onWater: () => false });
    const fog = new FogView();
    fog.resize(64, 64);
    fog.apply({ visible: new Uint32Array(128), explored: new Uint32Array(128), allies: 1 });
    const empty = new Int32Array(64);
    fx.update({
      dt: 0.016,
      all: empty,
      shown: empty,
      interp: { x: new Float32Array(1), z: new Float32Array(1) } as never,
      ground: flat,
      fog,
      camera: new PerspectiveCamera(),
      reducedMotion: false,
    });
    fx.hit(projectileFor(EntityType.Unit, unit("vg_mortar_crawler")), 10, 1, 10);
    expect(fx.sim.liveCount).toBe(0);
    fx.dispose();
  });

  it("are dropped with the queue, so nothing lands after a resync", () => {
    const feed = new ShotFeed();
    const vfx = new CombatVfx(new Scene());
    vfx.tracers.add(0, 0, 0, 9, 0, 0, 1, 40, 0, NO_ENTITY, projectileFor(EntityType.Unit, 0));
    feed.push(5, [IMPACT]);
    feed.clear();
    vfx.clearTracers();
    expect(feed.length).toBe(0);
    expect(vfx.tracers.activeCount).toBe(0);
    vfx.dispose();
  });

  it("are handed out when the frame reaches their tick, not before, and not long after", () => {
    const feed = new ShotFeed();
    const seen: string[] = [];
    const drain = (tick: number) =>
      feed.drain(
        tick,
        (_, firedTick) => seen.push(`shot ${firedTick}`),
        () => seen.push("impact"),
      );
    feed.push(5, [SHOT, IMPACT]);
    drain(4);
    expect(seen).toEqual([]);
    drain(5);
    expect(seen).toEqual(["shot 4", "impact"]);
    feed.push(6, [IMPACT]);
    drain(6 + STALE_SHOT_TICKS + 1);
    expect(seen).toHaveLength(2);
    expect(feed.length).toBe(0);
  });
});
