import { describe, expect, it } from "vitest";
import { dumpState, hashDump } from "../src/dump.ts";
import { ShotFlag } from "../src/projectiles.ts";
import type { Sim, SimEvent } from "../src/sim.ts";
import { deserializeSimState, serializeSimState } from "../src/state-snapshot.ts";
import { flatMatch, put } from "./helpers.ts";

type Shot = Extract<SimEvent, { type: "shot" }>;

/** Keeps `id` from ever firing, so that only the unit under test shoots. */
function disarm(sim: Sim, ...ids: number[]): void {
  for (const id of ids) sim.world.entities.cooldown[id] = 1_000_000;
}

/** Steps until a unit fires, and returns that shot. */
function firstShot(sim: Sim): Shot {
  for (let i = 0; i < 40; i++) {
    sim.step();
    const shot = sim.events.find((ev): ev is Shot => ev.type === "shot");
    if (shot) return shot;
  }
  throw new Error("nobody fired");
}

/** Steps until no shot is in flight, without letting anyone fire again. */
function land(sim: Sim, shooter: number): void {
  disarm(sim, shooter);
  while (sim.shots.count > 0) sim.step();
}

function teleport(sim: Sim, id: number, cx: number, cy: number): void {
  const e = sim.world.entities;
  e.posX[id] = e.targetX[id] = (cx * 2 + 1) * 65536;
  e.posY[id] = e.targetY[id] = (cy * 2 + 1) * 65536;
  e.moving[id] = 0;
}

describe("projectiles", () => {
  it("hurts a target when the shot lands, not when it is fired, and follows it there", () => {
    const sim = flatMatch();
    const e = sim.world.entities;
    const tank = put(sim, "vg_hammer_tank", 0, 24, 32);
    const prey = put(sim, "vd_carapace", 1, 35, 32);
    disarm(sim, prey);
    const hp = e.hp[prey];
    const shot = firstShot(sim);
    expect(shot.attacker).toBe(tank);
    expect(shot.lobbed).toBe(false);
    expect(shot.flightTicks).toBeGreaterThan(1);
    const landsAt = sim.tick - 1 + shot.flightTicks;
    teleport(sim, prey, 33, 36);
    disarm(sim, tank);
    while (sim.tick < landsAt) {
      sim.step();
      expect(e.hp[prey]).toBe(hp);
    }
    sim.step();
    expect(e.hp[prey]).toBeLessThan(hp);
    expect(sim.events.find((ev) => ev.type === "impact")).toMatchObject({ x: e.posX[prey], y: e.posY[prey] });
  });

  it("lands a shell where it was aimed, so a target that walks away is missed", () => {
    for (const dodged of [false, true]) {
      const sim = flatMatch();
      const e = sim.world.entities;
      const mortar = put(sim, "vg_mortar_crawler", 0, 24, 32);
      const prey = put(sim, "vd_carapace", 1, 34, 32);
      disarm(sim, prey);
      const hp = e.hp[prey];
      const shot = firstShot(sim);
      expect(shot.lobbed).toBe(true);
      expect(shot.flightTicks).toBeGreaterThanOrEqual(16);
      if (dodged) teleport(sim, prey, 34, 40);
      land(sim, mortar);
      expect(e.hp[prey] < hp).toBe(!dodged);
    }
  });

  it("bursts a shell over enemies near the impact, full in the middle and half at the edge", () => {
    const sim = flatMatch();
    const e = sim.world.entities;
    const mortar = put(sim, "vg_mortar_crawler", 0, 24, 32);
    const centre = put(sim, "vd_carapace", 1, 34, 32);
    const edge = put(sim, "vd_carapace", 1, 34, 35); // 6 m off
    const outside = put(sim, "vd_carapace", 1, 34, 37); // 10 m off
    const friend = put(sim, "vg_hammer_tank", 0, 34, 33);
    disarm(sim, centre, edge, outside, friend);
    const before = [centre, edge, outside, friend].map((id) => e.hp[id]);
    // The mortar picks the nearest enemy, which is the one in the middle.
    expect(firstShot(sim).target).toBe(centre);
    land(sim, mortar);
    const lost = [centre, edge, outside, friend].map((id, i) => before[i] - e.hp[id]);
    expect(lost[0]).toBeGreaterThan(0);
    expect(lost[1]).toBe(Math.trunc(lost[0] / 2));
    expect(lost.slice(2)).toEqual([0, 0]);
  });

  it("splashes an explosive direct shot: the target in full, a neighbour by half", () => {
    const sim = flatMatch();
    const e = sim.world.entities;
    const tank = put(sim, "vg_hammer_tank", 0, 24, 32);
    const prey = put(sim, "vd_carapace", 1, 34, 32);
    const near = put(sim, "vd_carapace", 1, 34, 33);
    disarm(sim, prey, near);
    const before = [e.hp[prey], e.hp[near]];
    expect(firstShot(sim).target).toBe(prey);
    land(sim, tank);
    expect(before[1] - e.hp[near]).toBe(Math.trunc((before[0] - e.hp[prey]) / 2));
  });

  it("lands a shot whose shooter has died, and craters some of the ground it shells", () => {
    const sim = flatMatch();
    const e = sim.world.entities;
    const mortar = put(sim, "vg_mortar_crawler", 0, 24, 32);
    const prey = put(sim, "vd_carapace", 1, 34, 32);
    disarm(sim, prey);
    const hp = e.hp[prey];
    firstShot(sim);
    e.destroy(mortar);
    while (sim.shots.count > 0) sim.step();
    expect(e.hp[prey]).toBeLessThan(hp);

    const gunner = put(sim, "vg_mortar_crawler", 0, 24, 32);
    const cell = 32 * sim.world.width + 34;
    for (let i = 0; i < 20 && sim.world.heights[cell] === 3; i++) {
      e.hp[prey] = e.maxHp[prey];
      e.cooldown[gunner] = 0;
      firstShot(sim);
      disarm(sim, gunner);
      while (sim.shots.count > 0) sim.step();
    }
    expect(sim.world.heights[cell]).toBe(2);
  });

  it("keeps shots in flight through a snapshot and in the state hash and dump", () => {
    const sim = flatMatch();
    const mortar = put(sim, "vg_mortar_crawler", 0, 24, 32);
    put(sim, "vd_carapace", 1, 34, 32);
    firstShot(sim);
    sim.run(3);
    expect(sim.shots.count).toBeGreaterThan(0);
    expect(sim.shots.flags[0] & ShotFlag.ByUnit).toBeTruthy();
    expect(hashDump(dumpState(sim))).toBe(sim.stateHash());
    const restored = deserializeSimState(serializeSimState(sim));
    expect(restored.stateHash()).toBe(sim.stateHash());
    const hash = sim.stateHash();
    sim.shots.damage[0]++;
    expect(sim.stateHash()).not.toBe(hash);
    sim.shots.damage[0]--;
    sim.world.entities.destroy(mortar);
    restored.world.entities.destroy(mortar);
    for (let i = 0; i < 80; i++) {
      sim.step();
      restored.step();
      expect(restored.stateHash()).toBe(sim.stateHash());
    }
  });
});
